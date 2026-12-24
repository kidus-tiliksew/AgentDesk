import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ANDROID_IMAGE, androidTools } from "./android.ts";
import { BACKEND_PORTS, portInUse } from "./backend.ts";
import { IOS_DEVICE, MAESTRO_MAJOR, MIN_XCODE } from "./config.ts";
import { baseEnv, type RunOptions, run } from "./exec.ts";
import { findRuntime } from "./ios.ts";
import type { Options } from "./options.ts";

// Checks everything a run needs before it changes anything, and names all that
// is missing at once.

// What this machine offers. Tests replace it.
export type Machine = {
  os: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  // Whether a command is on PATH.
  has: (command: string) => boolean;
  exists: (path: string) => boolean;
  // Whether the hardware virtualization device can be used.
  kvm: () => boolean;
  portInUse: (port: number) => Promise<boolean>;
  // A command's standard output. Rejects when the command fails.
  output: (command: string, args: string[]) => Promise<string>;
};

export function thisMachine(common: Pick<RunOptions, "log" | "redactor" | "signal">): Machine {
  return {
    os: process.platform,
    env: process.env,
    has: (command) =>
      (process.env.PATH ?? "").split(delimiter).some((directory: string) => {
        try {
          accessSync(join(directory, command), constants.X_OK);
          return statSync(join(directory, command)).isFile();
        } catch {
          return false;
        }
      }),
    exists: existsSync,
    kvm: () => {
      try {
        accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    portInUse,
    output: (command, args) =>
      run(command, args, { ...common, env: baseEnv(), timeoutMs: 120_000 }),
  };
}

// Returns one line for each problem, and a description of the native tools,
// which is part of a build's identity.
export async function preflight(
  options: Pick<Options, "platform" | "iosRuntime">,
  machine: Machine,
): Promise<{ problems: string[]; tools: string }> {
  const problems: string[] = [];
  const versions: string[] = [];
  const need = (command: string, how: string) => {
    if (machine.has(command)) {
      return true;
    }
    problems.push(`${command} is missing. ${how}`);
    return false;
  };
  const output = async (command: string, args: string[]) => {
    try {
      return await machine.output(command, args);
    } catch {
      problems.push(`${command} ${args.join(" ")} failed. Check its installation.`);
      return null;
    }
  };

  need("git", "Install Git.");
  need("pnpm", "Run `corepack enable`, or install the version in package.json.");
  const javaHome = machine.env.JAVA_HOME?.trim();
  const java = javaHome ? join(javaHome, "bin/java") : "java";
  if (javaHome ? !machine.exists(java) : !machine.has(java)) {
    problems.push("Java is missing. Install JDK 17 or later and set JAVA_HOME.");
  } else {
    // `java --version` prints to standard output, for example "openjdk 17.0.9".
    const version = await output(java, ["--version"]);
    const major = Number(/^\S+ (\d+)/.exec(version ?? "")?.[1]);
    if (version !== null && !(major >= 17)) {
      problems.push(`Java is version ${major || "unknown"}. Install JDK 17 or later.`);
    }
    versions.push(version ?? "");
  }
  if (need("maestro", "Install Maestro 2 from https://maestro.dev and put it on PATH.")) {
    const version = await output("maestro", ["--version"]);
    // A notice can come before the version.
    const major = Number(/^(\d+)\.\d+\.\d+\s*$/m.exec(version ?? "")?.[1]);
    if (version !== null && major !== MAESTRO_MAJOR) {
      problems.push(`Maestro is version ${major || "unknown"}. Install Maestro ${MAESTRO_MAJOR}.`);
    }
  }
  versions.push(
    options.platform === "android"
      ? await checkAndroid(machine, problems)
      : await checkIos(options.iosRuntime, machine, problems, need, output),
  );
  for (const port of BACKEND_PORTS) {
    if (await machine.portInUse(port)) {
      problems.push(
        `Port ${port} is in use. Stop the process that uses it, for example \`pnpm dev\`.`,
      );
    }
  }
  return { problems, tools: versions.join("\n") };
}

async function checkAndroid(machine: Machine, problems: string[]): Promise<string> {
  const home = machine.env.ANDROID_HOME?.trim();
  if (!home || !machine.exists(home)) {
    problems.push("The Android SDK is missing. Install it and set ANDROID_HOME.");
    return "";
  }
  const tools = androidTools(home);
  const packages = {
    adb: "platform-tools",
    emulator: "emulator",
    avdmanager: "cmdline-tools;latest",
    image: ANDROID_IMAGE,
  };
  for (const [name, sdkPackage] of Object.entries(packages)) {
    if (!machine.exists(tools[name as keyof typeof packages])) {
      problems.push(
        `The Android SDK package ${sdkPackage} is missing. Run \`sdkmanager "${sdkPackage}"\`.`,
      );
    }
  }
  if (machine.os === "linux" && !machine.kvm()) {
    problems.push(
      "The Android emulator needs /dev/kvm. Turn on hardware virtualization and give your user access to it.",
    );
  }
  return home;
}

async function checkIos(
  runtime: string,
  machine: Machine,
  problems: string[],
  need: (command: string, how: string) => boolean,
  output: (command: string, args: string[]) => Promise<string | null>,
): Promise<string> {
  if (machine.os !== "darwin") {
    problems.push("The iOS simulator needs a Mac.");
    return "";
  }
  need("pod", "Install CocoaPods.");
  if (!need("xcodebuild", `Install Xcode ${MIN_XCODE} or later.`)) {
    return "";
  }
  const version = await output("xcodebuild", ["-version"]);
  if (version === null) {
    return "";
  }
  const major = Number(/^Xcode (\d+)/.exec(version)?.[1]);
  if (!(major >= MIN_XCODE)) {
    problems.push(`Xcode is version ${major || "unknown"}. Select Xcode ${MIN_XCODE} or later.`);
  }
  const runtimes = await output("xcrun", ["simctl", "list", "runtimes", "--json"]);
  if (runtimes !== null && findRuntime(runtimes, runtime) === null) {
    problems.push(
      `The iOS ${runtime} simulator runtime is missing. Install it in Xcode's settings, or set E2E_IOS_RUNTIME to an installed version.`,
    );
  }
  const devices = await output("xcrun", ["simctl", "list", "devicetypes"]);
  if (devices !== null && !devices.includes(`${IOS_DEVICE} (`)) {
    problems.push(`Xcode has no ${IOS_DEVICE} simulator type.`);
  }
  return version;
}
