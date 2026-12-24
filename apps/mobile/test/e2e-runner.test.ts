/** @jest-environment node */
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inputTypeSchema } from "../../../packages/contract/src/answers";
import { Agent, type Decision, STARTS_PER_MINUTE } from "../e2e/agent";
import { compareAnswers, FLOWS, Mismatch, QUESTIONS } from "../e2e/flows";
import { androidPhone, androidTools } from "../e2e/lib/android";
import { checkLocalDeployment } from "../e2e/lib/backend";
import { buildEnv, buildKey, checkBundle } from "../e2e/lib/build";
import { clerkUsers } from "../e2e/lib/clerk";
import { CLERK_PUBLISHABLE_KEY } from "../e2e/lib/config";
import { baseEnv, run, start } from "../e2e/lib/exec";
import { findRuntime, iosPhone } from "../e2e/lib/ios";
import { clerkIssuer, clerkSecretKey, parseArguments, readOptions } from "../e2e/lib/options";
import { type Machine, preflight } from "../e2e/lib/preflight";
import { Redactor } from "../e2e/lib/redact";
import { describe as describeReport, passed, type Report } from "../e2e/lib/report";
import { address, runSuite, type SuiteTools } from "../e2e/lib/suite";
import { affectsBuild, createWorkspace, isPrivate, sourceFiles } from "../e2e/lib/workspace";

