/** @jest-environment node */
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inputTypeSchema } from "../../../packages/contract/src/answers";
import { Agent, type Decision, Refusal, STARTS_PER_MINUTE } from "../e2e/agent";
import {
  compareAnswers,
  expectFields,
  expectRefused,
  expectSettled,
  FLOWS,
  Mismatch,
  QUESTIONS,
  read,
} from "../e2e/flows";
import { androidPhone, androidTools } from "../e2e/lib/android";
import { checkLocalDeployment, startForwarder } from "../e2e/lib/backend";
import { type Bridge, openBridge } from "../e2e/lib/bridge";
import { buildApp, buildEnv, buildKey, checkBundle } from "../e2e/lib/build";
import { clerkUsers } from "../e2e/lib/clerk";
import { CLERK_PUBLISHABLE_KEY } from "../e2e/lib/config";
import { baseEnv, Lost, run, start } from "../e2e/lib/exec";
import { findDevices, findRuntime, iosPhone } from "../e2e/lib/ios";
import { LOST_PHONE, runMaestro } from "../e2e/lib/maestro";
import {
  clerkIssuer,
  clerkSecretKey,
  FLOW_NAMES,
  parseArguments,
  readOptions,
} from "../e2e/lib/options";
import { describeTools, type Machine, preflight } from "../e2e/lib/preflight";
import { Redactor } from "../e2e/lib/redact";
import { describe as describeReport, passed, type Report } from "../e2e/lib/report";
import { address, runSuite, type SuiteTools } from "../e2e/lib/suite";
import { affectsBuild, createWorkspace, isPrivate, sourceFiles } from "../e2e/lib/workspace";

// The simulator suite's own rules (component-mobile-app §Simulator suite),
// without a phone, a backend, or a network.

// These tests neither touch this machine nor depend on it. The suite caches
// builds in the home directory, and Jest's copy of process.env does not change
// what os.homedir() returns, so each test gets its own home here. The ports that
// look busy to the Android phone are the ones a test names.
let mockHome = "";
let mockBusyPorts: number[] = [];
jest.mock("node:os", () => ({ ...jest.requireActual("node:os"), homedir: () => mockHome }));
jest.mock("../e2e/lib/backend", () => ({
  ...jest.requireActual("../e2e/lib/backend"),
  portInUse: async (port: number) => mockBusyPorts.includes(port),
}));

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "e2e-test-"));
  mockHome = join(scratch, "home");
  mockBusyPorts = [];
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
  jest.restoreAllMocks();
});
const common = () => ({ log: join(scratch, "log"), redactor: new Redactor() });

describe("the command", () => {
  test("runs every flow, or the named ones once in the suite's order", () => {
    expect(parseArguments(["ios"])).toEqual({
      platform: "ios",
      flows: [...FLOW_NAMES],
    });
    expect(FLOW_NAMES).toHaveLength(12);
    expect(parseArguments(["android", "answers", "signup", "answers"]).flows).toEqual([
      "signup",
      "answers",
    ]);
    expect(() => parseArguments([])).toThrow("Usage:");
    expect(() => parseArguments(["android", "nope"])).toThrow('Unknown flow "nope"');
  });

  test("refuses production and malformed Clerk keys without repeating a secret", () => {
    expect(clerkIssuer(CLERK_PUBLISHABLE_KEY)).toBe(
      "https://genuine-cicada-6828.clerk.accounts.dev",
    );
    const key = (host: string) => Buffer.from(host).toString("base64");
    expect(() => clerkIssuer(`pk_live_${key("clerk.agentdesk.example$")}`)).toThrow("pk_live_");
    expect(() => clerkIssuer(`pk_test_${key("clerk.agentdesk.example$")}`)).toThrow("development");
    expect(() => clerkIssuer("")).toThrow("development");
    expect(clerkSecretKey(undefined)).toBeNull();
    expect(clerkSecretKey(" sk_test_abc123 ")).toBe("sk_test_abc123");
    for (const secret of ["sk_live_verysecret", "verysecret"]) {
      expect(() => clerkSecretKey(secret)).toThrow(/^(?!.*verysecret).*$/s);
    }
    expect(() => readOptions(["ios"], { CLERK_E2E_SECRET_KEY: "sk_live_x" })).toThrow("sk_live_");
  });

  test("the script refuses before it starts anything", async () => {
    const result = await new Promise<{ code: unknown; stderr: string }>((settle) => {
      execFile(
        resolve(__dirname, "../e2e/run"),
        ["android"],
        {
          env: { ...process.env, CLERK_E2E_SECRET_KEY: "sk_live_x" },
        },
        (error, _stdout, stderr) => settle({ code: error?.code, stderr }),
      );
    });
    expect(result.stderr).toContain("sk_live_");
    expect(result.code).toBe(2);
  });
});

// `simctl list runtimes --json` on a Mac whose first iOS 27.2 runtime is only
// for another model, as on GitHub's xcode-27 image.
function runtimes(version: string, isAvailable: boolean, model = "iPhone 17") {
  const runtime = (identifier: string, name: string) => ({
    identifier: `x.SimRuntime.${identifier}`,
    version,
    isAvailable,
    supportedDeviceTypes: [{ name }],
  });
  return JSON.stringify({
    runtimes: [runtime("iOS-27-2-iPhone19-4", "iPhone Duo"), runtime("iOS-27-2", model)],
  });
}

