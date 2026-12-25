import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { TIMEOUTS } from "./config.ts";
import type { Redactor } from "./redact.ts";

// Runs the suite's child processes. Each one leads its own process group, so
// stopping it also stops what it started, such as wrangler's workerd or
// Gradle's daemons. Output goes line by line through the redactor to a log
// file, and secrets never travel in arguments, which other users can read.

export type Env = Record<string, string>;
// The caller's environment, in which a variable can be missing.
export type Variables = Record<string, string | undefined>;

type Common = {
  cwd?: string;
  env: Env;
  log: string;
  redactor: Redactor;
};

export type RunOptions = Common & {
  timeoutMs: number;
  // Stops the process early, for example on Ctrl-C.
  signal?: AbortSignal;
  input?: string;
  // Output that means that the command has lost what it works on. Such a command
  // can hang, so it is stopped once it has then said nothing for `quietMs`. Its
  // failure is a `Lost`.
  lost?: { pattern: RegExp; quietMs: number };
};

// The command failed because it lost what it works on, and not because of an
// answer that it got.
export class Lost extends Error {}

const TAIL_LINES = 25;

// Only these variables of the caller's environment reach a child, so no
// deployment, Expo, PostHog, or Cloudflare setting of a developer can.
const PASSED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "JAVA_HOME",
  "ANDROID_HOME",
  "DEVELOPER_DIR",
  "GRADLE_USER_HOME",
  // Names the package store that the machine, or the workflow's cache, holds.
  "PNPM_HOME",
];

export function baseEnv(source: Variables = process.env): Env {
  const env: Env = { CI: "1" };
  for (const name of PASSED) {
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

function signalGroup(child: ChildProcess, name: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, name);
  } catch {
    // The whole group has exited.
  }
}

const unwritable = new Set<string>();

// Adds a line to a log. A full disk must not end the suite before its cleanup,
// so a failed write is reported once and the command goes on.
function writeLog(file: string, line: string): void {
  try {
    // Git separates file names with NUL, which would make the log a binary file.
    appendFileSync(file, `${line.replaceAll("\0", "\n")}\n`);
  } catch (error) {
    if (!unwritable.has(file)) {
      unwritable.add(file);
      console.error(`e2e: ${file} is incomplete: ${(error as Error).message}`);
    }
  }
}

// Collects a stream's complete lines, cleans them, and logs them.
function logLines(options: Common, onLine: (line: string) => void) {
  let rest = "";
  const write = (line: string) => {
    const clean = options.redactor.clean(line);
    writeLog(options.log, clean);
    onLine(clean);
  };
  return {
    push(chunk: string) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(write);
    },
    end() {
      if (rest !== "") {
        write(rest);
        rest = "";
      }
    },
  };
}

function open(
  command: string,
  args: string[],
  options: Common,
  input: boolean,
  onLine: (line: string) => void = () => undefined,
) {
  const tail: string[] = [];
  writeLog(options.log, `$ ${options.redactor.clean([basename(command), ...args].join(" "))}`);
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    detached: true,
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let stdout = "";
  for (const stream of [child.stdout, child.stderr]) {
    const lines = logLines(options, (line) => {
      tail.push(line);
      if (tail.length > TAIL_LINES) {
        tail.shift();
      }
      onLine(line);
    });
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      if (stream === child.stdout) {
        stdout += chunk;
      }
      lines.push(chunk);
    });
    stream?.on("end", () => lines.end());
  }
  return { child, tail, stdout: () => stdout };
}

// Runs a command to its end and returns its standard output. A failure's
// message carries the end of the cleaned output.
export function run(command: string, args: string[], options: RunOptions): Promise<string> {
  const name = [basename(command), args[0] ?? ""].join(" ").trim();
  if (options.signal?.aborted) {
    return Promise.reject(new Error(`${name} did not start: the run was stopped`));
  }
  let onLine = (_line: string) => {};
  const { child, tail, stdout } = open(
    command,
    args,
    options,
    options.input !== undefined,
    (line) => onLine(line),
  );
  return new Promise((settle, fail) => {
    let stopped: string | null = null;
    let lost: string | null = null;
    let quiet: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      stopped ??= why;
      signalGroup(child, "SIGTERM");
      setTimeout(() => signalGroup(child, "SIGKILL"), TIMEOUTS.stop).unref();
    };
    const timer = setTimeout(
      () => stop(`took longer than ${Math.round(options.timeoutMs / 1000)} s`),
      options.timeoutMs,
    );
    onLine = (line) => {
      if (options.lost === undefined || (lost === null && !options.lost.pattern.test(line))) {
        return;
      }
      lost ??= line.trim();
      clearTimeout(quiet);
      quiet = setTimeout(() => stop("hung and was stopped"), options.lost.quietMs);
    };
    const onAbort = () => stop("was stopped");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(quiet);
      options.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (error) => {
      finish();
      fail(new Error(`${name} could not start: ${error.message}`));
    });
    child.on("close", (code, killed) => {
      finish();
      if (stopped === null && code === 0) {
        settle(stdout());
      } else {
        const how = stopped ?? (code === null ? `was killed by ${killed}` : `exited with ${code}`);
        fail(
          lost === null
            ? new Error([`${name} ${how}`, ...tail].join("\n"))
            : new Lost([`${name} ${how} after: ${lost}`, ...tail].join("\n")),
        );
      }
    });
    // A child that a finished command left behind holds its output open.
    child.on("exit", () => {
      setTimeout(() => signalGroup(child, "SIGKILL"), 1000).unref();
    });
    if (options.input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

// A process that runs until the suite stops it.
export type Service = {
  // Set once the process has exited, with the end of its output.
  exited: () => string | null;
  stop: () => Promise<void>;
};

export function start(command: string, args: string[], options: Common): Service {
  const { child, tail } = open(command, args, options, false);
  let exited: string | null = null;
  const closed = new Promise<void>((settle) => {
    child.on("error", (error) => {
      exited = `${basename(command)} could not start: ${error.message}`;
      settle();
    });
    child.on("exit", (code, signal) => {
      exited = [`${basename(command)} exited with ${code ?? signal}`, ...tail].join("\n");
      settle();
    });
  });
  return {
    exited: () => exited,
    async stop() {
      if (exited === null) {
        signalGroup(child, "SIGTERM");
        const timer = setTimeout(() => signalGroup(child, "SIGKILL"), TIMEOUTS.stop);
        await closed;
        clearTimeout(timer);
      }
      // The leader has exited; nothing it started may outlive it.
      signalGroup(child, "SIGKILL");
    },
  };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((settle, fail) => {
    if (signal?.aborted) {
      fail(new Error("stopped"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      fail(new Error("stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      settle();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Tries `probe` until it returns a value other than null, up to a deadline.
// The error of the last try explains a timeout.
export async function waitFor<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | null>,
  { signal, intervalMs = 1000 }: { signal?: AbortSignal; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) {
        return value;
      }
    } catch (error) {
      if (error instanceof Fatal) {
        throw error;
      }
      last = `: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (Date.now() + intervalMs > deadline) {
      throw new Error(`${what} took longer than ${Math.round(timeoutMs / 1000)} s${last}`);
    }
    await sleep(intervalMs, signal);
  }
}

// An error that waiting cannot cure.
export class Fatal extends Error {}