// The simulator suite's own rules (component-mobile-app §Simulator suite),
// without a phone, a backend, or a network.

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "e2e-test-"));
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
      flows: ["signup", "pair", "answers"],
    });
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
  const android = { platform: "android", iosRuntime: "27.2" } as const;
  const ios = { platform: "ios", iosRuntime: "27.2" } as const;

  test("pass on a complete machine", async () => {
    expect((await preflight(android, machine())).problems).toEqual([]);
    expect((await preflight(ios, machine({ os: "darwin" }))).problems).toEqual([]);
  });

  test("name everything that is missing at once", async () => {
    const { problems } = await preflight(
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
    expect((await preflight(android, machine({ env: {} }))).problems).toEqual([
      expect.stringContaining("ANDROID_HOME"),
    ]);
  });

  test("refuse old tools, another system, and a missing iOS version", async () => {
    const old = machine({
      output: async (command) => (command === "java" ? "openjdk 11.0.2" : "1.39.0"),
    });
    expect((await preflight(android, old)).problems).toEqual([
      expect.stringContaining("JDK 17"),
      expect.stringContaining("Maestro 2"),
    ]);
    expect((await preflight(ios, machine())).problems).toEqual(["The iOS simulator needs a Mac."]);
    expect(
      (await preflight({ ...ios, iosRuntime: "27.4" }, machine({ os: "darwin" }))).problems,
    ).toEqual([expect.stringContaining("iOS 27.4")]);
  });

  test("an iOS version matches only an available runtime of that version", () => {
    expect(findRuntime(runtimes("27.2.1", true), "27.2")).toBe("x.SimRuntime.iOS-27-2");
    // Only the runtime for another model is installed.
    expect(findRuntime(runtimes("27.2", true, "iPhone Duo"), "27.2")).toBeNull();
    expect(findRuntime(runtimes("27.2", false), "27.2")).toBeNull();
    expect(findRuntime(runtimes("27.20", true), "27.2")).toBeNull();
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
    const key = buildKey("android", options, "source", "tools");
    expect(buildKey("android", options, "source", "tools")).toBe(key);
    expect(
      new Set([
        key,
        buildKey("ios", options, "source", "tools"),
        buildKey("android", options, "other", "tools"),
        buildKey("android", options, "source", "other"),
        buildKey("android", { clerkPublishableKey: "pk_test_x" }, "source", "tools"),
      ]).size,
    ).toBe(5);
    expect(affectsBuild("apps/mobile/src/button.tsx")).toBe(true);
    expect(affectsBuild("convex/decisions/refs.ts")).toBe(true);
    expect(affectsBuild("pnpm-lock.yaml")).toBe(true);
    expect(affectsBuild("apps/mobile/e2e/flows/pair.yaml")).toBe(false);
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

  test("still removes the iPhone simulator", async () => {
    const list = join(scratch, "list");
    writeFileSync(list, runtimes("27.2", true));
    const bin = join(scratch, "bin");
    tool(bin, "xcrun", `case "$2" in list) cat ${list};; create) echo THE-UDID;; esac`);
    process.env.PATH = `${bin}:${PATH}`;
    const stop = new AbortController();
    const phone = iosPhone({
      logs: scratch,
      version: "27.2",
      runId: "r1",
      redactor: new Redactor(),
      signal: stop.signal,
    });
    await phone.boot();
    stop.abort();
    await expect(phone.install("app")).rejects.toThrow("stopped");
    await phone.remove();
    expect(calls()).toMatch(/simctl shutdown THE-UDID\nsimctl delete THE-UDID\n$/);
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
      await agent.startSignIn("box", ["claude-code"]);
    }
    expect(at[STARTS_PER_MINUTE - 1]).toBe(1_000_000);
    expect(at[STARTS_PER_MINUTE]).toBeGreaterThanOrEqual(1_060_000);
  });

  test("asks one decision of each input type", () => {
    expect(QUESTIONS.map(({ ask }) => ask.input_type).sort()).toEqual(
      [...inputTypeSchema.options].sort(),
    );
  });

  test("reports each answer that is missing, pending, stale, or wrong", () => {
    const expected = QUESTIONS.map(({ ask, expected: answer }, i) => ({
      id: `d${i}`,
      title: ask.title,
      answer,
    }));
    const read: Decision[] = expected.map(({ id, title, answer }) => ({
      id,
      title,
      state: "answered",
      answer,
      answered_via: "app",
    }));
    expect(compareAnswers(expected, read)).toEqual([]);
    const changed = (index: number, change: Partial<Decision>) =>
      read.map((decision, i) => (i === index ? { ...decision, ...change } : decision));
    expect(compareAnswers(expected, read.slice(1))).toHaveLength(1);
    expect(compareAnswers(expected, changed(0, { state: "pending", answer: null }))).toHaveLength(
      1,
    );
    expect(compareAnswers(expected, changed(0, { answered_via: "default" }))).toHaveLength(1);
    expect(compareAnswers(expected, changed(3, { title: "Another" }))).toHaveLength(1);
    const wrong = { kind: "options" as const, option_ids: ["ios"] };
    expect(compareAnswers(expected, changed(2, { answer: wrong }))).toEqual([
      expect.stringContaining('read {"kind":"options","option_ids":["ios"]}'),
    ]);
  });
});

describe("the suite", () => {
  const signupOnly = { signup: FLOWS.signup, pair: FLOWS.signup, answers: FLOWS.signup };
  const original = { ...FLOWS };
  beforeEach(() => Object.assign(FLOWS, signupOnly));
  afterEach(() => Object.assign(FLOWS, original));

  // `outcomes` holds one entry for each attempt in order: null passes.
  function tools(outcomes: Record<string, (Error | null)[]>, overrides: Partial<SuiteTools> = {}) {
    const taps: string[] = [];
    const value: SuiteTools = {
      runId: "r1",
      agent: new Agent(() => undefined),
      reset: jest.fn(async () => undefined),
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
    expect(value.reset).toHaveBeenCalledTimes(3);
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
    const unknown = clerk("u1", true);
    unknown.find = async () => Promise.reject(new Error("Clerk answered 500"));
    const unread = await runSuite(["signup"], tools({}, { clerk: unknown }).value);
    expect(unread.cleanupFailures).toHaveLength(1);
    expect(unread.usersLeft).toEqual([address("r1-signup-1")]);
  });

  test("no flows, or a flow that did not run, is not a pass", () => {
    const empty = report({ flows: [], cleanupFailures: [], usersLeft: [] });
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
