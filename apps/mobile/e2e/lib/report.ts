import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FlowName, Platform } from "./options.ts";
import type { Redactor } from "./redact.ts";

// The run's results (component-mobile-app §Simulator suite rules 5 to 8): one
// for every selected flow, and every test user the run leaves behind.

export type FlowStatus = "passed" | "passed after a retry" | "failed" | "not run";
export type FlowResult = {
  flow: FlowName;
  status: FlowStatus;
  seconds: number;
  // Why each failed attempt failed, or why the flow did not run.
  failures: string[];
};

export type Report = {
  run: string;
  platform: Platform;
  startedAt: string;
  seconds: number;
  // How long each part of the setup took.
  setup: { step: string; seconds: number }[];
  flows: FlowResult[];
  // Why the first try of each cleanup failed that passed only after a retry.
  cleanupRetries: string[];
  // Test accounts or processes that the run could not remove.
  cleanupFailures: string[];
  // Test users still in the Clerk development instance.
  usersLeft: string[];
};

export function passed(report: Report): boolean {
  return (
    report.flows.length > 0 &&
    report.flows.every(({ status }) => status === "passed" || status === "passed after a retry") &&
    report.cleanupFailures.length === 0
  );
}

export function describe(report: Report): string {
  const block = (text: string) => ["```", text, "```"];
  return [
    `# Simulator suite: ${report.platform} ${passed(report) ? "passed" : "failed"}`,
    "",
    `Run ${report.run}, started ${report.startedAt}, took ${report.seconds} s.`,
    "",
    "| Flow | Result | Seconds |",
    "| --- | --- | --- |",
    ...report.flows.map(({ flow, status, seconds }) => `| ${flow} | ${status} | ${seconds} |`),
    "",
    ...report.setup.map(({ step, seconds }) => `- ${step}: ${seconds} s`),
    ...report.flows.flatMap(({ flow, failures }) =>
      failures.flatMap((failure) => ["", `## ${flow}`, "", ...block(failure)]),
    ),
    ...(report.cleanupRetries.length === 0
      ? []
      : [
          "",
          "## Cleanups that passed only after a retry",
          "",
          ...report.cleanupRetries.flatMap(block),
        ]),
    ...(report.cleanupFailures.length === 0
      ? []
      : ["", "## Cleanup failures", "", ...report.cleanupFailures.flatMap(block)]),
    ...(report.usersLeft.length === 0
      ? []
      : [
          "",
          "## Test users left in the Clerk development instance",
          "",
          "Without CLERK_E2E_SECRET_KEY, a run deletes each AgentDesk account but not its Clerk user. A failed attempt's address is listed even when the attempt ended before it signed up.",
          "",
          ...report.usersLeft.map((email) => `- ${email}`),
        ]),
    "",
  ].join("\n");
}

export function writeReport(directory: string, report: Report, redactor: Redactor): string {
  const text = redactor.clean(describe(report));
  writeFileSync(join(directory, "report.md"), text);
  writeFileSync(
    join(directory, "results.json"),
    redactor.clean(`${JSON.stringify({ passed: passed(report), ...report }, null, 2)}\n`),
  );
  return text;
}