describe("the checks before a run", () => {
  const machine = (overrides: Partial<Machine> = {}): Machine => ({
    os: "linux",
    env: { ANDROID_HOME: "/sdk" },
    has: () => true,
    exists: () => true,
    list: () => [],
    read: () => null,
    kvm: () => true,
    portInUse: async () => false,
    output: async (command) =>
      ({
        java: "openjdk 17.0.9 2023-10-17",
        maestro: "A notice\n\n2.14.0\n",
        xcodebuild: "Xcode 27.2\nBuild version 27B52",
        xcrun: runtimes("27.2", true),
      })[command] ?? "",
    ...overrides,
  });
  const android = { platform: "android", xcode: "27.2", iosRuntime: "27.2" } as const;
  const ios = { platform: "ios", xcode: "27.2", iosRuntime: "27.2" } as const;

  test("pass on a complete machine", async () => {
    expect(await preflight(android, machine())).toEqual([]);
    expect(await preflight(ios, machine({ os: "darwin" }))).toEqual([]);
  });

  test("name everything that is missing at once", async () => {
    const problems = await preflight(
      android,
      machine({
        has: (command) => command !== "maestro" && command !== "pnpm",
        exists: (path) => path !== androidTools("/sdk").image,
        kvm: () => false,
        portInUse: async (port) => port === 8787,
      }),
    );
    expect(problems.join("\n")).toMatch(
      /^pnpm is missing.*maestro is missing.*android-35;default.*\/dev\/kvm.*Port 8787 is in use/s,
    );
    expect(await preflight(android, machine({ env: {} }))).toEqual([
      expect.stringContaining("ANDROID_HOME"),
    ]);
  });

  test("refuse old tools, another system, and a missing iOS version", async () => {
    const old = machine({
      output: async (command) => (command === "java" ? "openjdk 11.0.2" : "1.39.0"),
    });
    expect(await preflight(android, old)).toEqual([
      expect.stringContaining("JDK 17"),
      expect.stringContaining("Maestro 2"),
    ]);
    expect(await preflight(ios, machine())).toEqual(["The iOS simulator needs a Mac."]);
    expect(await preflight({ ...ios, iosRuntime: "27.4" }, machine({ os: "darwin" }))).toEqual([
      expect.stringContaining("iOS 27.4"),
    ]);
  });

  test("an iOS version matches only an available runtime of exactly that version", () => {
    expect(findRuntime(runtimes("27.2", true), "27.2")).toBe("x.SimRuntime.iOS-27-2");
    // Only the runtime for another model is installed.
    expect(findRuntime(runtimes("27.2", true, "iPhone Duo"), "27.2")).toBeNull();
    expect(findRuntime(runtimes("27.2", false), "27.2")).toBeNull();
    for (const other of ["27.2.1", "27.20", "27.0"]) {
      expect(findRuntime(runtimes(other, true), "27.2")).toBeNull();
    }
    // The pinned version wins although a patch release comes first in the list.
    const runtime = (version: string) => ({
      identifier: `x.SimRuntime.iOS-${version.replaceAll(".", "-")}`,
      version,
      isAvailable: true,
      supportedDeviceTypes: [{ name: "iPhone 17" }],
    });
    const both = JSON.stringify({ runtimes: [runtime("27.2.1"), runtime("27.2")] });
    expect(findRuntime(both, "27.2")).toBe("x.SimRuntime.iOS-27-2");
    expect(findRuntime(both, "27.2.1")).toBe("x.SimRuntime.iOS-27-2-1");
  });

  test("refuse an Xcode or an iOS version other than the selected one", async () => {
    const mac = (xcode: string, runtime: string) =>
      machine({
        os: "darwin",
        output: async (command) =>
          ({
            java: "openjdk 17.0.9",
            maestro: "2.14.0",
            xcodebuild: `Xcode ${xcode}\nBuild version 27C47`,
            xcrun: runtimes(runtime, true),
          })[command] ?? "",
      });
    expect(await preflight(ios, mac("27.2", "27.2"))).toEqual([]);
    for (const xcode of ["27.3", "27.2.1", "27.20", "28.0"]) {
      expect(await preflight(ios, mac(xcode, "27.2"))).toEqual([
        expect.stringContaining(`Xcode is version ${xcode}. Select Xcode 27.2`),
      ]);
    }
    expect(await preflight(ios, mac("27.2", "27.2.1"))).toEqual([
      expect.stringContaining("iOS 27.2 simulator runtime"),
    ]);
    const other = { ...ios, xcode: "27.3", iosRuntime: "27.2.1" };
    expect(await preflight(other, mac("27.3", "27.2.1"))).toEqual([]);
  });

  test("the versions come from the pins or from exact versions in the environment", () => {
    expect(readOptions(["ios"], {})).toMatchObject({ xcode: "27.2", iosRuntime: "27.2" });
    expect(readOptions(["ios"], { E2E_XCODE: "27.3", E2E_IOS_RUNTIME: "27.2.1" })).toMatchObject({
      xcode: "27.3",
      iosRuntime: "27.2.1",
    });
    expect(() => readOptions(["ios"], { E2E_XCODE: "27" })).toThrow("exact version");
    expect(() => readOptions(["ios"], { E2E_XCODE: "26.4" })).toThrow("27.0 or later");
    expect(() => readOptions(["ios"], { E2E_IOS_RUNTIME: "latest" })).toThrow("exact version");
  });

  test("a build's tools include the exact versions of all that builds it", async () => {
    const revisions: Record<string, string> = {
      "/sdk/ndk/27.1.1/source.properties": "Pkg.Revision = 27.1.1",
      "/sdk/platforms/android-36/source.properties": "Pkg.Revision=2",
    };
    const sdk = machine({
      list: (path) => ({ "/sdk/ndk": ["27.1.1"], "/sdk/platforms": ["android-36"] })[path] ?? [],
      read: (path) => revisions[path] ?? null,
    });
    const before = await describeTools("android", sdk);
    expect(before.join()).toContain("openjdk 17.0.9");
    // An SDK package that is updated in place keeps its directory.
    revisions["/sdk/platforms/android-36/source.properties"] = "Pkg.Revision=3";
    expect(await describeTools("android", sdk)).not.toEqual(before);

    const mac = async (pods: string, build: string) => {
      const tools = await describeTools(
        "ios",
        machine({
          output: async (command) =>
            command === "pod" ? pods : `Xcode 27.2\nBuild version ${build}`,
        }),
      );
      return tools.join();
    };
    const tools = new Set([
      await mac("1.17.0", "27B52"),
      await mac("1.17.1", "27B52"),
      await mac("1.17.0", "27B53"),
    ]);
    expect(tools.size).toBe(3);
  });
});

describe("the private copy and backend", () => {
  test("a developer's settings are neither copied nor changed", async () => {
    const repository = join(scratch, "repository");
    mkdirSync(join(repository, "apps/gateway"), { recursive: true });
    const git = (...args: string[]) =>
      run("git", args, { ...common(), cwd: repository, env: baseEnv(), timeoutMs: 10_000 });
    await git("init", "-q");
    writeFileSync(join(repository, ".gitignore"), ".env*\n.dev.vars*\n");
    writeFileSync(join(repository, ".env.local"), "CONVEX_DEPLOYMENT=dev:mine\n");
    writeFileSync(join(repository, "apps/gateway/.dev.vars"), "SERVICE_SECRET=mine\n");
    writeFileSync(join(repository, "untracked.ts"), "export {};\n");
    writeFileSync(join(repository, "google-services.json"), "{}\n");
    await git("add", ".gitignore");
    const files = await sourceFiles(repository, common());
    expect(files).toEqual([".gitignore", "untracked.ts"]);
    const workspace = createWorkspace(repository, files);
    try {
      writeFileSync(join(workspace.root, ".env.local"), "CONVEX_DEPLOYMENT=anonymous:x\n");
      expect(existsSync(join(workspace.root, "untracked.ts"))).toBe(true);
      expect(readFileSync(join(repository, ".env.local"), "utf8")).toContain("dev:mine");
    } finally {
      workspace.remove();
    }
    expect(existsSync(workspace.temp)).toBe(false);
    // A copy that fails halfway leaves nothing.
    const copies = () => readdirSync(tmpdir()).filter((name) => name.startsWith("agentdesk-e2e-"));
    const before = copies();
    expect(() => createWorkspace(repository, [...files, "gone.ts"])).toThrow("gone.ts");
    expect(copies()).toEqual(before);
    expect(isPrivate("apps/mobile/.env.example")).toBe(false);
  });

  test("only a local deployment that needs no login is used", () => {
    const local = [
      "CONVEX_DEPLOYMENT=anonymous:anonymous-agent # comment",
      "CONVEX_URL=http://127.0.0.1:3210",
      "CONVEX_SITE_URL=http://127.0.0.1:3211",
    ].join("\n");
    expect(() => checkLocalDeployment(local)).not.toThrow();
    expect(() => checkLocalDeployment(local.replace("anonymous:", "dev:"))).toThrow("local");
    expect(() =>
      checkLocalDeployment(local.replace("http://127.0.0.1:3210", "https://x.convex.cloud")),
    ).toThrow("local");
  });

  test("a child sees no deployment, analytics, or cloud setting of the caller", () => {
    expect(
      baseEnv({
        PATH: "/bin",
        PNPM_HOME: "/pnpm",
        CONVEX_DEPLOY_KEY: "x",
        CLERK_E2E_SECRET_KEY: "x",
        CLOUDFLARE_API_TOKEN: "x",
        EXPO_PUBLIC_POSTHOG_KEY: "x",
      }),
    ).toEqual({ CI: "1", PATH: "/bin", PNPM_HOME: "/pnpm" });
  });
});

