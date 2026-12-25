import type { Agent } from "../agent.ts";
import { FLOWS, Mismatch } from "../flows.ts";
import type { Backend } from "./backend.ts";
import { type Bridge, openBridge } from "./bridge.ts";
import type { ClerkUsers } from "./clerk.ts";
import { MAX_ATTEMPTS } from "./config.ts";
import type { Device } from "./device.ts";
import { Lost } from "./exec.ts";
import type { FlowName } from "./options.ts";
import type { FlowResult } from "./report.ts";

// Runs the selected flows one after another. Each attempt gets a new install of
// the app, a new address, and its own data, so no flow needs another one
// (component-mobile-app §Simulator suite rule 5).

export type SuiteTools = {
  runId: string;
  agent: Agent;
  backend: Backend;
  // `reset` leaves the app without data or a saved sign-in.
  phone: Pick<Device, "reset" | "clipboard" | "clearClipboard" | "paste">;
  // Runs one file of flows/ against the phone. `evidence` names the directory
  // for its screenshots and log.
  tap: (
    file: string,
    variables: Record<string, string>,
    evidence: string,
    options?: {
      signal?: AbortSignal;
      secrets?: Record<`MAESTRO_${string}`, string>;
      secretShown?: () => boolean;
    },
  ) => Promise<void>;
  // Keeps a secret out of everything the run writes from now on.
  hide: (secret: string) => void;
  // Keeps the phone's own log for a failed attempt.
  saveLog: (evidence: string) => Promise<void>;
  // Null without the development instance's secret key.
  clerk: ClerkUsers | null;
  signal: AbortSignal;
  say: (line: string) => void;
};

export type SuiteResult = {
  flows: FlowResult[];
  cleanupRetries: string[];
  cleanupFailures: string[];
  usersLeft: string[];
};

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function notRun(flows: FlowName[], why: string): FlowResult[] {
  return flows.map((flow) => ({ flow, status: "not run", seconds: 0, failures: [why] }));
}

export async function runSuite(names: FlowName[], tools: SuiteTools): Promise<SuiteResult> {
  const result: SuiteResult = {
    flows: [],
    cleanupRetries: [],
    cleanupFailures: [],
    usersLeft: [],
  };
  for (const flow of names) {
    if (tools.signal.aborted) {
      result.flows.push(...notRun([flow], "The run was stopped."));
      continue;
    }
    const started = Date.now();
    const failures: string[] = [];
    let ok = false;
    for (let number = 1; number <= MAX_ATTEMPTS && !ok; number += 1) {
      tools.say(`${flow}: attempt ${number}`);
      const id = `${tools.runId}-${flow}-${number}`;
      const error = await attempt(flow, id, tools);
      ok = error === null;
      if (error !== null) {
        failures.push(message(error));
        tools.say(`${flow}: attempt ${number} failed: ${message(error)}`);
        await tools.saveLog(id).catch(() => undefined);
      }
      await cleanUp(id, ok, tools, result);
      if (error instanceof Mismatch || tools.signal.aborted) {
        break;
      }
    }
    const status = !ok ? "failed" : failures.length > 0 ? "passed after a retry" : "passed";
    result.flows.push({
      flow,
      status,
      seconds: Math.round((Date.now() - started) / 1000),
      failures,
    });
    tools.say(`${flow}: ${status}`);
  }
  return result;
}

// Clerk's test mode takes any address with `+clerk_test`, sends no email, and
// accepts one fixed code. example.com can belong to nobody.
export function address(id: string): string {
  return `e2e-${id}+clerk_test@example.com`;
}

// Maestro reads what it looks for as a regular expression.
function pattern(text: string): string {
  return text.replace(/[+.]/g, "\\$&");
}

