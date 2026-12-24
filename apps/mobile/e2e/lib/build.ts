import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ANDROID_ABI } from "./android.ts";
import { CONVEX_URL, TIMEOUTS } from "./config.ts";
import { baseEnv, type Env, type RunOptions, run } from "./exec.ts";
import type { Options, Platform } from "./options.ts";
import { hashSource, type Workspace } from "./workspace.ts";

// The app under test (component-mobile-app §Simulator suite rule 3): a Release
// build with its JavaScript inside, made from the run's private copy. It needs
// no signing identity: Gradle signs with the template's debug key, and Xcode
// signs for the simulator only.

type Common = Pick<RunOptions, "redactor" | "signal"> & { logs: string };

// The build's whole public configuration. No PostHog key is set, so analytics
// stay off, and Expo reads no .env file.
export function buildEnv(
  options: Pick<Options, "clerkPublishableKey">,
  base: Env = baseEnv(),
): Env {
  return {
    ...base,
    AGENTDESK_E2E_BUILD: "1",
    EXPO_NO_DOTENV: "1",
    EXPO_NO_TELEMETRY: "1",
    EXPO_PUBLIC_CONVEX_URL: CONVEX_URL,
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: options.clerkPublishableKey,
  };
}

// A finished build is reused only for the same platform, source, dependencies,
// build recipe, native tools, and public configuration.
export function buildKey(
  platform: Platform,
  options: Pick<Options, "clerkPublishableKey">,
  source: string,
  tools: string[],
): string {
  const configuration = Object.entries(buildEnv(options, {})).sort();
  return createHash("sha256")
    .update(JSON.stringify([platform, ANDROID_ABI, source, tools, configuration]))
    .digest("hex")
    .slice(0, 32);
}

function cacheRoot(): string {
  return join(homedir(), ".cache", "agentdesk-e2e", "builds");
}

// Refuses an app that would load its JavaScript from a development server or
// talk to another backend. Hermes bytecode keeps string literals readable.
export function checkBundle(bundle: Buffer): void {
  if (!bundle.includes(CONVEX_URL)) {
    throw new Error("The app's embedded JavaScript does not name the private backend.");
  }
}

export async function buildApp(
  workspace: Workspace,
  options: Options,
  // Describes each native tool as it is now.
  describeTools: () => Promise<string[]>,
  common: Common,
): Promise<{ app: string; reused: boolean }> {
  const { platform } = options;
  const source = hashSource(workspace.root, workspace.files);
  const name = platform === "android" ? "AgentDesk.apk" : "AgentDesk.app";
  const locate = (tools: string[]) =>
    join(cacheRoot(), `${platform}-${buildKey(platform, options, source, tools)}`);
  const before = await describeTools();
  const existing = join(locate(before), name);
  if (existsSync(existing)) {
    return { app: existing, reused: true };
  }

  const mobile = join(workspace.root, "apps/mobile");
  const context = {
    env: buildEnv(options),
    redactor: common.redactor,
    signal: common.signal,
    log: join(common.logs, "build.log"),
  };
  await run(
    join(mobile, "node_modules/.bin/expo"),
    ["prebuild", "--platform", platform, "--no-install"],
    { ...context, cwd: mobile, timeoutMs: TIMEOUTS.prebuild },
  );
  const built =
    platform === "android" ? await buildAndroid(mobile, context) : await buildIos(mobile, context);

  // Gradle installs SDK packages that the build needs, and the next run finds
  // them. Any other change means that nobody knows which tools made this app, so
  // it serves this run only.
  const after = await describeTools();
  if (!before.every((tool) => after.includes(tool))) {
    return { app: built, reused: false };
  }
  // A half-copied build never gets the final name. Only the newest build of a
  // platform stays, because each one is large.
  const directory = locate(after);
  mkdirSync(cacheRoot(), { recursive: true });
  const partial = `${directory}.${process.pid}`;
  cpSync(built, join(partial, name), { recursive: true, verbatimSymlinks: true });
  for (const entry of readdirSync(cacheRoot())) {
    if (entry.startsWith(`${platform}-`) && join(cacheRoot(), entry) !== partial) {
      rmSync(join(cacheRoot(), entry), { recursive: true, force: true });
    }
  }
  renameSync(partial, directory);
  return { app: join(directory, name), reused: false };
}

type BuildContext = Omit<RunOptions, "timeoutMs">;

async function buildAndroid(mobile: string, context: BuildContext): Promise<string> {
  const android = join(mobile, "android");
  await run(
    join(android, "gradlew"),
    [
      "app:assembleRelease",
      `-PreactNativeArchitectures=${ANDROID_ABI}`,
      // A store check of the source that takes minutes and changes no output.
      ...["-x", "lintVitalRelease"],
      "--no-daemon",
      "--console=plain",
    ],
    { ...context, cwd: android, timeoutMs: TIMEOUTS.build },
  );
  const apk = join(android, "app/build/outputs/apk/release/app-release.apk");
  // Checks the JavaScript that the finished app holds, not a file beside it.
  const unpacked = join(android, "app/build/e2e");
  await run("unzip", ["-o", "-q", apk, "assets/index.android.bundle", "-d", unpacked], {
    ...context,
    timeoutMs: TIMEOUTS.deviceCommand,
  });
  checkBundle(readFileSync(join(unpacked, "assets/index.android.bundle")));
  return apk;
}

async function buildIos(mobile: string, context: BuildContext): Promise<string> {
  const ios = join(mobile, "ios");
  const derived = join(ios, "build");
  await run("pod", ["install"], { ...context, cwd: ios, timeoutMs: TIMEOUTS.pods });
  await run(
    "xcodebuild",
    [
      "build",
      ...["-workspace", "AgentDesk.xcworkspace", "-scheme", "AgentDesk"],
      ...["-configuration", "Release", "-sdk", "iphonesimulator"],
      ...["-destination", "generic/platform=iOS Simulator"],
      ...["-derivedDataPath", derived, "-quiet"],
      `ARCHS=${process.arch === "arm64" ? "arm64" : "x86_64"}`,
      // No certificate or team. The ad hoc signature carries the simulator's
      // Keychain entitlement, without which Clerk cannot keep a session.
      ...["CODE_SIGN_IDENTITY=-", "CODE_SIGNING_REQUIRED=NO", "DEVELOPMENT_TEAM="],
      "COMPILER_INDEX_STORE_ENABLE=NO",
    ],
    { ...context, cwd: ios, timeoutMs: TIMEOUTS.build },
  );
  const app = join(derived, "Build/Products/Release-iphonesimulator/AgentDesk.app");
  checkBundle(readFileSync(join(app, "main.jsbundle")));
  return app;
}
