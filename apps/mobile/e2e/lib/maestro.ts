import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { TIMEOUTS } from "./config.ts";
import { type Env, type RunOptions, run } from "./exec.ts";

// Runs one Maestro flow file. Maestro writes its own archive of a run, with
// device logs and typed text, to scratch space; only the screenshots and the
// cleaned command log are kept (component-mobile-app §Simulator suite rule 8).

export function maestroEnv(env: Env): Env {
  return {
    ...env,
    MAESTRO_CLI_NO_ANALYTICS: "1",
    MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: "true",
    // How long the driver on the phone can take to start. A hosted Mac needs
    // more than the default.
    MAESTRO_DRIVER_STARTUP_TIMEOUT: String(TIMEOUTS.deviceCommand),
  };
}

// What Maestro prints when its driver on the phone has died or the phone does not
// answer (maestro.DeviceUnreachableException, ios.IOSDeviceErrors$Unreachable,
// and the timeouts of a driver's start). A check that fails prints none of it.
export const LOST_PHONE =
  /DeviceUnreachableException|Errors?\$Unreachable|[Dd]evice (became )?unreachable (while|during)|Transport unreachable|DriverTimeout|driver not ready in time|driver did not start up in time/;

export type MaestroOptions = Pick<RunOptions, "redactor" | "signal"> & {
  env: Env;
  device: string;
  file: string;
  variables: Record<string, string>;
  // Variables that hold a secret. Maestro reads the ones whose names start with
  // MAESTRO_ from its environment, so they show in no process list.
  secrets?: Record<`MAESTRO_${string}`, string>;
  // Whether the app can be showing a secret now. Maestro's own screenshot of a
  // failure is then not kept, because nobody can redact a picture.
  secretShown?: () => boolean;
  // Whether to put Maestro's driver on the phone again. A Mac needs about two
  // minutes for it, so a run keeps the driver until a flow fails.
  newDriver?: boolean;
  // Scratch space and the kept evidence of this one run.
  scratch: string;
  evidence: string;
};

function filesBelow(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

// A name that every file system and artifact upload accepts.
function evidenceName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-");
}

export async function runMaestro(options: MaestroOptions): Promise<void> {
  const { scratch, evidence, redactor } = options;
  const debug = join(scratch, "debug");
  mkdirSync(debug, { recursive: true });
  mkdirSync(evidence, { recursive: true });
  const variables = Object.entries(options.variables).flatMap(([name, value]) => [
    "-e",
    `${name}=${value}`,
  ]);
  try {
    await run(
      "maestro",
      [
        ...["--device", options.device, "test"],
        ...["--debug-output", debug, "--flatten-debug-output"],
        options.newDriver ? "--reinstall-driver" : "--no-reinstall-driver",
        ...variables,
        options.file,
      ],
      {
        cwd: scratch,
        env: { ...options.env, ...options.secrets },
        log: join(evidence, "maestro.log"),
        redactor,
        signal: options.signal,
        timeoutMs: TIMEOUTS.flow,
        lost: { pattern: LOST_PHONE, quietMs: TIMEOUTS.lostPhone },
      },
    );
  } finally {
    for (const file of filesBelow(scratch)) {
      // The flows' own screenshots, and the one Maestro takes of a failure.
      const failure = basename(dirname(file)) === "screenshots";
      if (file.endsWith(".png") && !(failure && options.secretShown?.())) {
        cpSync(file, join(evidence, evidenceName(basename(file))));
      }
    }
    // Its log and its record of each step, with the screen a step failed on. Its
    // copy of the whole phone's log is large and left out: `saveLog` keeps the
    // app's part.
    for (const file of filesBelow(debug)) {
      if (basename(file) === "maestro.log" || file.endsWith(".json")) {
        const clean = redactor.clean(readFileSync(file, "utf8"));
        writeFileSync(join(evidence, evidenceName(`debug-${basename(file)}`)), clean);
      }
    }
  }
}