describe("the app build", () => {
  const options = { clerkPublishableKey: CLERK_PUBLISHABLE_KEY };

  test("carries the suite's variable and no analytics key", () => {
    const env = buildEnv(options, {});
    expect(env.AGENTDESK_E2E_BUILD).toBe("1");
    expect(env.EXPO_PUBLIC_CONVEX_URL).toBe("http://127.0.0.1:3210");
    expect(Object.keys(env).join()).not.toMatch(/POSTHOG|SECRET/);
  });

  test("is reused only for the same platform, source, tools, and configuration", () => {
    const key = buildKey("android", options, "source", ["tools"]);
    expect(buildKey("android", options, "source", ["tools"])).toBe(key);
    expect(
      new Set([
        key,
        buildKey("ios", options, "source", ["tools"]),
        buildKey("android", options, "other", ["tools"]),
        buildKey("android", options, "source", ["other"]),
        buildKey("android", { clerkPublishableKey: "pk_test_x" }, "source", ["tools"]),
      ]).size,
    ).toBe(5);
    expect(affectsBuild("apps/mobile/src/button.tsx")).toBe(true);
    expect(affectsBuild("convex/decisions/refs.ts")).toBe(true);
    expect(affectsBuild("pnpm-lock.yaml")).toBe(true);
    expect(affectsBuild("apps/mobile/e2e/lib/build.ts")).toBe(true);
    expect(affectsBuild("apps/mobile/e2e/lib/suite.ts")).toBe(false);
    expect(affectsBuild("apps/mobile/e2e/flows/pair.yaml")).toBe(false);
  });

  test("an app is built again when its source, recipe, or tools change", async () => {
    const root = join(scratch, "copy");
    const recipe = "apps/mobile/e2e/lib/build.ts";
    const files = ["apps/mobile/src/a.ts", recipe];
    for (const file of files) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "one");
    }
    // Stand-ins for Expo, Gradle, and unzip. Each build makes another app.
    const executable = (path: string, body: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, `#!/bin/bash\nset -e\n${body}\n`, { mode: 0o755 });
    };
    const gradle = join(scratch, "gradlew");
    executable(
      gradle,
      `out=app/build/outputs/apk/release; mkdir -p $out; echo x >> ${join(scratch, "builds")}; cp ${join(scratch, "builds")} $out/app-release.apk; touch ${join(scratch, "installed")}`,
    );
    executable(
      join(root, "apps/mobile/node_modules/.bin/expo"),
      `mkdir -p android; cp ${gradle} android/gradlew`,
    );
    executable(
      join(scratch, "bin/unzip"),
      `mkdir -p "$6/assets"; echo http://127.0.0.1:3210 > "$6/assets/index.android.bundle"`,
    );
    // The builds in a home directory, with their sizes and times.
    const cachedBuilds = (home: string) => {
      const builds = join(home, ".cache/agentdesk-e2e/builds");
      return (existsSync(builds) ? readdirSync(builds, { recursive: true }) : []).map((entry) => {
        const { size, mtimeMs } = statSync(join(builds, String(entry)));
        return `${entry} ${size} ${mtimeMs}`;
      });
    };
    const developer = jest.requireActual<typeof import("node:os")>("node:os").homedir();
    const developerBuilds = cachedBuilds(developer);
    const { PATH } = process.env;
    process.env.PATH = `${join(scratch, "bin")}:${PATH}`;
    try {
      const workspace = { root, files, temp: scratch, home: scratch, remove: () => undefined };
      const settings = readOptions(["android"], {});
      let jdk = "17.0.9";
      // Like Gradle, the first build installs an SDK package.
      const tools = async () => [jdk, ...(existsSync(join(scratch, "installed")) ? ["ndk"] : [])];
      const build = async (describe = tools) => {
        const { app, reused } = await buildApp(workspace, settings, describe, {
          redactor: new Redactor(),
          logs: scratch,
        });
        expect(app.startsWith(scratch)).toBe(true);
        return { reused, builds: readFileSync(app, "utf8").length / 2 };
      };
      expect(await build()).toEqual({ reused: false, builds: 1 });
      expect(await build()).toEqual({ reused: true, builds: 1 });
      jdk = "17.0.10";
      expect(await build()).toEqual({ reused: false, builds: 2 });
      expect(await build()).toEqual({ reused: true, builds: 2 });
      writeFileSync(join(root, recipe), "two");
      expect(await build()).toEqual({ reused: false, builds: 3 });
      writeFileSync(join(root, "apps/mobile/src/a.ts"), "two");
      expect(await build()).toEqual({ reused: false, builds: 4 });
      expect(await build()).toEqual({ reused: true, builds: 4 });
      // The JDK changes while the app builds. This run can use that app, but no
      // later run finds it, neither under the old JDK nor under the new one.
      const during = ["18", "19"];
      expect(await build(async () => [during.shift() ?? "", "ndk"])).toEqual({
        reused: false,
        builds: 5,
      });
      jdk = "19";
      expect(await build()).toEqual({ reused: false, builds: 6 });
      // The cache was the test's own, and the developer's builds are as before.
      expect(cachedBuilds(homedir())).not.toEqual([]);
      expect(cachedBuilds(developer)).toEqual(developerBuilds);
    } finally {
      process.env.PATH = PATH;
    }
  });

  test("must embed JavaScript for the private backend", () => {
    expect(() => checkBundle(Buffer.from("..http://127.0.0.1:3210.."))).not.toThrow();
    expect(() => checkBundle(Buffer.from("https://x.convex.cloud"))).toThrow("private backend");
  });
});

