import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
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

export const BACKEND_PORTS = [CONVEX_PORT, CONVEX_SITE_PORT, GATEWAY_PORT];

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

export async function startBackend(
  workspace: Workspace,
  options: Options,
  common: Pick<RunOptions, "redactor" | "signal"> & { logs: string },
  // Told of each service at once, so a failure below still stops it.
  started: (name: string, service: Service) => void,
): Promise<void> {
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

  const deployment = start(bin, ["dev", "--typecheck", "disable"], convex);
  started("Convex", deployment);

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
