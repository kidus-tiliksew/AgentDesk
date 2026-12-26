/** @jest-environment node */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { clerkSecretKey } from "../e2e/lib/options";

// These tests run scripts of the simulator workflow as GitHub does, because no
// other check reaches them before a hosted run.

const workflow = readFileSync(
  resolve(__dirname, "../../../.github/workflows/mobile-simulators.yml"),
  "utf8",
);

// The text of one job, one of its steps, and the script of a step. The workflow is
// read by its indentation, because the app has no YAML parser.
function job(name: string): string {
  const after = workflow.split(`\n  ${name}:\n`)[1] ?? "";
  return after.split(/\n {2}\w+:\n/)[0] ?? "";
}

function stepText(jobText: string, step: string): string {
  return jobText.split(`- name: ${step}\n`)[1]?.split("\n      - ")[0] ?? "";
}

// A step can name its script, and a later step can then use it by that name.
function script(jobText: string, step: string): string {
  const body = stepText(jobText, step);
  const name = body.match(/^ {8}run: \*(\w+)$/m)?.[1];
  const source = name ? workflow.split(`run: &${name} |\n`) : body.split(/run: (?:&\w+ )?\|\n/);
  const lines = (source[1] ?? "").split("\n");
  const end = lines.findIndex((line) => line !== "" && !line.startsWith(" ".repeat(10)));
  return lines
    .slice(0, end === -1 ? undefined : end)
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
}

function runScript(text: string, folder: string, env: Record<string, string>) {
  const file = join(folder, "step.sh");
  writeFileSync(file, text);
  const done = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { status: done.status, output: done.stdout + done.stderr };
}

const settings = (version: string) => `Property settings:
    java.home = /somewhere
    java.specification.version = ${version}
    java.vm.specification.version = 17
    user.secret = do-not-log

openjdk version "17.0.21" 2026-10-20`;

// The iPhone job uses the Java 17 that its machine already holds. Stand-ins take
// the place of Java here.
describe("Set up Java in the iPhone job", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "agentdesk java "));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  // A Java home whose `java` prints the text to standard error, as Java does.
  function javaHome(output: string, { status = 0, mode = 0o755 } = {}): string {
    const home = join(folder, "Java 17", "Contents", "Home");
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "output"), output);
    const java = join(home, "bin", "java");
    writeFileSync(
      java,
      `#!/bin/sh
[ "$*" = "-XshowSettings:properties -version" ] || exit 9
cat "$(dirname "$0")/../output" >&2
exit ${status}
`,
    );
    chmodSync(java, mode);
    return home;
  }

  function run(home?: string) {
    const files = { env: join(folder, "env"), path: join(folder, "path") };
    writeFileSync(files.env, "");
    writeFileSync(files.path, "");
    const done = runScript(script(job("ios"), "Set up Java"), folder, {
      // Another Java that the step must never fall back to.
      JAVA_HOME: "/other/java",
      JAVA_HOME_21_arm64: "/other/java",
      ImageOS: "macos-test",
      ImageVersion: "20261216.0451.1",
      GITHUB_ENV: files.env,
      GITHUB_PATH: files.path,
      ...(home === undefined ? {} : { JAVA_HOME_17_arm64: home }),
    });
    return {
      ...done,
      env: readFileSync(files.env, "utf8"),
      path: readFileSync(files.path, "utf8"),
    };
  }

  it("selects Java 17 from a path with spaces, and logs only its path and version", () => {
    const home = javaHome(settings("17"));
    expect(run(home)).toEqual({
      status: 0,
      output: `Java 17: ${home}/bin/java\n`,
      env: `JAVA_HOME=${home}\n`,
      path: `${home}/bin\n`,
    });
  });

  const refused: [string, () => string | undefined, string][] = [
    ["an unset variable", () => undefined, "not set, or it is empty"],
    ["an empty variable", () => "", "not set, or it is empty"],
    ["a missing folder", () => join(folder, "gone"), "is not a directory"],
    ["a relative folder", () => ".", "is not a directory with a full path"],
    ["a folder without Java", () => folder, "is missing or cannot be executed"],
    [
      "a Java that cannot be executed",
      () => javaHome(settings("17"), { mode: 0o644 }),
      "is missing or cannot be executed",
    ],
    [
      "a Java that fails, whatever it prints",
      () => javaHome(settings("17"), { status: 3 }),
      "failed with exit status 3",
    ],
    ["a Java that prints no version", () => javaHome("hello"), "reports Java '', not 17"],
    ["Java 21", () => javaHome(settings("21")), "reports Java '21', not 17"],
    ["a version that only starts with 17", () => javaHome(settings("17.1")), "'17.1', not 17"],
    ["Java 1.17", () => javaHome(settings("1.17")), "'1.17', not 17"],
  ];
  it.each(refused)("stops the job for %s", (_name, home, reason) => {
    const result = run(home());
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "::error::JAVA_HOME_17_arm64 on runner image macos-test 20261216.0451.1: ",
    );
    expect(result.output).toContain(reason);
    expect(result.output).not.toContain("do-not-log");
    // Nothing is selected, so no later step can use the image's default Java.
    expect(result.env + result.path).toBe("");
  });

  it("downloads nothing, and runs before Maestro is installed", () => {
    const text = job("ios");
    expect(text).not.toContain("setup-java");
    expect(script(text, "Set up Java")).not.toMatch(/curl|wget|https?:/);
    expect(text.indexOf("- name: Set up Java")).toBeLessThan(
      text.indexOf("- name: Install Maestro"),
    );
  });
});