describe("processes and logs", () => {
  test("a stopped process takes its children with it", async () => {
    const pidFile = join(scratch, "pid");
    const service = start("bash", ["-c", `sleep 60 & echo $! > ${pidFile}; wait`], {
      ...common(),
      env: baseEnv(),
    });
    while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") {
      await new Promise((settle) => setTimeout(settle, 20));
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    await service.stop();
    await new Promise((settle) => setTimeout(settle, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("a failure, a time limit, and a stop each end a command with its reason", async () => {
    const options = { ...common(), env: baseEnv(), timeoutMs: 10_000 };
    await expect(run("bash", ["-c", "echo why; exit 3"], options)).rejects.toThrow(
      /exited with 3\nwhy/,
    );
    await expect(run("sleep", ["30"], { ...options, timeoutMs: 100 })).rejects.toThrow(
      "took longer than",
    );
    const signal = AbortSignal.timeout(100);
    await expect(run("sleep", ["30"], { ...options, signal })).rejects.toThrow("was stopped");
    await expect(run("no-such-tool", [], options)).rejects.toThrow("could not start");
  });

  test("a log that cannot be written stops neither a command nor the cleanup", async () => {
    const complaint = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const options = {
      ...common(),
      log: join(scratch, "missing", "log"),
      env: baseEnv(),
      timeoutMs: 10_000,
    };
    expect(await run("bash", ["-c", "echo one; echo two"], options)).toBe("one\ntwo\n");
    expect(complaint).toHaveBeenCalledTimes(1);
  });

  test("no secret reaches a log or an error", async () => {
    const options = { ...common(), env: baseEnv(), timeoutMs: 10_000 };
    options.redactor.add("generated-service-secret");
    const token = `adc_${"a1".repeat(20)}`;
    const command = `echo generated-service-secret ${token} sk_test_abcDEF123; exit 1`;
    const error = await run("bash", ["-c", command], options).catch((e: Error) => e.message);
    for (const text of [error, readFileSync(options.log, "utf8")]) {
      expect(text).toContain("[redacted]");
      expect(text).not.toMatch(/generated-service-secret|adc_|sk_test_/);
    }
  });
});

describe("a command that lost the phone", () => {
  const shell = (script: string, quietMs = 300) =>
    run("sh", ["-c", script], {
      ...common(),
      env: baseEnv(),
      timeoutMs: 20_000,
      lost: { pattern: LOST_PHONE, quietMs },
    });
  const LINE = "Device became unreachable while processing terminateApp";

  test("is stopped once it hangs, long before its time limit", async () => {
    const started = Date.now();
    const error = await shell(`echo "${LINE}" >&2; echo "  at a trace"; sleep 30`).catch((e) => e);
    expect(error).toBeInstanceOf(Lost);
    expect(error.message).toContain(`hung and was stopped after: ${LINE}`);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("is lost too when it ends by itself, and may still recover", async () => {
    const ended = shell(`echo "${LINE}"; exit 1`);
    await expect(ended).rejects.toBeInstanceOf(Lost);
    await expect(ended).rejects.toThrow("exited with 1 after:");
    await expect(
      shell(`echo "${LINE}"; for i in 1 2 3 4 5 6; do sleep 0.1; echo "$i"; done`, 1500),
    ).resolves.toContain("6");
    const other = shell("echo 'Assertion is false: \"Settings\" is visible'; exit 1");
    await expect(other).rejects.toThrow("exited with 1");
    await expect(other).rejects.not.toBeInstanceOf(Lost);
  });

  test("is known by what Maestro prints", () => {
    for (const line of [
      'Exception in thread "main" ios.IOSDeviceErrors$Unreachable: Device became unreachable while processing terminateApp',
      "Caused by: maestro.utils.network.XCUITestServerError$Unreachable: Transport unreachable while processing tap",
      "maestro.DeviceUnreachableException: Device became unreachable during terminateApp",
      "iOS driver not ready in time, consider increasing timeout",
      "Maestro Android driver did not start up in time on emulator [ emulator-5554 ]",
    ]) {
      expect(line).toMatch(LOST_PHONE);
    }
    for (const line of [
      'Assertion is false: "Delete Account" is visible',
      'Tap on "Try Again"... FAILED',
      'No visible element found: "Account"',
      "account: failed deletion... COMPLETED",
    ]) {
      expect(line).not.toMatch(LOST_PHONE);
    }
  });
});

describe("a stopped run", () => {
  const { PATH, ANDROID_HOME } = process.env;
  afterEach(() => {
    process.env.PATH = PATH;
    if (ANDROID_HOME === undefined) {
      delete process.env.ANDROID_HOME;
    } else {
      process.env.ANDROID_HOME = ANDROID_HOME;
    }
  });
  // Puts a stand-in for a tool on disk, which records how it is called.
  const calls = () => readFileSync(join(scratch, "calls"), "utf8");
  function tool(directory: string, name: string, body = "") {
    mkdirSync(directory, { recursive: true });
    const script = `#!/bin/bash\necho "$*" >> ${join(scratch, "calls")}\n${body}\n`;
    writeFileSync(join(directory, name), script, { mode: 0o755 });
  }

  // An iPhone whose `xcrun simctl` is a stand-in. `create` is what that command
  // does. The list of devices holds one simulator of this run and one of another.
  function fakeIphone(create: string, signal: AbortSignal) {
    const bin = join(scratch, "bin");
    writeFileSync(join(scratch, "runtimes"), runtimes("27.2", true));
    writeFileSync(
      join(scratch, "devices"),
      JSON.stringify({
        devices: {
          "iOS-27-0": [{ name: "agentdesk-e2e-r2", udid: "ANOTHER-RUN" }],
          "iOS-27-2": [{ name: "agentdesk-e2e-r1", udid: "THE-UDID" }],
        },
      }),
    );
    tool(bin, "xcrun", `case "$2" in list) cat ${scratch}/$3;; create) ${create};; esac`);
    process.env.PATH = `${bin}:${PATH}`;
    return iosPhone({
      logs: scratch,
      version: "27.2",
      runId: "r1",
      redactor: new Redactor(),
      signal,
    });
  }
  const until = async (condition: () => boolean) => {
    while (!condition()) {
      await new Promise((settle) => setTimeout(settle, 20));
    }
  };

  test("still removes the iPhone simulator", async () => {
    const stop = new AbortController();
    const phone = fakeIphone("echo THE-UDID", stop.signal);
    await phone.boot();
    stop.abort();
    await expect(phone.install("app")).rejects.toThrow("stopped");
    await phone.remove();
    expect(calls()).toMatch(/simctl shutdown THE-UDID\nsimctl delete THE-UDID\n$/);
  });

  test("still removes a simulator that was being created", async () => {
    const stop = new AbortController();
    const made = join(scratch, "made");
    const phone = fakeIphone(`touch ${made}; sleep 0.5; echo THE-UDID`, stop.signal);
    const boot = phone.boot();
    boot.catch(() => undefined);
    await until(() => existsSync(made));
    stop.abort();
    await expect(boot).rejects.toThrow();
    await phone.remove();
    expect(calls()).not.toContain("bootstatus");
    expect(calls()).toMatch(/simctl shutdown THE-UDID\nsimctl delete THE-UDID\n$/);
  });

  test("finds a simulator by its name when its creation reports no id", async () => {
    const phone = fakeIphone("exit 1", new AbortController().signal);
    await expect(phone.boot()).rejects.toThrow("exited with 1");
    await phone.remove();
    expect(calls()).toMatch(/simctl shutdown THE-UDID\nsimctl delete THE-UDID\n$/);
    expect(calls()).not.toContain("ANOTHER-RUN");
    expect(findDevices(JSON.stringify({ devices: {} }), "agentdesk-e2e-r1")).toEqual([]);
  });

  test("still reaches the Android phone, but never another one at its address", async () => {
    const sdk = join(scratch, "sdk");
    process.env.ANDROID_HOME = sdk;
    tool(join(sdk, "platform-tools"), "adb", 'case "$*" in *boot_completed*) echo 1;; esac');
    tool(join(sdk, "cmdline-tools/latest/bin"), "avdmanager");
    tool(
      join(sdk, "emulator"),
      "emulator",
      `echo $$ > ${join(scratch, "emulator")}; exec sleep 60`,
    );
    const stop = new AbortController();
    const phone = androidPhone({
      logs: scratch,
      temp: scratch,
      redactor: new Redactor(),
      signal: stop.signal,
    });
    await phone.boot();
    stop.abort();
    try {
      await phone.ready();
      expect(calls()).toMatch(/wait-for-device\n.*reverse tcp:3210 tcp:3210\n$/);
      process.kill(Number(readFileSync(join(scratch, "emulator"), "utf8")), "SIGKILL");
      await new Promise((settle) => setTimeout(settle, 200));
      const before = calls();
      await expect(phone.ready()).rejects.toThrow("not running");
      await expect(phone.reset()).rejects.toThrow("not running");
      expect(() => phone.id()).toThrow("not running");
      expect(calls()).toBe(before);
    } finally {
      await phone.remove();
    }
  });
});

// The suite takes the first free pair of emulator ports, and stops the adb server
// only when none ran before it.
test.each([
  { machine: "an idle machine", busy: [], id: "emulator-5554", stopsAdb: true },
  {
    machine: "a machine with another emulator",
    busy: [5037, 5554, 5555],
    id: "emulator-5556",
    stopsAdb: false,
  },
])("the phone's cleanup survives the emulator's exit on $machine", async (expected) => {
  mockBusyPorts = expected.busy;
  const sdk = join(scratch, "sdk");
  const pid = join(scratch, "emulator-pid");
  const adbCalls = join(scratch, "adb-calls");
  const executable = (path: string, body: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  };
  executable(
    join(sdk, "platform-tools/adb"),
    `echo "$*" >> ${adbCalls}; case "$*" in *boot_completed*) echo 1;; *--remove-all*) kill -9 $(cat ${pid}); sleep 0.3;; esac`,
  );
  executable(join(sdk, "cmdline-tools/latest/bin/avdmanager"), "");
  executable(join(sdk, "emulator/emulator"), `echo $$ > ${pid}; exec sleep 60`);
  const { ANDROID_HOME } = process.env;
  process.env.ANDROID_HOME = sdk;
  try {
    const phone = androidPhone({ logs: scratch, temp: scratch, redactor: new Redactor() });
    await phone.boot();
    const id = phone.id();
    expect(id).toBe(expected.id);
    await phone.remove();
    const calls = readFileSync(adbCalls, "utf8").trim().split("\n");
    // The emulator exits during this command, and the cleanup goes on after it.
    expect(calls.slice(calls.indexOf(`-s ${id} reverse --remove-all`))).toEqual([
      `-s ${id} reverse --remove-all`,
      ...(expected.stopsAdb ? ["kill-server"] : []),
    ]);
  } finally {
    if (ANDROID_HOME === undefined) {
      delete process.env.ANDROID_HOME;
    } else {
      process.env.ANDROID_HOME = ANDROID_HOME;
    }
  }
});

// A decision as the gateway returns it.
function decision(fields: Partial<Decision>): Decision {
  return {
    id: "d",
    title: "Title",
    state: "pending",
    answer: null,
    answered_via: null,
    note: null,
    priority: "normal",
    notification_action: null,
    applied_by_default: false,
    chat_message: null,
    relayed_by_agent_session_id: null,
    parent_id: null,
    follow_up_ids: [],
    agent_session_id: "s",
    ...fields,
  };
}

describe("the agent script", () => {
  test("stays under the gateway's limit on sign-in requests", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const at: number[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async () => {
      at.push(now);
      return Response.json({
        user_code: "ABCD2345",
        device_secret: "s",
        interval: 2,
        expires_in: 600,
      });
    });
    jest.spyOn(global, "setTimeout").mockImplementation(((done: () => void, ms = 0) => {
      now += ms;
      queueMicrotask(done);
      return 0;
    }) as unknown as typeof setTimeout);
    jest.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const agent = new Agent(() => undefined);
    for (let i = 0; i < STARTS_PER_MINUTE + 2; i += 1) {
      await agent.startSignIn("box", { harnesses: ["claude-code"] });
    }
    expect(at[STARTS_PER_MINUTE - 1]).toBe(1_000_000);
    expect(at[STARTS_PER_MINUTE]).toBeGreaterThanOrEqual(1_060_000);
  });

  test("asks a decision of each input type", () => {
    expect(new Set(QUESTIONS.map(({ ask }) => ask.input_type))).toEqual(
      new Set(inputTypeSchema.options),
    );
  });

  test("reports each answer that is missing, pending, stale, or wrong", () => {
    const expected = QUESTIONS.map(({ ask, expected: answer, note }, i) => ({
      id: `d${i}`,
      title: ask.title,
      answer,
      note,
    }));
    const read = expected.map(({ id, title, answer, note = null }) =>
      decision({ id, title, state: "answered", answer, answered_via: "app", note }),
    );
    expect(compareAnswers(expected, read)).toEqual([]);
    const changed = (index: number, change: Partial<Decision>) =>
      read.map((decision, i) => (i === index ? { ...decision, ...change } : decision));
    expect(compareAnswers(expected, read.slice(1))).toHaveLength(1);
    expect(compareAnswers(expected, changed(0, { state: "pending", answer: null }))).toHaveLength(
      1,
    );
    expect(compareAnswers(expected, changed(0, { answered_via: "default" }))).toHaveLength(1);
    expect(compareAnswers(expected, changed(3, { title: "Another" }))).toHaveLength(1);
    expect(compareAnswers(expected, changed(1, { note: null }))).toEqual([
      expect.stringContaining("expected the note"),
    ]);
    const wrong = { kind: "options" as const, option_ids: ["ios"] };
    expect(compareAnswers(expected, changed(2, { answer: wrong }))).toEqual([
      expect.stringContaining('read {"kind":"options","option_ids":["ios"]}'),
    ]);
  });
});

describe("the checks through the gateway", () => {
  test("a field that reads back wrong is a finding", () => {
    const read = decision({ state: "answered", answer: { kind: "option", option_id: "a" } });
    const answer = { kind: "option", option_id: "a" } as const;
    expect(() => expectFields("It", read, { state: "answered", answer })).not.toThrow();
    expect(() => expectFields("It", read, { state: "expired" })).toThrow(Mismatch);
    expect(() => expectFields("It", read, { answer: { kind: "option", option_id: "b" } })).toThrow(
      /It: expected answer .*"b".*read .*"a"/,
    );
  });

  // Another decision can hold the very fields that a check expects.
  test("another decision with the same fields is a finding", async () => {
    const pending = { state: "pending", answer: null };
    const approved = {
      state: "answered",
      answer: { kind: "approve" },
      answered_via: "app",
    } as const;
    const returns = (...decisions: Decision[]) => jest.fn(async () => ({ decisions }));
    const { signal } = new AbortController();

    const right = decision({ id: "asked", ...pending });
    await expect(read(returns(right), "asked")).resolves.toEqual(right);
    const wrong = 'The gateway returned other ("Title") for asked';
    await expect(read(returns(decision({ id: "other", ...pending })), "asked")).rejects.toThrow(
      new Mismatch(wrong),
    );
    await expect(read(returns(right, decision({ id: "other" })), "asked")).rejects.toThrow(
      Mismatch,
    );
    await expect(read(returns(), "asked")).rejects.toThrow("returned no decision for asked");

    const settled = decision({ id: "asked", ...approved });
    await expectSettled(returns(settled), "asked", approved, signal);
    // It is reported at once, without the wait for an answer.
    const other = returns(decision({ id: "other", ...approved }));
    await expect(expectSettled(other, "asked", approved, signal)).rejects.toThrow(
      new Mismatch(wrong),
    );
    expect(other).toHaveBeenCalledTimes(1);
  });

  // `shown` is what Maestro reads from the screen, and `menu` what the phone's own
  // menu copies from it.
  async function copyKey(phone: { clipboard: string | null; shown: string; menu?: string }) {
    let clipboard = phone.clipboard;
    const hidden: string[] = [];
    const { steps = {} } = await FLOWS.keys({
      phone: {
        clipboard: async () => clipboard,
        clearClipboard: async () => {
          clipboard = "nothing";
        },
        paste: async () => undefined,
      },
      hide: (secret: string) => hidden.push(secret),
    } as unknown as Parameters<typeof FLOWS.keys>[0]);
    const step = async (name: string, value = "") =>
      steps[name]?.(value, new AbortController().signal);
    await step("boxes-copied");
    clipboard = phone.menu ?? clipboard;
    await step("boxes-secret", phone.shown);
    await step("pasted", phone.clipboard === null ? "Label adk_".concat("a".repeat(43)) : "");
    return hidden;
  }

  test("Copy is compared with the key on the screen, not with itself", async () => {
    const key = `adk_${"a".repeat(43)}`;
    const other = `adk_${"b".repeat(43)}`;
    const name = "Install key secret";
    expect(await copyKey({ clipboard: key, shown: name, menu: key })).toContain(key);
    await copyKey({ clipboard: null, shown: `${name}, ${key}` });
    // The button wrote another key than the one that the screen shows.
    await expect(copyKey({ clipboard: other, shown: name, menu: key })).rejects.toThrow(Mismatch);
    await expect(copyKey({ clipboard: null, shown: other })).rejects.toThrow(Mismatch);
    // Nothing came from the screen, so the button's own text does not count.
    await expect(copyKey({ clipboard: key, shown: name })).rejects.toThrow(
      "The app did not give the secret of CI boxes",
    );
  });

  test("only the expected refusal counts as one", async () => {
    const refuse = (status: number, code: string) =>
      Promise.reject(new Refusal("/mcp", status, JSON.stringify({ error: { code } })));
    await expectRefused("It", refuse(401, "unauthenticated"), 401);
    await expectRefused("It", refuse(200, "not_found"), "not_found");
    await expect(expectRefused("It", Promise.resolve({ ok: true }), 401)).rejects.toThrow(Mismatch);
    // An outage is not the refusal, and another attempt can still pass.
    const outage = expectRefused("It", refuse(503, "unavailable"), 401);
    await expect(outage).rejects.toThrow(Refusal);
    await expect(
      expectRefused("It", Promise.reject(new TypeError("fetch failed")), 401),
    ).rejects.toThrow("fetch failed");
  });

  test("the agent reports a decline, a Mac's token, and a refused token", async () => {
    const learned: string[] = [];
    const agent = new Agent((secret) => learned.push(secret));
    const { signal } = new AbortController();
    const signIn = { code: "c", deviceSecret: "s", intervalMs: 1, expiresAt: Date.now() + 5000 };
    const answers = [
      Response.json({ status: "pending" }),
      Response.json({ status: "declined" }),
      Response.json({ status: "approved", api_token: { token: "adp_mac" } }),
      Response.json({ status: "enrolled", connections: [{ harness: "codex", token: "adc_box" }] }),
      Response.json({ harness: "macos" }),
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
      Response.json({ error: { code: "unavailable" } }, { status: 503 }),
    ];
    jest.spyOn(global, "fetch").mockImplementation(async () => answers.shift() ?? Response.error());
    expect((await agent.outcome(signIn, signal)).status).toBe("declined");
    expect((await agent.outcome(signIn, signal)).api_token?.token).toBe("adp_mac");
    expect((await agent.enroll("adk_x", "box", ["codex"], signal)).status).toBe("enrolled");
    expect(learned).toEqual(["adp_mac", "adc_box"]);
    expect(await agent.connected("adp_mac", signal)).toBe("macos");
    expect(await agent.connected("adp_mac", signal)).toBeNull();
    await expect(agent.connected("adp_mac", signal)).rejects.toMatchObject({ status: 503 });
  });
});

// A real request. Jest's fetch is React Native's, which has no network here.
function send(url: string, token = "", body = ""): Promise<{ status: number; text: string }> {
  return new Promise((settle, fail) => {
    const headers = { Authorization: `Bearer ${token}` };
    const sent = request(url, { method: "POST", headers, agent: false }, (response) => {
      let text = "";
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => settle({ status: response.statusCode ?? 0, text }));
      response.on("error", fail);
    });
    sent.on("error", fail);
    sent.end(body);
  });
}

describe("the bridge between the two halves", () => {
  const call = (bridge: Bridge, step: string, value = "", token = bridge.token) =>
    send(`${bridge.url}/${step}`, token, JSON.stringify({ value }));
  const { signal } = new AbortController();

  test("runs a step once, with its value, and returns its results", async () => {
    const step = jest.fn(async (value: string) => ({ digest: `got ${value}` }));
    const bridge = await openBridge({ step, other: async () => undefined }, { signal });
    try {
      expect(bridge.missed()).toEqual(["step", "other"]);
      for (const value of ["x", "y"]) {
        const { status, text } = await call(bridge, "step", value);
        expect([status, JSON.parse(text)]).toEqual([200, { digest: "got x" }]);
      }
      expect(step).toHaveBeenCalledTimes(1);
      expect(bridge.missed()).toEqual(["other"]);
      expect(bridge.failure()).toBeNull();
    } finally {
      await bridge.stop();
    }
    await expect(call(bridge, "other")).rejects.toThrow();
  });

  test("refuses another attempt's token and a step that does not exist", async () => {
    const step = jest.fn(async () => undefined);
    const bridge = await openBridge({ step }, { signal });
    try {
      expect((await call(bridge, "step", "", "0".repeat(48))).status).toBe(401);
      expect(step).not.toHaveBeenCalled();
      expect(bridge.failure()).toBeNull();
      expect((await call(bridge, "constructor")).status).toBe(404);
      expect(String(bridge.failure())).toContain('unknown step "constructor"');
    } finally {
      await bridge.stop();
    }
  });

  test("keeps a step's error to itself, and ends a step that takes too long", async () => {
    const bridge = await openBridge(
      {
        wrong: async () => {
          throw new Mismatch("read adc_secret");
        },
        slow: () => new Promise<void>(() => undefined),
      },
      { signal, timeoutMs: 50, stopMs: 50 },
    );
    try {
      const wrong = await call(bridge, "wrong");
      expect(wrong.status).toBe(500);
      expect(wrong.text).not.toContain("adc_secret");
      expect(bridge.failure()).toBeInstanceOf(Mismatch);
      expect((await call(bridge, "slow")).status).toBe(500);
    } finally {
      await bridge.stop();
    }
  });

  test("ends its steps with the attempt", async () => {
    const attempt = new AbortController();
    const bridge = await openBridge(
      { slow: () => new Promise<void>(() => undefined) },
      { signal: attempt.signal, stopMs: 50 },
    );
    const waiting = call(bridge, "slow");
    await new Promise((settle) => setTimeout(settle, 50));
    attempt.abort();
    expect((await waiting).status).toBe(500);
    expect(String(bridge.failure())).toContain("was stopped");
    await bridge.stop();
  });
});

test("a stopped bridge has no step at work any more", async () => {
  const events: string[] = [];
  const bridge = await openBridge(
    {
      late: async () => {
        await new Promise((settle) => setTimeout(settle, 200));
        events.push("the step ended");
      },
    },
    { signal: new AbortController().signal, timeoutMs: 20 },
  );
  // The step takes too long, so the flow goes on without it.
  expect((await send(`${bridge.url}/late`, bridge.token, "{}")).status).toBe(500);
  expect(events).toEqual([]);
  await bridge.stop();
  expect(events).toEqual(["the step ended"]);
});

test("the app's connection goes through the forwarder until it is offline", async () => {
  const server = createServer((_request, response) => response.end("deployment"));
  const listen = (on: Server) =>
    new Promise<number>((settle) => {
      on.listen(0, "127.0.0.1", () => settle((on.address() as AddressInfo).port));
    });
  const to = await listen(server);
  // A port that was free a moment ago.
  const probe = createServer();
  const from = await listen(probe);
  await new Promise((settle) => probe.close(settle));
  const forwarder = await startForwarder(from, to);
  const get = async () => (await send(`http://127.0.0.1:${from}`)).text;
  try {
    expect(await get()).toBe("deployment");
    forwarder.setOnline(false);
    await expect(get()).rejects.toThrow();
    forwarder.setOnline(true);
    expect(await get()).toBe("deployment");
  } finally {
    await forwarder.stop();
    server.closeAllConnections();
    await new Promise((settle) => server.close(settle));
  }
  await expect(get()).rejects.toThrow();
});

describe("the evidence of a flow", () => {
  const { PATH } = process.env;
  afterEach(() => {
    process.env.PATH = PATH;
  });
  // A stand-in for Maestro that leaves one screenshot of the flow's own, one of
  // the failure, and what it got.
  async function fail(secretShown: boolean) {
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "maestro"),
      '#!/bin/bash\necho "$*" > args\necho "token $MAESTRO_BRIDGE_TOKEN"\nmkdir -p debug/keys/screenshots\ntouch own.png debug/keys/screenshots/step-001-tap.png\nexit 1\n',
      { mode: 0o755 },
    );
    const evidence = join(scratch, `evidence-${secretShown}`);
    const redactor = new Redactor();
    redactor.add("bridge-token");
    await expect(
      runMaestro({
        env: { PATH: `${bin}:${PATH}` },
        device: "phone",
        file: "keys.yaml",
        variables: { CODE: "ABCD2345" },
        secrets: { MAESTRO_BRIDGE_TOKEN: "bridge-token" },
        secretShown: () => secretShown,
        scratch: join(scratch, "maestro"),
        evidence,
        redactor,
      }),
    ).rejects.toThrow("exited with 1");
    return { files: readdirSync(evidence).sort(), log: join(evidence, "maestro.log") };
  }

  test("has the failure's screenshot, unless a secret can be on it", async () => {
    // Maestro is found through this process's PATH.
    process.env.PATH = `${join(scratch, "bin")}:${PATH}`;
    expect((await fail(false)).files).toEqual(["maestro.log", "own.png", "step-001-tap.png"]);
    expect((await fail(true)).files).toEqual(["maestro.log", "own.png"]);
  });

  test("has no secret in an argument or a log", async () => {
    process.env.PATH = `${join(scratch, "bin")}:${PATH}`;
    const { log } = await fail(false);
    expect(readFileSync(join(scratch, "maestro/args"), "utf8")).not.toContain("bridge-token");
    expect(readFileSync(log, "utf8")).toContain("token [redacted]");
  });
});

describe("the suite", () => {
  const signupOnly = Object.fromEntries(FLOW_NAMES.map((name) => [name, FLOWS.signup]));
  const original = { ...FLOWS };
  beforeEach(() => Object.assign(FLOWS, signupOnly));
  afterEach(() => Object.assign(FLOWS, original));

  // `outcomes` holds one entry for each attempt in order: null passes.
  function tools(outcomes: Record<string, (Error | null)[]>, overrides: Partial<SuiteTools> = {}) {
    const taps: string[] = [];
    const value: SuiteTools = {
      runId: "r1",
      agent: new Agent(() => undefined),
      backend: { call: async () => null, setOnline: jest.fn() },
      phone: {
        reset: jest.fn(async () => undefined),
        clipboard: async () => null,
        clearClipboard: async () => undefined,
        paste: async () => undefined,
      },
      hide: () => undefined,
      tap: async (file, variables, evidence) => {
        taps.push(`${evidence} ${file} ${variables.SIGNED_UP ?? ""}`.trim());
        const error = outcomes[file]?.shift();
        if (error) {
          throw error;
        }
      },
      saveLog: async () => undefined,
      clerk: null,
      signal: new AbortController().signal,
      say: () => undefined,
      ...overrides,
    };
    return { value, taps };
  }
  const report = (result: Awaited<ReturnType<typeof runSuite>>): Report => ({
    run: "r1",
    platform: "android",
    startedAt: "now",
    seconds: 1,
    setup: [],
    ...result,
  });

  test("a failed flow is reported and the flows after it still run", async () => {
    const { value, taps } = tools({ "signup.yaml": [new Error("one"), new Error("two")] });
    const result = await runSuite(["signup", "pair"], value);
    expect(result.flows.map(({ status }) => status)).toEqual(["failed", "passed"]);
    expect(result.flows[0]?.failures).toEqual(["one", "two"]);
    expect(taps).toEqual([
      "r1-signup-1 signup.yaml",
      "r1-signup-1-cleanup steps/delete-account.yaml no",
      "r1-signup-2 signup.yaml",
      "r1-signup-2-cleanup steps/delete-account.yaml no",
      "r1-pair-1 pair.yaml",
      "r1-pair-1-cleanup steps/delete-account.yaml yes",
    ]);
    expect(value.phone.reset).toHaveBeenCalledTimes(3);
    expect(passed(report(result))).toBe(false);
  });

  test("a pass after a retry is named, and each attempt has its own address", async () => {
    const { value } = tools({ "signup.yaml": [new Error("a lost tap")] });
    const result = await runSuite(["signup"], value);
    expect(result.flows[0]?.status).toBe("passed after a retry");
    expect(passed(report(result))).toBe(true);
    expect(describeReport(report(result))).toMatch(/passed after a retry.*a lost tap/s);
    expect(result.usersLeft).toEqual([address("r1-signup-1"), address("r1-signup-2")]);
    expect(address("x")).toMatch(/\+clerk_test@example\.com$/);
  });

  test("a wrong answer is final", async () => {
    FLOWS.answers = async () => ({
      variables: {},
      work: async ({ appDone }) => {
        await appDone;
        throw new Mismatch("read back another answer");
      },
    });
    const { value, taps } = tools({});
    const result = await runSuite(["answers"], value);
    expect(result.flows[0]).toMatchObject({
      status: "failed",
      failures: ["read back another answer"],
    });
    expect(taps).toHaveLength(2);
    expect(passed(report(result))).toBe(false);
  });

  test("a flow file that skips a step fails, and a step's own error explains a failure", async () => {
    FLOWS.answers = async () => ({
      variables: {},
      work: ({ appDone }) => appDone,
      steps: { cancel: async () => undefined },
    });
    const skipped = await runSuite(["answers"], tools({}).value);
    expect(skipped.flows[0]).toMatchObject({ status: "failed" });
    expect(skipped.flows[0]?.failures[0]).toContain("never called these steps: cancel");

    FLOWS.answers = async () => ({
      variables: {},
      work: ({ appDone }) => appDone,
      steps: {
        cancel: async () => {
          throw new Mismatch("the decision was still pending");
        },
      },
    });
    const { value, taps } = tools({});
    const tap = value.tap;
    value.tap = async (file, variables, evidence, options) => {
      await tap(file, variables, evidence, options);
      if (options?.secrets !== undefined) {
        const { MAESTRO_BRIDGE_URL: url, MAESTRO_BRIDGE_TOKEN: token } = options.secrets;
        value.backend.setOnline(false);
        await send(`${url}/cancel`, token, "{}");
        throw new Error("Maestro exited with 1");
      }
    };
    const result = await runSuite(["answers"], value);
    // It is a finding, so the attempt is not repeated.
    expect(result.flows[0]?.failures).toEqual(["the decision was still pending"]);
    expect(taps).toHaveLength(2);
    // The app is online again for the cleanup, however the attempt ended.
    expect(jest.mocked(value.backend.setOnline).mock.calls).toEqual([[true], [false], [true]]);
  });

  test("a stopped run cleans up and reports the flows it did not run", async () => {
    const stop = new AbortController();
    const { value, taps } = tools({}, { signal: stop.signal });
    const tap = value.tap;
    value.tap = async (...args) => {
      await tap(...args);
      if (args[0] === "signup.yaml") {
        stop.abort();
        throw new Error("stopped");
      }
    };
    const result = await runSuite(["signup", "pair"], value);
    expect(result.flows.map(({ status }) => status)).toEqual(["failed", "not run"]);
    expect(taps.at(-1)).toContain("r1-signup-1-cleanup");
    expect(passed(report(result))).toBe(false);
  });

  test("a failed cleanup fails the run", async () => {
    const { value } = tools({ "steps/delete-account.yaml": [new Error("no Account row")] });
    const result = await runSuite(["signup"], value);
    expect(result.flows[0]?.status).toBe("passed");
    expect(passed(report(result))).toBe(false);
  });

  // Maestro lost the phone in the first try of the cleanup.
  const lost = () => new Lost("maestro hung after: Device became unreachable");

  test("a cleanup that lost the phone runs once more, and the report names it", async () => {
    const { value, taps } = tools({ "steps/delete-account.yaml": [lost()] });
    const result = await runSuite(["signup"], value);
    expect(taps).toEqual([
      "r1-signup-1 signup.yaml",
      "r1-signup-1-cleanup steps/delete-account.yaml yes",
      "r1-signup-1-cleanup-2 steps/delete-account.yaml yes",
    ]);
    expect(result.cleanupFailures).toEqual([]);
    expect(passed(report(result))).toBe(true);
    expect(describeReport(report(result))).toMatch(
      /## Cleanups that passed only after a retry.*e2e-r1-signup-1\+clerk_test@example\.com: .*became unreachable/s,
    );
    const clean = await runSuite(["signup"], tools({}).value);
    expect(describeReport(report(clean))).not.toContain("only after a retry");
  });

  test("a cleanup that the app refuses, or that loses the phone twice, fails the run", async () => {
    const refused = tools({ "steps/delete-account.yaml": [new Error("no Account row")] });
    const first = await runSuite(["signup"], refused.value);
    expect(refused.taps).toHaveLength(2);
    expect(first).toMatchObject({ cleanupRetries: [] });
    expect(passed(report(first))).toBe(false);
    for (const again of [lost(), new Error("no Account row")]) {
      const { value, taps } = tools({ "steps/delete-account.yaml": [lost(), again] });
      const result = await runSuite(["signup"], value);
      expect(taps).toHaveLength(3);
      expect(result.cleanupRetries).toEqual([]);
      expect(result.cleanupFailures).toHaveLength(2);
      expect(passed(report(result))).toBe(false);
    }
  });

  test("a repeated cleanup may find the account gone only if Clerk then proves it", async () => {
    const clerk = (gone: boolean) => ({
      find: async () => "u1",
      gone: async () => gone,
      remove: jest.fn(async () => undefined),
    });
    const lose = () => ({ "steps/delete-account.yaml": [lost()] });
    const good = tools(lose(), { clerk: clerk(true) });
    expect(passed(report(await runSuite(["signup"], good.value)))).toBe(true);
    expect(good.taps.at(-1)).toBe("r1-signup-1-cleanup-2 steps/delete-account.yaml no");
    const still = await runSuite(["signup"], tools(lose(), { clerk: clerk(false) }).value);
    expect(still.cleanupFailures).toEqual([expect.stringContaining("did not delete")]);
    expect(passed(report(still))).toBe(false);
  });

  test("with the Clerk key, the user must have existed and must be gone", async () => {
    const clerk = (user: string | null, gone: boolean) => ({
      find: async () => user,
      gone: async () => gone,
      remove: jest.fn(async () => undefined),
    });
    const good = await runSuite(["signup"], tools({}, { clerk: clerk("u1", true) }).value);
    expect(good).toMatchObject({ cleanupFailures: [], usersLeft: [] });
    const never = await runSuite(["signup"], tools({}, { clerk: clerk(null, true) }).value);
    expect(never.cleanupFailures).toEqual([expect.stringContaining("never had this user")]);
    const stuck = clerk("u1", false);
    const left = await runSuite(["signup"], tools({}, { clerk: stuck }).value);
    expect(left.cleanupFailures).toEqual([expect.stringContaining("did not delete")]);
    expect(stuck.remove).toHaveBeenCalledWith("u1");
    // Clerk finishes the sign-up of a failed attempt after the first look.
    const slow = clerk(null, true);
    const answers = [null, "late", "u2"];
    slow.find = async () => answers.shift() ?? null;
    const retried = await runSuite(
      ["signup"],
      tools({ "signup.yaml": [new Error("too slow")] }, { clerk: slow }).value,
    );
    expect(slow.remove).toHaveBeenCalledWith("late");
    expect(retried).toMatchObject({ cleanupFailures: [], usersLeft: [] });
    const unknown = clerk("u1", true);
    unknown.find = async () => Promise.reject(new Error("Clerk answered 500"));
    const unread = await runSuite(["signup"], tools({}, { clerk: unknown }).value);
    expect(unread.cleanupFailures).toHaveLength(1);
    expect(unread.usersLeft).toEqual([address("r1-signup-1")]);
  });

  test("no flows, or a flow that did not run, is not a pass", () => {
    const empty = report({ flows: [], cleanupRetries: [], cleanupFailures: [], usersLeft: [] });
    expect(passed(empty)).toBe(false);
    const flows = [{ flow: "pair" as const, status: "not run" as const, seconds: 0, failures: [] }];
    expect(passed({ ...empty, flows })).toBe(false);
  });
});

test("the Clerk check waits for a 404 and sends the key only in a header", async () => {
  const statuses = [200, 404];
  const request = jest.fn(async (url: unknown, _init?: RequestInit) =>
    String(url).includes("?")
      ? Response.json([{ id: "u1" }])
      : new Response(null, { status: statuses.shift() ?? 200 }),
  );
  const users = clerkUsers("sk_test_x", request as typeof fetch, 200, 10);
  expect(await users.find("a+clerk_test@example.com")).toBe("u1");
  expect(await users.gone("u1")).toBe(true);
  expect(await users.gone("u1")).toBe(false);
  for (const [url, init] of request.mock.calls) {
    expect(String(url)).not.toContain("sk_test");
    expect(init?.headers).toEqual({ Authorization: "Bearer sk_test_x" });
  }
});
