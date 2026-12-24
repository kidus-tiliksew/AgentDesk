import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { TIMEOUTS } from "./config.ts";
import { baseEnv, type Env, type RunOptions, run } from "./exec.ts";

// The run's private copy of the source under test (component-mobile-app
// §Simulator suite rule 2). Convex, wrangler, and Expo write their state and
// settings beside the source they run from, so a run in the checkout itself
// would replace a developer's .env.local or .dev.vars.

export type Workspace = {
  // The copy's repository root.
  root: string;
  // The copied files, relative to the root.
  files: string[];
  // Scratch space outside the copy.
  temp: string;
  // An empty home for the backend's command-line tools, so they find no login.
  home: string;
  remove: () => void;
};

// Files that can hold a developer's settings or credentials. Git ignores most
// of them; an untracked one that it does not ignore is still never copied.
export function isPrivate(path: string): boolean {
  const name = basename(path);
  return (
    (name.startsWith(".env") && name !== ".env.example") ||
    name.startsWith(".dev.vars") ||
    /^google-services.*\.json$|^GoogleService-Info.*\.plist$|\.(?:p8|p12|jks|keystore|pem|mobileprovision)$/.test(
      name,
    )
  );
}

type Common = Pick<RunOptions, "log" | "redactor" | "signal">;

// The tracked files and the untracked ones that Git does not ignore, as they
// are on disk now.
export async function sourceFiles(repository: string, common: Common): Promise<string[]> {
  const listed = await run(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { ...common, cwd: repository, env: baseEnv(), timeoutMs: TIMEOUTS.convexCommand },
  );
  return [...new Set(listed.split("\0"))]
    .filter((path) => path !== "" && !isPrivate(path) && existsSync(join(repository, path)))
    .sort();
}

export function createWorkspace(repository: string, files: string[]): Workspace {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "agentdesk-e2e-")));
  const remove = () => rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  const root = join(temp, "source");
  const home = join(temp, "home");
  try {
    for (const path of files) {
      const from = join(repository, path);
      const to = join(root, path);
      mkdirSync(dirname(to), { recursive: true });
      if (lstatSync(from).isSymbolicLink()) {
        symlinkSync(readlinkSync(from), to);
      } else {
        copyFileSync(from, to);
      }
    }
    mkdirSync(join(home, ".cache"), { recursive: true });
    // The downloaded backend binary holds no state, so runs share it.
    const binaries = join(homedir(), ".cache", "convex");
    mkdirSync(binaries, { recursive: true });
    symlinkSync(binaries, join(home, ".cache", "convex"));
  } catch (error) {
    // For example, a file that went away since it was listed.
    remove();
    throw error;
  }
  return { root, files, temp, home, remove };
}

// Installs from the store that the checkout uses. Left to itself, pnpm would
// make another store when the temporary directory is on another file system.
export async function installPackages(
  repository: string,
  workspace: Workspace,
  common: Common,
): Promise<void> {
  const options = { ...common, env: baseEnv(), timeoutMs: TIMEOUTS.install };
  const store = await run("pnpm", ["store", "path"], { ...options, cwd: repository });
  await run(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline", "--store-dir", dirname(store.trim())],
    { ...options, cwd: workspace.root },
  );
}

// The environment for Convex and wrangler: the private home, no login, and no
// usage reports. The local backend stops a function after one second, which a
// machine that is busy with a simulator exceeds at random, so it gets longer.
export function backendEnv(workspace: Workspace): Env {
  return {
    ...baseEnv(),
    HOME: workspace.home,
    XDG_CONFIG_HOME: join(workspace.home, ".config"),
    CONVEX_AGENT_MODE: "anonymous",
    DATABASE_UDF_USER_TIMEOUT_SECONDS: "30",
    WRANGLER_SEND_METRICS: "false",
  };
}

// The parts of this suite that decide how an app is built: the build steps, the
// environment they get, and the copy and install they start from.
const BUILD_RECIPE = ["build.ts", "exec.ts", "workspace.ts"].map(
  (name) => `apps/mobile/e2e/lib/${name}`,
);

// What an app build depends on in the source: the app without its tests,
// documentation, and store files, the build recipe, the workspace packages, the
// Convex function references, and the lockfile.
export function affectsBuild(path: string): boolean {
  if (BUILD_RECIPE.includes(path)) {
    return true;
  }
  if (path.startsWith("apps/mobile/")) {
    return !/^apps\/mobile\/(?:e2e|test|store)\/|\.md$/.test(path);
  }
  return /^(?:convex|packages)\/|^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.base\.json|\.npmrc)$/.test(
    path,
  );
}

export function hashSource(root: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const path of files.filter(affectsBuild)) {
    const file = join(root, path);
    hash.update(`${path}\0`);
    hash.update(lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}
