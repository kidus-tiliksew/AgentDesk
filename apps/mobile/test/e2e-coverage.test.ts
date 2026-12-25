/** @jest-environment node */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COVERAGE, type Coverage } from "../e2e/coverage";
import { FLOWS } from "../e2e/flows";
import { FLOW_NAMES } from "../e2e/lib/options";

// The guard on e2e/coverage.ts (component-mobile-app §Simulator suite rule 1).
// A new route file, or a check that a flow no longer makes, fails here.

const APP = join(__dirname, "../app");
const FLOW_FILES = join(__dirname, "../e2e/flows");
// The runner's cleanup runs this file after every flow.
const CLEANUP = "steps/delete-account.yaml";

function routeFiles(): string[] {
  return readdirSync(APP, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[jt]sx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name).slice(APP.length + 1))
    .sort();
}

type Commands = { labels: Set<string>; steps: Set<string> };

// The labels of a flow file and of the step files it runs, and the agent's steps
// that they call. Null when a file is missing.
function readCommands(
  file: string,
  read: (file: string) => string | null,
  from: Commands = { labels: new Set(), steps: new Set() },
): Commands | null {
  const text = read(file);
  if (text === null) {
    return null;
  }
  const commands = text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const all = (pattern: RegExp) => [...commands.matchAll(pattern)].map((match) => match[1] ?? "");
  for (const label of all(/\blabel: "([^"]+)"/g)) {
    from.labels.add(label);
  }
  for (const step of all(/\bSTEP: "([^"]+)"/g)) {
    from.steps.add(step);
  }
  const directory = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  for (const next of all(/\b(?:runFlow|file): ([\w/-]+\.yaml)/g)) {
    if (readCommands(directory + next, read, from) === null) {
      return null;
    }
  }
  return from;
}

const readFlow = (file: string) => {
  const path = join(FLOW_FILES, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};

// One line for each problem with a table.
function problems(rows: Coverage[], routes: string[], read = readFlow): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    if (!rows.some((row) => row.route === route)) {
      found.push(`${route} has no row in e2e/coverage.ts`);
    }
  }
  for (const row of rows) {
    const name = `${row.route}: ${row.action}`;
    if (!routes.includes(row.route)) {
      found.push(`${name}: no such route file`);
    }
    if (row.action.trim() === "") {
      found.push(`${name}: the action is empty`);
    }
    if (seen.has(name)) {
      found.push(`${name}: the row repeats`);
    }
    seen.add(name);
    const { flow, check, limitation } = row as Partial<Record<string, string>>;
    if ((flow === undefined) === (limitation === undefined)) {
      found.push(`${name}: it needs either a flow or a limitation`);
    } else if (flow === undefined) {
      if ((limitation ?? "").trim().length < 20) {
        found.push(`${name}: the limitation explains nothing`);
      }
    } else if (!(FLOW_NAMES as readonly string[]).includes(flow)) {
      found.push(`${name}: unknown flow "${flow}"`);
    } else {
      const commands = readCommands(`${flow}.yaml`, read);
      const cleanup = readCommands(CLEANUP, read);
      if (commands === null || cleanup === null) {
        found.push(`${name}: flows/${flow}.yaml or a file it runs is missing`);
      } else if (!check || !(commands.labels.has(check) || cleanup.labels.has(check))) {
        found.push(`${name}: flows/${flow}.yaml has no check "${check ?? ""}"`);
      }
    }
  }
  return found;
}

test("every route and action has a check or a limitation", () => {
  const routes = routeFiles();
  expect(routes).toHaveLength(20);
  expect(problems(COVERAGE, routes)).toEqual([]);
});

test("every check is in the table", () => {
  const listed = new Set(COVERAGE.flatMap((row) => ("check" in row ? [row.check] : [])));
  const labels = FLOW_NAMES.flatMap((flow) => [
    ...(readCommands(`${flow}.yaml`, readFlow)?.labels ?? []),
  ]);
  expect([...new Set(labels)].filter((label) => !listed.has(label))).toEqual([]);
});

test("a new screen, and a row that says nothing, are found", () => {
  const routes = ["a.tsx", "b.tsx"];
  const files: Record<string, string> = {
    "pair.yaml":
      '- runFlow: steps/x.yaml\n# - tapOn: { text: "A", label: "a: commented out" }\n- tapOn: { text: "A", label: "a: one" }',
    "steps/x.yaml": '- tapOn: { text: "B", label: "a: two" }',
    [CLEANUP]: '- tapOn: { text: "C", label: "a: cleanup" }',
  };
  const read = (file: string) => files[file] ?? null;
  const good: Coverage[] = [
    { route: "a.tsx", action: "One", flow: "pair", check: "a: one" },
    { route: "a.tsx", action: "Two", flow: "pair", check: "a: two" },
    { route: "a.tsx", action: "Three", flow: "pair", check: "a: cleanup" },
    { route: "b.tsx", action: "One", limitation: "A simulator has no such sensor." },
  ];
  expect(problems(good, routes, read)).toEqual([]);
  expect(problems(good, [...routes, "(new)/screen.tsx"], read)).toEqual([
    "(new)/screen.tsx has no row in e2e/coverage.ts",
  ]);
  const bad = (row: object) => problems([...good, row as Coverage], routes, read).join();
  expect(bad({ route: "gone.tsx", action: "One", flow: "pair", check: "a: one" })).toContain(
    "no such route file",
  );
  expect(bad({ route: "b.tsx", action: " ", flow: "pair", check: "a: one" })).toContain("is empty");
  expect(bad(good[0] ?? {})).toContain("repeats");
  expect(bad({ route: "b.tsx", action: "Two" })).toContain("either a flow or a limitation");
  const both = { flow: "pair", check: "a: one", limitation: "A simulator has no such sensor." };
  expect(bad({ route: "b.tsx", action: "Two", ...both })).toContain(
    "either a flow or a limitation",
  );
  expect(bad({ route: "b.tsx", action: "Two", limitation: "no" })).toContain("explains nothing");
  expect(bad({ route: "b.tsx", action: "Two", flow: "nope", check: "x" })).toContain(
    'unknown flow "nope"',
  );
  expect(bad({ route: "b.tsx", action: "Two", flow: "rules", check: "x" })).toContain("is missing");
  for (const check of ["a: commented out", "a: other", ""]) {
    expect(bad({ route: "b.tsx", action: "Two", flow: "pair", check })).toContain("has no check");
  }
});

// A step that one half names and the other does not would stop the flow only at
// run time.
test("the two halves of each flow name the same steps", async () => {
  const signIn = { code: "ABCD2345", deviceSecret: "s", intervalMs: 1, expiresAt: 0 };
  const agent = { startSignIn: async () => signIn, collect: async () => [] };
  for (const flow of FLOW_NAMES) {
    const context = { agent, machine: "m", email: "e", signal: new AbortController().signal };
    const { steps = {} } = await FLOWS[flow](
      context as unknown as Parameters<(typeof FLOWS)[typeof flow]>[0],
    );
    const called = readCommands(`${flow}.yaml`, readFlow)?.steps ?? new Set();
    expect({ flow, steps: Object.keys(steps).sort() }).toEqual({ flow, steps: [...called].sort() });
  }
});
