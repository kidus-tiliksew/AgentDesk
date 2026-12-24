import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ANDROID_IMAGE, androidTools } from "./android.ts";
import { BACKEND_PORTS, portInUse } from "./backend.ts";
import { IOS_DEVICE, MAESTRO_MAJOR } from "./config.ts";
import { baseEnv, type RunOptions, run, type Variables } from "./exec.ts";
import { findRuntime } from "./ios.ts";
import type { Options, Platform } from "./options.ts";

// Checks everything a run needs before it changes anything, and names all that
// is missing at once.

// What this machine offers. Tests replace it.
export type Machine = {
  os: NodeJS.Platform;
  env: Variables;
  // Whether a command is on PATH.
  has: (command: string) => boolean;
  exists: (path: string) => boolean;
  // The names in a directory, or none when it is missing.
  list: (path: string) => string[];
  // A file's text, or null when it cannot be read.
  read: (path: string) => string | null;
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
    list: (path) => (existsSync(path) ? readdirSync(path).sort() : []),
    read: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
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

// The JDK that Gradle and Maestro use.
function javaCommand(machine: Machine): string {
  const home = machine.env.JAVA_HOME?.trim();
  return home ? join(home, "bin/java") : "java";
}

// The Android SDK directories whose packages take part in a build.
const SDK_BUILD_PACKAGES = ["build-tools", "platforms", "ndk", "cmake"];

// The native tools that build the app, with their exact versions. It is part of
// a build's identity, so a tool that is updated in place gives a new build.
export async function describeTools(platform: Platform, machine: Machine): Promise<string> {
  const node = `node ${process.version}`;
  if (platform === "ios") {
    // Xcode's version includes its build number.
    const xcode = await machine.output("xcodebuild", ["-version"]);
    return [node, xcode, `CocoaPods ${await machine.output("pod", ["--version"])}`].join("\n");
  }
  const home = machine.env.ANDROID_HOME?.trim() ?? "";
  const packages = SDK_BUILD_PACKAGES.flatMap((kind) =>
    machine
      .list(join(home, kind))
      // Each package states its revision here.
      .map((version) => {
        const properties = machine.read(join(home, kind, version, "source.properties"));
        return `${kind};${version}\n${properties ?? "no revision"}`;
      }),
  );
  const java = await machine.output(javaCommand(machine), ["--version"]);
  return [node, java, home, ...packages].join("\n");
}

// Returns one line for each problem.
export async function preflight(
  options: Pick<Options, "platform" | "xcode" | "iosRuntime">,
  machine: Machine,
): Promise<string[]> {
  const problems: string[] = [];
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
  const java = javaCommand(machine);
  if (java === "java" ? !machine.has(java) : !machine.exists(java)) {
    problems.push("Java is missing. Install JDK 17 or later and set JAVA_HOME.");
  } else {
    // `java --version` prints to standard output, for example "openjdk 17.0.9".
    const version = await output(java, ["--version"]);
    const major = Number(/^\S+ (\d+)/.exec(version ?? "")?.[1]);
    if (version !== null && !(major >= 17)) {
      problems.push(`Java is version ${major || "unknown"}. Install JDK 17 or later.`);
    }
  }
  if (need("maestro", "Install Maestro 2 from https://maestro.dev and put it on PATH.")) {
    const version = await output("maestro", ["--version"]);
    // A notice can come before the version.
    const major = Number(/^(\d+)\.\d+\.\d+\s*$/m.exec(version ?? "")?.[1]);
    if (version !== null && major !== MAESTRO_MAJOR) {
      problems.push(`Maestro is version ${major || "unknown"}. Install Maestro ${MAESTRO_MAJOR}.`);
    }
  }
  if (options.platform === "android") {
    checkAndroid(machine, problems, need);
  } else {
    await checkIos(options, machine, problems, need, output);
  }
  for (const port of BACKEND_PORTS) {
    if (await machine.portInUse(port)) {
      problems.push(
        `Port ${port} is in use. Stop the process that uses it, for example \`pnpm dev\`.`,
      );
    }
  }
  return problems;
}

function checkAndroid(
  machine: Machine,
  problems: string[],
  need: (command: string, how: string) => boolean,
): void {
  need("unzip", "Install unzip.");
  const home = machine.env.ANDROID_HOME?.trim();
  if (!home || !machine.exists(home)) {
    problems.push("The Android SDK is missing. Install it and set ANDROID_HOME.");
    return;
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
}

async function checkIos(
  { xcode, iosRuntime }: Pick<Options, "xcode" | "iosRuntime">,
  machine: Machine,
  problems: string[],
  need: (command: string, how: string) => boolean,
  output: (command: string, args: string[]) => Promise<string | null>,
): Promise<void> {
  if (machine.os !== "darwin") {
    problems.push("The iOS simulator needs a Mac.");
    return;
  }
  need("pod", "Install CocoaPods.");
  if (!need("xcodebuild", `Install Xcode ${xcode}.`)) {
    return;
  }
  const version = await output("xcodebuild", ["-version"]);
  if (version === null) {
    return;
  }
  const selected = /^Xcode (\S+)/.exec(version)?.[1] ?? "unknown";
  if (selected !== xcode) {
    problems.push(
      `Xcode is version ${selected}. Select Xcode ${xcode}, or set E2E_XCODE to the version to use.`,
    );
  }
  const runtimes = await output("xcrun", ["simctl", "list", "runtimes", "--json"]);
  if (runtimes !== null && findRuntime(runtimes, iosRuntime) === null) {
    problems.push(
      `The iOS ${iosRuntime} simulator runtime for an ${IOS_DEVICE} is missing. Install it in Xcode's settings, or set E2E_IOS_RUNTIME to an installed version.`,
    );
  }
}
