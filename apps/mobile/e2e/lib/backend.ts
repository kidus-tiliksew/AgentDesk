import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  CONVEX_DIRECT_PORT,
  CONVEX_PORT,
  CONVEX_SITE_PORT,
  CONVEX_SITE_URL,
  CONVEX_URL,
  GATEWAY_PORT,
  GATEWAY_URL,
  TIMEOUTS,
} from "./config.ts";
import { Fatal, type RunOptions, run, type Service, start, waitFor } from "./exec.ts";
import type { Options } from "./options.ts";
import { backendEnv, type Workspace } from "./workspace.ts";

// The run's private backend (component-mobile-app §Simulator suite rule 2): a
// local Convex deployment that needs no login, and `wrangler dev` in front of
// it, both on loopback and both with a service secret made for this run.

export const BACKEND_PORTS = [CONVEX_PORT, CONVEX_DIRECT_PORT, CONVEX_SITE_PORT, GATEWAY_PORT];

// What a flow can do to the private backend besides calling the gateway.
export type Backend = {
  // Runs a function of the private deployment, and returns its result. The
  // signal ends the call early, for example with the attempt that made it.
  call: (name: string, args?: Record<string, string>, signal?: AbortSignal) => Promise<unknown>;
  // Cuts the app's connection to the deployment, or restores it. The gateway
  // has its own connection, so the agent stays online.
  setOnline: (online: boolean) => void;
};

// fixtures/convex.ts as a module of the private copy's convex/ directory.
const FIXTURES = "e2eFixtures";

export function portInUse(port: number): Promise<boolean> {
  return new Promise((settle) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      settle(true);
    });
    socket.once("error", () => settle(false));
  });
}

// `convex init` records the deployment it chose. Anything but the local one,
// such as a cloud deployment, stops the run before it writes a variable.
export function checkLocalDeployment(envFile: string): void {
  const values = new Map(
    envFile
      .split("\n")
      .map((line) => /^([A-Z_]+)=(\S*)/.exec(line))
      .filter((match) => match !== null)
      .map((match) => [match[1], match[2]]),
  );
  if (
    !values.get("CONVEX_DEPLOYMENT")?.startsWith("anonymous:") ||
    values.get("CONVEX_URL") !== CONVEX_URL ||
    values.get("CONVEX_SITE_URL") !== CONVEX_SITE_URL
  ) {
    throw new Error(
      `Convex did not choose a local deployment at ${CONVEX_URL} and ${CONVEX_SITE_URL}, so nothing was sent to it.`,
    );
  }
}

// Forwards the app's connections from one loopback port to another until it is
// told to go offline. Then it closes them, and each new one at once.
export async function startForwarder(from: number, to: number) {
  const open = new Set<Socket>();
  let online = true;
  const drop = () => {
    for (const socket of open) {
      socket.destroy();
    }
  };
  const server = createServer((incoming) => {
    if (!online) {
      incoming.destroy();
      return;
    }
    const outgoing = createConnection({ host: "127.0.0.1", port: to });
    for (const [socket, other] of [
      [incoming, outgoing],
      [outgoing, incoming],
    ] as const) {
      open.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        open.delete(socket);
        other.destroy();
      });
      socket.pipe(other);
    }
  });
  await new Promise<void>((settle, fail) => {
    server.once("error", fail);
    server.listen(from, "127.0.0.1", settle);
  });
  return {
    setOnline(value: boolean) {
      online = value;
      if (!online) {
        drop();
      }
    },
    stop: () =>
      new Promise<void>((settle) => {
        server.close(() => settle());
        drop();
      }),
  };
}

