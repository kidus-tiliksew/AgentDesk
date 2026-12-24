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

export type MaestroOptions = Pick<RunOptions, "redactor" | "signal"> & {
  env: Env;
  device: string;
  file: string;
  variables: Record<string, string>;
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
        ...variables,
        options.file,
      ],
      {
        // takeScreenshot writes to the working directory.
        cwd: scratch,
        env: options.env,
        log: join(evidence, "maestro.log"),
        redactor,
        signal: options.signal,
        timeoutMs: TIMEOUTS.flow,
      },
    );
  } finally {
    for (const file of filesBelow(scratch)) {
      if (file.endsWith(".png")) {
        // A failure's own screenshot has a long name with the flow's.
        const name = dirname(file) === scratch ? basename(file) : `failure-${basename(file)}`;
        cpSync(file, join(evidence, evidenceName(name)));
      }
    }
    // Its log and its record of each step, with the screen a step failed on.
    for (const file of filesBelow(debug)) {
      if (/\.(?:log|json)$/.test(file)) {
        const clean = redactor.clean(readFileSync(file, "utf8"));
        writeFileSync(join(evidence, evidenceName(`debug-${basename(file)}`)), clean);
      }
    }
  }
}