describe.each(["android", "ios"])("Check the Clerk key in the %s job", (platform) => {
  const STEP = "Check the Clerk key";
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "agentdesk-key-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function run(event: string, key: string | undefined, locale: string) {
    return runScript(script(job(platform), STEP), folder, {
      GITHUB_EVENT_NAME: event,
      LC_ALL: locale,
      ...(key === undefined ? {} : { CLERK_E2E_SECRET_KEY: key }),
    });
  }

  // Every character that JavaScript trims, which is more than Bash calls a space.
  const blanks = Array.from({ length: 0xffff }, (_, code) => String.fromCharCode(code + 1))
    .filter((character) => character.trim() === "")
    .join("");
  const missing: [string, string | undefined][] = [
    ["unset", undefined],
    ["empty", ""],
    ["blank", " \t\n"],
    ["a nonbreaking space", "\u00a0"],
    ["a byte order mark", "\ufeff"],
    ["every blank character", blanks],
  ];
  describe.each(["C", "C.UTF-8"])("in the locale %s", (locale) => {
    it.each(missing)("stops a weekly run whose key is %s, and names the secret", (_name, key) => {
      // The suite finds no key here either, so it could not delete its users.
      expect(clerkSecretKey(key)).toBeNull();
      const result = run("schedule", key, locale);
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/^::error::.*\bCLERK_E2E_SECRET_KEY\b.*\n$/);
    });

    it.each(missing)("lets a run on demand continue when the key is %s", (_name, key) => {
      expect(run("workflow_dispatch", key, locale)).toEqual({ status: 0, output: "" });
    });

    it.each(["schedule", "workflow_dispatch"])(
      "accepts a key for %s, and prints nothing",
      (event) => {
        for (const key of ["sk_test_example", "\u00a0sk_test_example\n"]) {
          expect(clerkSecretKey(key)).toBe("sk_test_example");
          expect(run(event, key, locale)).toEqual({ status: 0, output: "" });
        }
      },
    );
  });

  it("is the first step, and only it and the suite get the key", () => {
    const text = job(platform);
    expect(text.split("    steps:\n")[1]?.match(/- name: (.*)/)?.[1]).toBe(STEP);
    const key = /^ {10}CLERK_E2E_SECRET_KEY: \$\{\{ secrets\.CLERK_E2E_SECRET_KEY \}\}$/m;
    expect(stepText(text, STEP)).toMatch(key);
    expect(stepText(text, "Run the suite")).toMatch(key);
    expect(workflow.split("secrets.")).toHaveLength(5);
  });
});

it("starts once a week and on demand, and for nothing else", () => {
  const triggers = workflow.split("\non:\n")[1]?.split(/\n(?=\S)/)[0] ?? "";
  const lines = triggers.split("\n").filter((line) => line.trim() && !/^\s*#/.test(line));
  expect(lines).toEqual(["  workflow_dispatch:", "  schedule:", '    - cron: "17 4 * * 1"']);
});

it("tests the commit that a run was started for", () => {
  // A fixed ref would replace the branch or tag that a person chose.
  expect(workflow.match(/uses: actions\/checkout@/g)).toHaveLength(2);
  expect(workflow).not.toMatch(/^\s*ref:/m);
});

it("runs every flow on both platforms", () => {
  expect(job("android")).toMatch(/^ {8}run: apps\/mobile\/e2e\/run android$/m);
  expect(job("ios")).toMatch(/^ {8}run: apps\/mobile\/e2e\/run ios$/m);
});
