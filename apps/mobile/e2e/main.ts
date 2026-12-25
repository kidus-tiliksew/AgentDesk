import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "./agent.ts";
import { androidEnv, androidPhone } from "./lib/android.ts";
import { startBackend } from "./lib/backend.ts";
import { buildApp } from "./lib/build.ts";
import { clerkUsers } from "./lib/clerk.ts";
import { baseEnv } from "./lib/exec.ts";
import { iosPhone } from "./lib/ios.ts";
import { maestroEnv, runMaestro } from "./lib/maestro.ts";
import { type Options, readOptions, UsageError } from "./lib/options.ts";
import { describeTools, preflight, thisMachine } from "./lib/preflight.ts";
import { Redactor } from "./lib/redact.ts";
import { passed, type Report, writeReport } from "./lib/report.ts";
import { message, notRun, runSuite } from "./lib/suite.ts";
import { createWorkspace, installPackages, sourceFiles } from "./lib/workspace.ts";

// The simulator suite's command (component-mobile-app §Simulator suite). It
// exits with 0 when every selected flow passed and its cleanup succeeded, 1 when
// not, 2 when it refused to start, and 130 when it was stopped. Clerk users that
// a run without the secret key leaves are in the report and do not fail it.

const here = dirname(fileURLToPath(import.meta.url));
const repository = resolve(here, "../../..");

function say(line: string) {
  console.log(`[e2e ${new Date().toISOString().slice(11, 19)}] ${line}`);
}

async function main(options: Options): Promise<number> {
  const started = new Date();
  const runId = randomBytes(4).toString("hex");
  const output = join(here, "output", `${options.platform}-${runId}`);
  const logs = join(output, "logs");
  mkdirSync(logs, { recursive: true });
  const redactor = new Redactor();
  redactor.add(options.clerkSecretKey);

  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => {
      say(stop.signal.aborted ? "Already stopping" : "Stopping, and cleaning up first");
      stop.abort();
    });
  }
  const common = { redactor, signal: stop.signal, log: join(logs, "setup.log") };

  const machine = thisMachine(common);
  const problems = await preflight(options, machine);
  if (problems.length > 0) {
    console.error(["e2e: the suite did not start:", ...problems].join("\n- "));
    return stop.signal.aborted ? 130 : 2;
  }

  const report: Report = {
    run: runId,
    platform: options.platform,
    startedAt: started.toISOString(),
    seconds: 0,
    setup: [],
    flows: [],
    cleanupRetries: [],
    cleanupFailures: [],
    usersLeft: [],
  };
  // Undone in reverse order, whatever happened.
  const cleanups: { what: string; undo: () => void | Promise<void> }[] = [];
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    say(name);
    const from = Date.now();
    try {
      return await work();
    } finally {
      report.setup.push({ step: name, seconds: Math.round((Date.now() - from) / 1000) });
    }
  };

  try {
    const files = await sourceFiles(repository, common);
    const workspace = createWorkspace(repository, files);
    cleanups.push({ what: "the private copy", undo: workspace.remove });
    await step("Install packages in the private copy", () =>
      installPackages(repository, workspace, common),
    );
    // The build ends before the backend and the phone start, so they do not
    // compete with it for memory.
    const { app, reused } = await step("Build the app", () =>
      buildApp(workspace, options, () => describeTools(options.platform, machine), {
        redactor,
        signal: stop.signal,
        logs,
      }),
    );
    if (reused) {
      say("Reused the build of the same source, tools, and configuration");
    }
    const backend = await step("Start the private backend", () =>
      startBackend(workspace, options, { redactor, signal: stop.signal, logs }, (what, service) =>
        cleanups.push({ what, undo: service.stop }),
      ),
    );
    const device =
      options.platform === "android"
        ? androidPhone({ redactor, signal: stop.signal, logs, temp: workspace.temp })
        : iosPhone({
            redactor,
            signal: stop.signal,
            logs,
            version: options.iosRuntime,
            runId,
          });
    cleanups.push({ what: "the simulated phone", undo: device.remove });
    await step("Start the simulated phone", device.boot);
    await step("Install the app", () => device.install(app));

    // A failure can come from the driver itself, so the next run gets a new one.
    let newDriver = false;
    const env = maestroEnv(options.platform === "android" ? androidEnv() : baseEnv());
    const suite = await runSuite(options.flows, {
      runId,
      agent: new Agent((secret) => redactor.add(secret)),
      backend,
      phone: device,
      tap: async (file, variables, evidence, { signal, secrets, secretShown } = {}) => {
        await device.ready();
        const reinstall = newDriver;
        newDriver = true;
        await runMaestro({
          env,
          device: device.id(),
          file: join(here, "flows", file),
          variables,
          secrets,
          secretShown,
          newDriver: reinstall,
          scratch: join(workspace.temp, "maestro", evidence),
          evidence: join(output, "flows", evidence),
          redactor,
          signal,
        });
        newDriver = false;
      },
      hide: (secret) => redactor.add(secret),
      saveLog: (evidence) => device.saveLog(join(output, "flows", evidence, "device.log")),
      clerk: options.clerkSecretKey === null ? null : clerkUsers(options.clerkSecretKey),
      signal: stop.signal,
      say: (line) => say(redactor.clean(line)),
    });
    Object.assign(report, suite);
  } catch (error) {
    const why = message(error);
    say(redactor.clean(why));
    report.flows = notRun(options.flows, why);
  }
  for (const { what, undo } of cleanups.reverse()) {
    try {
      await undo();
    } catch (error) {
      report.cleanupFailures.push(`${what} could not be removed: ${message(error)}`);
    }
  }
  report.seconds = Math.round((Date.now() - started.getTime()) / 1000);
  console.log(`\n${writeReport(output, report, redactor)}`);
  say(`Report, screenshots, and logs: ${output}`);
  if (stop.signal.aborted) {
    return 130;
  }
  return passed(report) ? 0 : 1;
}

try {
  process.exitCode = await main(readOptions(process.argv.slice(2), process.env));
} catch (error) {
  if (!(error instanceof UsageError)) {
    throw error;
  }
  console.error(`e2e: ${error.message}`);
  process.exitCode = 2;
}