// Runs both halves of a flow at once. The first failure stops the other half.
// Returns the failure, or null.
async function attempt(flow: FlowName, id: string, tools: SuiteTools): Promise<unknown> {
  const halves = new AbortController();
  const signal = AbortSignal.any([tools.signal, halves.signal]);
  const { agent, backend, phone } = tools;
  const email = address(id);
  let secretShown = false;
  const context = {
    agent,
    backend: {
      ...backend,
      call: (name: string, args?: Record<string, string>) => backend.call(name, args, signal),
    },
    phone,
    email,
    machine: `e2e-${id}`,
    signal,
    showsSecret: (shown: boolean) => {
      secretShown = shown;
    },
    hide: tools.hide,
  };
  let bridge: Bridge | null = null;
  try {
    // An earlier attempt can have ended while the app was offline.
    backend.setOnline(true);
    await phone.reset();
    const { variables, work, steps = {} } = await FLOWS[flow](context);
    const open = await openBridge(steps, { signal });
    bridge = open;
    tools.hide(open.token);
    const app = tools
      .tap(`${flow}.yaml`, { EMAIL: email, EMAIL_PATTERN: pattern(email), ...variables }, id, {
        signal,
        secrets: { MAESTRO_BRIDGE_URL: open.url, MAESTRO_BRIDGE_TOKEN: open.token },
        secretShown: () => secretShown,
      })
      .then(() => {
        const missed = open.missed();
        if (missed.length > 0) {
          throw new Error(`The flow file never called these steps: ${missed.join(", ")}`);
        }
      });
    const both = [app, work({ ...context, appDone: app })];
    try {
      await Promise.all(both);
    } catch (error) {
      halves.abort();
      await Promise.allSettled(both);
      throw error;
    }
    return null;
  } catch (error) {
    // A step's own error says more than the flow file that stopped because of it.
    return bridge?.failure() ?? error;
  } finally {
    // The agent's requests end with the attempt, and then its steps do.
    halves.abort();
    await bridge?.stop();
    backend.setOnline(true);
  }
}

// Deletes the attempt's account in the app, and checks Clerk when the key is
// there. It runs after a stopped run too, so it takes no signal. A flow gets a
// second attempt after any failure of the app's half. A cleanup gets one only
// when Maestro lost the phone, because every other failure is the app's answer.
async function cleanUp(id: string, ok: boolean, tools: SuiteTools, result: SuiteResult) {
  const { clerk } = tools;
  const email = address(id);
  const failed = (what: string) => {
    result.cleanupFailures.push(`${email}: ${what}`);
    tools.say(`cleanup of ${email} failed: ${what}`);
  };
  let user: string | null = null;
  if (clerk !== null) {
    try {
      user = await clerk.find(email);
      if (user === null && ok) {
        failed("Clerk never had this user, although the flow signed it up");
      }
    } catch (error) {
      // Nobody can tell whether the user is still there.
      result.usersLeft.push(email);
      failed(message(error));
    }
  }
  const deleteAccount = (signedUp: boolean, evidence: string) =>
    tools.tap("steps/delete-account.yaml", { SIGNED_UP: signedUp ? "yes" : "no" }, evidence);
  try {
    await deleteAccount(ok, `${id}-cleanup`);
  } catch (error) {
    let retried = false;
    if (error instanceof Lost) {
      tools.say(`cleanup of ${email} lost the phone, and runs again`);
      // The phone can be lost after the deletion, and then only sign-in shows. A
      // known Clerk user still has to be gone below, so that proves the deletion.
      retried = await deleteAccount(ok && user === null, `${id}-cleanup-2`).then(
        () => true,
        (again) => {
          failed(message(again));
          return false;
        },
      );
    }
    if (retried) {
      result.cleanupRetries.push(`${email}: ${message(error)}`);
    } else {
      failed(message(error));
    }
  }
  if (clerk === null) {
    result.usersLeft.push(email);
    return;
  }
  if (user === null && !ok) {
    // Clerk can finish a sign-up after the app gave up on it. The app then holds
    // no session, so the backend cannot delete that user.
    try {
      const late = await clerk.find(email);
      if (late !== null) {
        await clerk.remove(late);
      }
    } catch (error) {
      if (!result.usersLeft.includes(email)) {
        result.usersLeft.push(email);
      }
      failed(message(error));
    }
    return;
  }
  if (user !== null && !(await clerk.gone(user))) {
    failed("the backend did not delete the Clerk user in time");
    try {
      await clerk.remove(user);
    } catch (error) {
      result.usersLeft.push(email);
      failed(message(error));
    }
  }
}
