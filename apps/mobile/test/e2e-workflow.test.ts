/** @jest-environment node */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The iPhone job of the simulator workflow uses the Java 17 that its machine
// already holds. These tests run the script of that step as GitHub does, with
// stand-ins for Java, because no other check reaches it before a hosted run.

const WORKFLOW = resolve(__dirname, "../../../.github/workflows/mobile-simulators.yml");

// The text of one job, and the script of one of its steps. The workflow is read
// by its indentation, because the app has no YAML parser.
function job(name: string): string {
  const after = readFileSync(WORKFLOW, "utf8").split(`\n  ${name}:\n`)[1] ?? "";
  return after.split(/\n {2}\w+:\n/)[0] ?? "";
}

function script(jobText: string, step: string): string {
  const body = jobText.split(`- name: ${step}\n`)[1]?.split("\n      - ")[0] ?? "";
  const lines = (body.split("run: |\n")[1] ?? "").split("\n");
  return lines.map((line) => line.replace(/^ {10}/, "")).join("\n");
}

const settings = (version: string) => `Property settings:
    java.home = /somewhere
    java.specification.version = ${version}
    java.vm.specification.version = 17
    user.secret = do-not-log

openjdk version "17.0.21" 2026-10-20`;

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
    const file = join(folder, "step.sh");
    writeFileSync(file, script(job("ios"), "Set up Java"));
    const done = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        // Another Java that the step must never fall back to.
        JAVA_HOME: "/other/java",
        JAVA_HOME_21_arm64: "/other/java",
        ImageOS: "macos-test",
        ImageVersion: "20261216.0451.1",
        GITHUB_ENV: files.env,
        GITHUB_PATH: files.path,
        ...(home === undefined ? {} : { JAVA_HOME_17_arm64: home }),
      } as unknown as NodeJS.ProcessEnv,
    });
    return {
      status: done.status,
      output: done.stdout + done.stderr,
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

it("runs every flow on both platforms", () => {
  expect(job("android")).toMatch(/^ {8}run: apps\/mobile\/e2e\/run android$/m);
  expect(job("ios")).toMatch(/^ {8}run: apps\/mobile\/e2e\/run ios$/m);
});