export async function startBackend(
  workspace: Workspace,
  options: Options,
  common: Pick<RunOptions, "redactor" | "signal"> & { logs: string },
  // Told of each service at once, so a failure below still stops it.
  started: (name: string, service: Pick<Service, "stop">) => void,
): Promise<Backend> {
  const { redactor, signal } = common;
  const serviceSecret = randomBytes(32).toString("hex");
  redactor.add(serviceSecret, options.clerkSecretKey);
  const env = backendEnv(workspace);
  const bin = join(workspace.root, "node_modules/.bin/convex");
  const convex = {
    cwd: workspace.root,
    env,
    log: join(common.logs, "convex.log"),
    redactor,
  };
  const command = { ...convex, signal, timeoutMs: TIMEOUTS.convexCommand };

  await run(bin, ["init"], command);
  checkLocalDeployment(readFileSync(join(workspace.root, ".env.local"), "utf8"));
  // The variables go in before the first push, which reads the issuer. They
  // travel on standard input, so no secret shows in a process list.
  const variables = {
    CLERK_JWT_ISSUER_DOMAIN: options.clerkIssuer,
    SERVICE_SECRET: serviceSecret,
    ...(options.clerkSecretKey === null ? {} : { CLERK_SECRET_KEY: options.clerkSecretKey }),
  };
  const input = Object.entries(variables)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");
  await run(bin, ["env", "set"], { ...command, input });

  // Only a deployment that was just checked to be local gets the fixtures.
  writeFileSync(
    join(workspace.root, "convex", `${FIXTURES}.ts`),
    'export * from "../apps/mobile/e2e/fixtures/convex";\n',
    { flag: "wx" },
  );
  const ports = [
    ...["--local-cloud-port", String(CONVEX_DIRECT_PORT)],
    ...["--local-site-port", String(CONVEX_SITE_PORT)],
  ];
  const deployment = start(bin, ["dev", "--typecheck", "disable", ...ports], convex);
  started("Convex", deployment);
  // Convex looks for an earlier deployment at the port it recorded, so the
  // forwarder takes that port only after the deployment has its own.
  await waitFor(
    "The local deployment",
    TIMEOUTS.backendReady,
    async () => {
      const exited = deployment.exited();
      if (exited !== null) {
        throw new Fatal(exited);
      }
      return (await portInUse(CONVEX_DIRECT_PORT)) ? true : null;
    },
    { signal },
  );
  const forwarder = await startForwarder(CONVEX_PORT, CONVEX_DIRECT_PORT);
  started("the app's connection", forwarder);

  // The copy's own .dev.vars, which replaces nothing.
  const gatewayRoot = join(workspace.root, "apps/gateway");
  writeFileSync(
    join(gatewayRoot, ".dev.vars"),
    [
      `PUBLIC_ORIGIN=${GATEWAY_URL}`,
      `CONVEX_SITE_URL=${CONVEX_SITE_URL}`,
      `CLERK_PUBLISHABLE_KEY=${options.clerkPublishableKey}`,
      `SERVICE_SECRET=${serviceSecret}`,
      "",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  const gateway = start(
    join(gatewayRoot, "node_modules/.bin/wrangler"),
    ["dev", "--ip", "127.0.0.1", "--port", String(GATEWAY_PORT)],
    { cwd: gatewayRoot, env, log: join(common.logs, "gateway.log"), redactor },
  );
  started("the gateway", gateway);

  await waitFor(
    "The private backend",
    TIMEOUTS.backendReady,
    async () => {
      for (const service of [deployment, gateway]) {
        const exited = service.exited();
        if (exited !== null) {
          throw new Fatal(exited);
        }
      }
      return (await backendAnswers()) ? true : null;
    },
    { signal },
  );
  return {
    call: (name, args = {}, ended) =>
      callDeployment(
        workspace,
        {
          ...common,
          signal: AbortSignal.any([signal, ended].filter((each) => each !== undefined)),
        },
        name,
        args,
      ),
    setOnline: forwarder.setOnline,
  };
}

// Calls an internal function through the private copy's own command line, which
// knows only the local deployment. A bare name is a fixture's.
export async function callDeployment(
  workspace: Workspace,
  common: Pick<RunOptions, "redactor" | "signal"> & { logs: string },
  name: string,
  args: Record<string, string>,
): Promise<unknown> {
  const output = await run(
    join(workspace.root, "node_modules/.bin/convex"),
    ["run", name.includes(":") ? name : `${FIXTURES}:${name}`, JSON.stringify(args)],
    {
      cwd: workspace.root,
      env: backendEnv(workspace),
      log: join(common.logs, "fixtures.log"),
      redactor: common.redactor,
      signal: common.signal,
      timeoutMs: TIMEOUTS.step,
    },
  );
  // Nothing is printed for a function that returns nothing.
  return output.trim() === "" ? null : JSON.parse(output);
}

// A poll for a sign-in that does not exist passes through the gateway, the
// service secret, and a pushed Convex function, and changes nothing.
async function backendAnswers(): Promise<boolean> {
  const response = await fetch(`${GATEWAY_URL}/device/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_secret: "A".repeat(43) }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`the gateway answered ${response.status}`);
  }
  return JSON.parse(body).status === "not_found";
}
