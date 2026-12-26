import { PRIVACY_POLICY_URL } from "../src/config.ts";
import {
  type Agent,
  type Answer,
  type Connection,
  type Decision,
  type Outcome,
  Refusal,
  readAnswers,
  type Session,
  type Tool,
} from "./agent.ts";
import type { Backend } from "./lib/backend.ts";
import type { Step, Steps } from "./lib/bridge.ts";
import { TIMEOUTS } from "./lib/config.ts";
import type { Device } from "./lib/device.ts";
import { sleep, waitFor } from "./lib/exec.ts";
import type { FlowName } from "./lib/options.ts";

// The agent's half of each flow. flows/<name>.yaml is the person's half: it
// taps the app while the agent's half talks to the gateway. A flow passes only
// when both halves do (component-mobile-app §Simulator suite rule 4). The
// person's half calls the agent's steps by name with flows/steps/tell.js, at the
// moment that what they change is on the screen.

export type Attempt = {
  agent: Agent;
  // The private deployment: its fixtures, and the app's connection to it.
  backend: Backend;
  phone: Pick<Device, "clipboard" | "clearClipboard" | "paste">;
  // The attempt's own address, which names its account.
  email: string;
  // A name no other attempt uses, for this attempt's machine.
  machine: string;
  // Settles when the person's half has finished without a failure.
  appDone: Promise<void>;
  signal: AbortSignal;
  // Says when the app can be showing a secret, so no picture of it is kept.
  showsSecret: (shown: boolean) => void;
  // Keeps a secret out of every log.
  hide: (secret: string) => void;
};

export type AgentHalf = {
  // Values flows/<name>.yaml reads.
  variables: Record<string, string>;
  // The rest of the agent's work, which runs beside the app.
  work: (attempt: Attempt) => Promise<void>;
  // What the agent does when flows/<name>.yaml asks for it. The flow fails
  // unless the file calls every one.
  steps?: Steps;
};

type Context = Omit<Attempt, "appDone">;
type Status = Pick<Session, "topic" | "state" | "line"> & { display_name?: string; link?: string };
type Flow = (attempt: Context) => Promise<AgentHalf>;

// An answer or a connection that does not match. It is a finding, not a flake,
// so the attempt is not repeated.
export class Mismatch extends Error {}

const HARNESSES = ["claude-code"];
const TOPIC = "e2e/storefront";

// One decision of each input type (packages/contract/src/answers.ts), and what
// the agent must read back for what flows/answers.yaml taps.
export const QUESTIONS: {
  ask: Record<string, unknown> & { title: string };
  expected: Answer;
  note?: string;
}[] = [
  {
    ask: {
      input_type: "approve_reject",
      title: "Run the orders migration?",
      body: "Adds a **nullable** column.",
      // Urgent decisions come first, so its card is at the top.
      priority: "urgent",
    },
    expected: { kind: "approve" },
  },
  {
    ask: {
      input_type: "single_choice",
      title: "Which payment provider?",
      // Each link is a paragraph of its own, because Maestro taps the middle of
      // the text it finds.
      body: `[How we handle data](${PRIVACY_POLICY_URL})\n\n${PRIVACY_POLICY_URL}`,
      options: [
        { id: "stripe", label: "Stripe" },
        { id: "adyen", label: "Adyen" },
        { id: "paypal", label: "PayPal" },
      ],
      recommendation: { kind: "option", option_id: "stripe" },
    },
    expected: { kind: "option", option_id: "adyen" },
    note: "Finance has a contract",
  },
  {
    ask: {
      input_type: "multiple_choice",
      title: "Which platforms to build?",
      options: [
        { id: "ios", label: "iPhone" },
        { id: "android", label: "Android" },
        { id: "web", label: "Web" },
      ],
    },
    expected: { kind: "options", option_ids: ["ios", "web"] },
  },
  {
    ask: {
      input_type: "single_choice_or_text",
      title: "Where to send the export?",
      options: [
        { id: "s3", label: "The S3 bucket" },
        { id: "drive", label: "Google Drive" },
      ],
    },
    expected: { kind: "text", text: "The finance SFTP server" },
  },
  {
    ask: { input_type: "free_text", title: "What to say when empty?" },
    expected: { kind: "text", text: "No orders yet" },
  },
  {
    ask: {
      input_type: "approve_reject",
      title: "Drop the old tables?",
      body: "Removes **two** tables.",
      recommendation: { kind: "reject" },
    },
    expected: { kind: "reject" },
    note: "Keep them until March",
  },
  // The person accepts the recommendation without a choice of their own, so the
  // answer is right only if the app preselected it (req-mobile-app AC-3.3).
  {
    ask: {
      input_type: "single_choice_or_text",
      title: "Which export format?",
      options: [
        { id: "csv", label: "CSV file" },
        { id: "json", label: "JSON lines" },
      ],
      recommendation: { kind: "option", option_id: "json" },
    },
    expected: { kind: "option", option_id: "json" },
  },
  {
    ask: {
      input_type: "free_text",
      title: "Name of the release?",
      recommendation: { kind: "text", text: "Aurora" },
    },
    expected: { kind: "text", text: "Aurora" },
  },
  // Both are preselected, and the person clears one.
  {
    ask: {
      input_type: "multiple_choice",
      title: "Which checks to run?",
      options: [
        { id: "unit", label: "Unit tests" },
        { id: "lint", label: "Lint rules" },
      ],
      recommendation: { kind: "options", option_ids: ["unit", "lint"] },
    },
    expected: { kind: "options", option_ids: ["unit"] },
  },
];

const FIELDS = ["kind", "option_id", "option_ids", "text"] as const;

function sameAnswer(a: Answer | null, b: Answer): boolean {
  const fields = (answer: Answer | null) =>
    JSON.stringify(FIELDS.map((field) => (answer as Record<string, unknown> | null)?.[field]));
  return fields(a) === fields(b);
}

// What is wrong with the decisions the agent read back, one line for each
// decision that is missing, unanswered, or answered differently.
export function compareAnswers(
  expected: { id: string; title: string; answer: Answer; note?: string }[],
  decisions: Decision[],
): string[] {
  return expected.flatMap(({ id, title, answer, note = null }) => {
    const read = decisions.find((decision) => decision.id === id);
    if (read === undefined) {
      return [`"${title}": the gateway returned no such decision`];
    }
    if (read.title !== title) {
      return [`"${title}": the gateway returned "${read.title}" for its id`];
    }
    if (
      read.state !== "answered" ||
      read.answered_via !== "app" ||
      !sameAnswer(read.answer, answer)
    ) {
      return [
        `"${title}": expected ${JSON.stringify(answer)} answered in the app, read ${JSON.stringify(read.answer)}, state ${read.state}, answered via ${read.answered_via}`,
      ];
    }
    if (read.note !== note) {
      return [
        `"${title}": expected the note ${JSON.stringify(note)}, read ${JSON.stringify(read.note)}`,
      ];
    }
    return [];
  });
}

async function pairing({ agent, machine, signal }: Context) {
  const signIn = await agent.startSignIn(machine, { harnesses: HARNESSES }, signal);
  const connect = async (attempt: Attempt) => {
    const [connection] = await attempt.agent.collect(signIn, HARNESSES, attempt.signal);
    if (connection === undefined) {
      throw new Mismatch("The approved sign-in carried no connection");
    }
    return attempt.agent.connect(connection, attempt.signal);
  };
  return { variables: { CODE: signIn.code, MACHINE: machine }, connect };
}

// A connected machine whose agent acts only when the flow file asks. Its first
// session opens as soon as the person has approved the code.
async function pairedAgent(context: Context) {
  const { agent, machine, signal } = context;
  const signIn = await agent.startSignIn(machine, { harnesses: HARNESSES }, signal);
  let connecting: Promise<Connection> | undefined;
  const connection = () => {
    connecting ??= agent.collect(signIn, HARNESSES, signal).then(([first]) => {
      if (first === undefined) {
        throw new Mismatch("The approved sign-in carried no connection");
      }
      return first;
    });
    return connecting;
  };
  return {
    variables: { CODE: signIn.code, MACHINE: machine },
    connection,
    // Each session is one more agent on the same machine.
    session: async (display_name: string, topic: string, line: string) => {
      const tool = await agent.connect(await connection(), signal);
      const { id } = await setStatus(tool, { display_name, topic, state: "working", line });
      return { tool, id };
    },
    work: async ({ appDone }: Attempt) => {
      await Promise.all([connection(), appDone]);
    },
  };
}

// Reports a status and returns the agent's session, which must hold it.
async function setStatus(tool: Tool, status: Status): Promise<Session> {
  const session = (await tool("status", status)) as Session;
  const { topic, state, line, display_name = session.display_name } = status;
  expectFields("The status", session, { topic, state, line, display_name });
  return session;
}

// Asks a decision and returns its id. Approve or reject, unless `more` says else.
async function ask(tool: Tool, topic: string, title: string, more: object = {}): Promise<string> {
  const input = { topic, title, input_type: "approve_reject", ...more };
  return ((await tool("ask", input)) as { decision_id: string }).decision_id;
}

// The decision with this id, among those the gateway returned for it. Another
// decision can hold the same state and answer, so only the id tells them apart.
function withId(id: string, decisions: Decision[]): Decision {
  const decision = decisions.find((one) => one.id === id);
  if (decision === undefined || decisions.length !== 1) {
    const others = decisions.map((one) => `${one.id} ("${one.title}")`).join(", ");
    throw new Mismatch(`The gateway returned ${others || "no decision"} for ${id}`);
  }
  return decision;
}

export async function read(tool: Tool, id: string): Promise<Decision> {
  const { decisions } = (await tool("check", { decision_ids: [id] })) as { decisions: Decision[] };
  return withId(id, decisions);
}

// Compares some fields of what the gateway returned with what they must be.
export function expectFields<T extends object>(
  what: string,
  actual: T,
  expected: Partial<T>,
): void {
  for (const [name, value] of Object.entries(expected)) {
    const found = (actual as Record<string, unknown>)[name];
    const same =
      name === "answer"
        ? sameAnswer(found as Answer | null, value as Answer)
        : JSON.stringify(found) === JSON.stringify(value);
    if (!same) {
      throw new Mismatch(
        `${what}: expected ${name} ${JSON.stringify(value)}, read ${JSON.stringify(found)}`,
      );
    }
  }
}

// Waits for the decision to settle, and then compares it.
export async function expectSettled(
  tool: Tool,
  id: string,
  expected: Partial<Decision>,
  signal: AbortSignal,
): Promise<void> {
  const decision = withId(id, await readAnswers(tool, [id], TIMEOUTS.answer, signal));
  expectFields(`"${decision.title}"`, decision, expected);
}

// A request that the gateway must refuse with this status or error code.
export async function expectRefused(
  what: string,
  request: Promise<unknown>,
  why: number | string,
): Promise<void> {
  let result: unknown;
  try {
    result = await request;
  } catch (error) {
    if (error instanceof Refusal && (error.status === why || error.code === why)) {
      return;
    }
    throw error;
  }
  throw new Mismatch(`${what}: expected a refusal (${why}), got ${JSON.stringify(result)}`);
}

// Something that the flow file looked for on the screen at a moment when only the
// app can be the cause. Its absence is a finding, not a flake, so the attempt is
// not repeated.
const expectSeen =
  (found: string, finding: string): Step =>
  async (value) => {
    if (value !== found) {
      throw new Mismatch(finding);
    }
  };

const deadlineIn = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

// How long an answer from a card waits for Undo (src/inbox-undo.tsx), and a
// little more.
const AFTER_UNDO_MS = 6000;

export const FLOWS: Record<FlowName, Flow> = {
  signup: async () => ({ variables: {}, work: ({ appDone }) => appDone }),

  pair: async (context) => {
    const { variables, connect } = await pairing(context);
    return {
      variables,
      work: async (attempt) => {
        const tool = await connect(attempt);
        const line = `Connected from ${attempt.machine}`;
        await setStatus(tool, { topic: TOPIC, state: "working", line });
        await attempt.appDone;
      },
    };
  },

  answers: async (context) => {
    const { variables, connect } = await pairing(context);
    return {
      variables,
      work: async (attempt) => {
        const tool = await connect(attempt);
        await tool("status", { topic: TOPIC, state: "waiting", line: "Waiting for answers" });
        const asked: { id: string; title: string; answer: Answer; note?: string }[] = [];
        for (const { ask, expected, note } of QUESTIONS) {
          const { decision_id: id } = (await tool("ask", { topic: TOPIC, ...ask })) as {
            decision_id: string;
          };
          asked.push({ id, title: ask.title, answer: expected, note });
        }
        await attempt.appDone;
        const decisions = await readAnswers(
          tool,
          asked.map(({ id }) => id),
          TIMEOUTS.answer,
          attempt.signal,
        );
        const problems = compareAnswers(asked, decisions);
        if (problems.length > 0) {
          throw new Mismatch(["The gateway returned other answers:", ...problems].join("\n"));
        }
      },
    };
  },

  // The person connects a machine before they sign out. Its name belongs to this
  // attempt alone, so the phone can list it only in the same account. A look at
  // the stored account by its address would say nothing about the phone's session.
  signin: async (context) => {
    const { variables, work } = await pairedAgent(context);
    const { backend } = context;
    return {
      variables,
      work,
      steps: {
        offline: async () => backend.setOnline(false),
        online: async () => backend.setOnline(true),
        "offline-again": async () => backend.setOnline(false),
        "online-again": async () => backend.setOnline(true),
      },
    };
  },

  inbox: async (context) => {
    const { variables, connection, session, work } = await pairedAgent(context);
    const { agent, signal } = context;
    const ids: Record<string, string> = {};
    let web: { tool: Tool; id: string };
    let site: { tool: Tool; id: string };
    let ops: { tool: Tool; id: string };
    return {
      variables,
      work,
      steps: {
        // The topics are a parent, its child, and one that only starts the same.
        fill: async () => {
          web = await session("Web agent", "acme/web", "Moves the web shop");
          site = await session("Site agent", "acme/website", "Writes the site");
          ops = await session("Ops agent", "ops", "Watches the queue");
          ids.oldest = await ask(web.tool, "acme/web", "Add a loading state?");
          ids.urgent = await ask(site.tool, "acme/website", "Rotate the signing key?", {
            priority: "urgent",
          });
          ids.deadline = await ask(web.tool, "acme/web/cart", "Freeze the cart schema?", {
            deadline: deadlineIn(3 * 3600),
          });
          ids.newer = await ask(web.tool, "acme/web", "Rename the web package?", {
            recommendation: { kind: "reject" },
          });
          ids.newest = await ask(site.tool, "acme/website", "Publish the site map?");
        },
        undone: async () => {
          await sleep(AFTER_UNDO_MS, signal);
          expectFields("The answer taken back", await read(web.tool, ids.oldest ?? ""), {
            state: "pending",
            answer: null,
          });
        },
        committed: async () => {
          await expectSettled(
            web.tool,
            ids.newer ?? "",
            { state: "answered", answer: { kind: "reject" }, answered_via: "app" },
            signal,
          );
        },
        left: async () => {
          await expectSettled(
            site.tool,
            ids.newest ?? "",
            { state: "answered", answer: { kind: "approve" }, answered_via: "app" },
            signal,
          );
        },
        "finish-ops": async () => {
          await setStatus(ops.tool, { topic: "ops", state: "done", line: "The queue is empty" });
        },
        arrive: async () => {
          ids.late = await ask(web.tool, "acme/web", "Ship the new copy?");
        },
        leave: async () => {
          await web.tool("cancel", { decision_id: ids.late });
          expectFields("The cancelled decision", await read(web.tool, ids.late ?? ""), {
            state: "cancelled",
            answer: null,
          });
        },
        clear: async () => {
          for (const id of [ids.oldest, ids.urgent, ids.deadline]) {
            await web.tool("cancel", { decision_id: id });
          }
          await setStatus(web.tool, { topic: "acme/web", state: "done", line: "Moved" });
          await setStatus(site.tool, { topic: "acme/website", state: "done", line: "Written" });
        },
        disconnect: async () => {
          await agent.disconnect((await connection()).token, signal);
        },
        "settings-list": expectSeen(
          "shown",
          'After "Enter installer code" in the inbox, the Settings tab does not lead to its list of settings',
        ),
      },
    };
  },

  outcomes: async (context) => {
    const { variables, session, work } = await pairedAgent(context);
    const { backend } = context;
    const topic = "acme/database";
    const ids: Record<string, string> = {};
    let tool: Tool;
    let relay: string;
    return {
      variables,
      work,
      steps: {
        chain: async () => {
          ({ tool, id: relay } = await session("Database agent", topic, "Plans the move"));
          ids.parent = await ask(tool, topic, "Which database?", {
            input_type: "single_choice",
            options: [
              { id: "pg", label: "Postgres" },
              { id: "lite", label: "SQLite" },
            ],
          });
          ids.child = await ask(tool, topic, "Move the data tonight?", {
            parent_id: ids.parent,
            priority: "urgent",
            body: "It takes **ten** minutes.",
          });
          expectFields("The follow-up", await read(tool, ids.child), {
            parent_id: ids.parent,
            priority: "urgent",
          });
          expectFields("Its parent", await read(tool, ids.parent), { follow_up_ids: [ids.child] });
        },
        "ask-deadline": async () => {
          ids.deadline = await ask(tool, topic, "Take the site down?", {
            deadline: deadlineIn(60),
            default: { kind: "reject" },
          });
        },
        expired: async () => {
          expectFields("The default", await read(tool, ids.deadline ?? ""), {
            state: "expired",
            answer: { kind: "reject" },
            applied_by_default: true,
            answered_via: "default",
          });
        },
        "ask-cancel": async () => {
          ids.cancel = await ask(tool, topic, "Add an index?");
        },
        cancel: async () => {
          await tool("cancel", { decision_id: ids.cancel });
          expectFields("The cancelled decision", await read(tool, ids.cancel ?? ""), {
            state: "cancelled",
            answer: null,
          });
        },
        "ask-chat": async () => {
          ids.chat = await ask(tool, topic, "Where to keep backups?", {
            input_type: "single_choice",
            options: [
              { id: "s3", label: "The S3 bucket" },
              { id: "disk", label: "The local disk" },
            ],
            interactive: true,
          });
        },
        "answer-in-chat": async () => {
          await tool("resolve", {
            decision_id: ids.chat,
            answer: { kind: "option", option_id: "s3" },
            chat_message: "Use *S3*, please",
          });
        },
        "ask-conflict": async () => {
          ids.conflict = await ask(tool, topic, "Name of the backup?", { input_type: "free_text" });
        },
        // The person's answer waits in the app while the chat answer arrives.
        "answer-first": async () => {
          backend.setOnline(false);
          await tool("resolve", {
            decision_id: ids.conflict,
            answer: { kind: "text", text: "nightly" },
            chat_message: "Call it nightly",
          });
        },
        reconnect: async () => backend.setOnline(true),
        "ask-race": async () => {
          ids.race = await ask(tool, topic, "Delete the old copies?");
        },
        // Arrives while the card's Undo still holds the person's answer.
        "win-race": async () => {
          await tool("resolve", {
            decision_id: ids.race,
            answer: { kind: "reject" },
            chat_message: "No, keep them",
          });
        },
        // The follow-up holds the person's answer, and nothing that the person
        // sent late changed a stored one.
        recorded: async () => {
          expectFields("The follow-up's answer", await read(tool, ids.child ?? ""), {
            state: "answered",
            answer: { kind: "approve" },
            answered_via: "app",
          });
          expectFields("The parent", await read(tool, ids.parent ?? ""), { state: "pending" });
          const chat = {
            state: "answered",
            answered_via: "chat",
            relayed_by_agent_session_id: relay,
          };
          expectFields("The chat answer", await read(tool, ids.chat ?? ""), {
            ...chat,
            answer: { kind: "option", option_id: "s3" },
            chat_message: "Use *S3*, please",
          });
          expectFields("The answer sent offline", await read(tool, ids.conflict ?? ""), {
            ...chat,
            answer: { kind: "text", text: "nightly" },
            note: null,
          });
          expectFields("The answer sent from a card", await read(tool, ids.race ?? ""), {
            ...chat,
            answer: { kind: "reject" },
          });
        },
      },
    };
  },

  "agent-digest": async (context) => {
    const { variables, session, work } = await pairedAgent(context);
    const { backend, email, signal } = context;
    const topic = "acme/release";
    const status = { topic, link: "https://agentdesk.kidus.sh/" };
    const ids: Record<string, string> = {};
    let release: { tool: Tool; id: string };
    let docs: { tool: Tool; id: string };
    return {
      variables,
      work,
      steps: {
        start: async () => {
          release = await session("Release agent", topic, "Builds the beta");
          await setStatus(release.tool, { ...status, state: "working", line: "Tests the beta" });
          ids.pending = await ask(release.tool, topic, "Ship the beta?");
          ids.other = await ask(release.tool, topic, "Tag the commit?");
        },
        update: async () => {
          await setStatus(release.tool, { ...status, state: "blocked", line: "Needs a signature" });
        },
        silence: async () => {
          await backend.call("silenceAgent", { email, agentSessionId: release.id });
          await backend.call("agents/sweep:run");
        },
        tagged: async () => {
          await expectSettled(
            release.tool,
            ids.other ?? "",
            { state: "answered", answer: { kind: "approve" }, answered_via: "app" },
            signal,
          );
        },
        // An agent that is done and a decision that expired both go to the
        // digest by default (req-notification-rules REQ-4).
        digest: async () => {
          docs = await session("Docs agent", "acme/docs", "Writes the guide");
          ids.expired = await ask(docs.tool, "acme/docs", "Keep the old guide?", {
            deadline: deadlineIn(3),
          });
          await expectSettled(docs.tool, ids.expired, { state: "expired", answer: null }, signal);
          await setStatus(docs.tool, { topic: "acme/docs", state: "done", line: "Guide written" });
          ids.announce = await ask(release.tool, topic, "Announce the beta?");
          await backend.call("makeDigestDue", { email });
          await backend.call("notifications/digest:dispatchDue");
          const digest = await waitFor(
            "The digest",
            TIMEOUTS.answer,
            async () => (await backend.call("newestDigest", { email })) as string | null,
            { signal },
          );
          return { digest };
        },
        announced: async () => {
          await expectSettled(
            release.tool,
            ids.announce ?? "",
            { state: "answered", answer: { kind: "approve" }, answered_via: "app" },
            signal,
          );
        },
        settle: async () => {
          await release.tool("resolve", {
            decision_id: ids.pending,
            answer: { kind: "approve" },
            chat_message: "Yes, ship it",
          });
        },
        forget: async () => {
          await backend.call("ageEndedAgent", { email, agentSessionId: docs.id });
          await backend.call("agents/purge:run");
        },
      },
    };
  },

  history: async (context) => {
    const { variables, session, work } = await pairedAgent(context);
    const { signal } = context;
    const ids: Record<string, string> = {};
    let tool: Tool;
    return {
      variables,
      work,
      steps: {
        // More than one page of 20, and one decision for each way to settle.
        fill: async () => {
          ({ tool } = await session("History agent", "acme/history", "Fills the history"));
          for (let number = 1; number <= 20; number += 1) {
            const id = await ask(tool, "ops/batch", `Batch item ${number}`);
            await tool("resolve", {
              decision_id: id,
              answer: { kind: "approve" },
              chat_message: "Yes",
            });
          }
          ids.expired = await ask(tool, "acme/lease", "Keep the lease?", {
            deadline: deadlineIn(2),
          });
          ids.defaulted = await ask(tool, "acme/lease", "Renew the lease?", {
            deadline: deadlineIn(4),
            default: { kind: "approve" },
          });
          await expectSettled(tool, ids.expired, { state: "expired", answer: null }, signal);
          await expectSettled(
            tool,
            ids.defaulted,
            { state: "expired", answer: { kind: "approve" }, applied_by_default: true },
            signal,
          );
          ids.cancelled = await ask(tool, "acme/cache", "Empty the cache?");
          const child = await ask(tool, "acme/cache", "Empty it every night?", {
            parent_id: ids.cancelled,
          });
          for (const id of [ids.cancelled, child]) {
            await tool("cancel", { decision_id: id });
          }
          ids.answered = await ask(tool, "acme/button", "Colour of the button?", {
            input_type: "free_text",
            body: "The giraffe page has one.",
          });
        },
        answered: async () => {
          await expectSettled(
            tool,
            ids.answered ?? "",
            {
              state: "answered",
              answer: { kind: "text", text: "teal" },
              answered_via: "app",
              note: "like the zebra page",
            },
            signal,
          );
        },
        kept: async () => {
          expectFields("The decision that was not deleted", await read(tool, ids.cancelled ?? ""), {
            state: "cancelled",
          });
        },
        deleted: async () => {
          await expectRefused("The deleted decision", read(tool, ids.cancelled ?? ""), "not_found");
        },
        "topic-applied": expectSeen(
          "applied",
          "A tap on a topic in History does not apply it while the keyboard is open",
        ),
      },
    };
  },

  rules: async (context) => {
    const { variables, session, work } = await pairedAgent(context);
    const { signal } = context;
    let tool: Tool;
    // The action that the person's rules chose for a new decision.
    const expectAction = async (topic: string, title: string, action: string, more = {}) => {
      const id = await ask(tool, topic, title, more);
      const chosen = await waitFor(
        "The notification action",
        TIMEOUTS.answer,
        async () => (await read(tool, id)).notification_action,
        { signal },
      );
      if (chosen !== action) {
        throw new Mismatch(`"${title}" in ${topic}: expected ${action}, read ${chosen}`);
      }
    };
    return {
      variables,
      work,
      steps: {
        start: async () => {
          ({ tool } = await session("Quiet agent", "acme/quiet", "Asks a lot"));
        },
        muted: async () => {
          await expectAction("acme/quiet", "Muted question?", "mute");
          await expectAction("acme/quiet/child", "Muted child question?", "mute");
          await expectAction("acme/quieter", "Loud question?", "push");
        },
        edited: async () => {
          await expectAction("acme/quiet", "Urgent question?", "digest", { priority: "urgent" });
          await expectAction("acme/quiet", "Normal question?", "push");
        },
        deleted: async () => {
          await expectAction("acme/quiet", "Question without a rule?", "push", {
            priority: "urgent",
          });
        },
      },
    };
  },

  notifications: async () => ({ variables: {}, work: ({ appDone }) => appDone }),

  machines: async ({ agent, backend, email, machine, signal }) => {
    const all = ["claude-code", "codex", "cursor"];
    const start = (name: string, harnesses = HARNESSES) =>
      agent.startSignIn(`${machine}-${name}`, { harnesses }, signal);
    const declined = await start("declined");
    const old = await start("old");
    const mac = await agent.startSignIn(`${machine}-mac`, { client: "macos" }, signal);
    const several = await start("several", all);
    const locked = await start("locked");
    const tools: Record<string, Tool> = {};
    const expectStatus = (what: string, { status }: Outcome, expected: string) =>
      expectFields(what, { status }, { status: expected });
    return {
      variables: {
        MACHINE: machine,
        DECLINED: declined.code,
        OLD: old.code,
        MAC: mac.code,
        SEVERAL: several.code,
        LOCKED: locked.code,
      },
      work: ({ appDone }) => appDone,
      steps: {
        declined: async () => {
          expectStatus("The declined sign-in", await agent.outcome(declined, signal), "declined");
        },
        expire: async () => {
          await backend.call("expireCode", { code: old.code, machine: `${machine}-old` });
          expectStatus("The old sign-in", await agent.outcome(old, signal), "expired");
        },
        mac: async () => {
          const outcome = await agent.outcome(mac, signal);
          expectStatus("The Mac's sign-in", outcome, "approved");
          const token = outcome.api_token?.token ?? "";
          expectFields(
            "The Mac's token",
            { client: token === "" ? null : await agent.connected(token, signal) },
            { client: "macos" },
          );
        },
        // One approval, and one working connection for each harness
        // (req-accounts-and-connections AC-6.4).
        several: async () => {
          for (const connection of await agent.collect(several, all, signal)) {
            const tool = await agent.connect(connection, signal);
            await setStatus(tool, { topic: TOPIC, state: "working", line: connection.harness });
            tools[connection.harness] = tool;
          }
        },
        // AC-4.2: the revoked connection's very next call, and no other's.
        revoked: async () => {
          const call = (harness: string) =>
            tools[harness]?.("status", { topic: TOPIC, state: "working", line: "Still here" }) ??
            Promise.reject(new Mismatch(`${harness} never connected`));
          await expectRefused("The revoked connection", call("codex"), 401);
          await call("claude-code");
          await call("cursor");
        },
        "end-lock": async () => {
          await backend.call("ageWrongCodes", { email });
        },
      },
    };
  },

  keys: async ({ agent, backend, email, hide, machine, phone, showsSecret, signal }) => {
    const secrets: Record<string, string> = {};
    // Every connection of a machine, one for each harness.
    const machines: Record<string, { harness: string; tool: Tool }[]> = {};
    let decision = "";
    const enroll = (label: string, name: string, harnesses: string[]) =>
      agent.enroll(secrets[label] ?? "", `${machine}-${name}`, harnesses, signal);
    const expectEnrollment = async (
      label: string,
      name: string,
      harnesses: string[],
      status: string,
    ) => {
      const outcome = await enroll(label, name, harnesses);
      const connections = outcome.connections ?? [];
      expectFields(
        `An enrollment with ${label}`,
        { status: outcome.status, harnesses: connections.map(({ harness }) => harness).sort() },
        { status, harnesses: status === "enrolled" ? [...harnesses].sort() : [] },
      );
      return connections;
    };
    const connected = (name: string) => {
      const connections = machines[name] ?? [];
      if (connections.length === 0) {
        throw new Mismatch(`${name} never connected`);
      }
      return connections;
    };
    // Each agent has a name of its own, for the inbox to show.
    const report = (name: string, { harness, tool }: { harness: string; tool: Tool }) =>
      setStatus(tool, {
        display_name: `${harness} in ${name}`,
        topic: TOPIC,
        state: "working",
        line: `Runs in ${name}`,
      });
    const expectWorking = async (name: string) => {
      for (const connection of connected(name)) {
        await report(name, connection);
      }
    };
    const expectEnded = async (name: string) => {
      for (const connection of connected(name)) {
        const what = `The ended connection of ${connection.harness} in ${name}`;
        await expectRefused(what, report(name, connection), 401);
      }
    };
    const connect = async (name: string, connections: Connection[]) => {
      machines[name] = [];
      for (const connection of connections) {
        const tool = await agent.connect(connection, signal);
        machines[name].push({ harness: connection.harness, tool });
      }
      await expectWorking(name);
    };
    const toolOf = (name: string) => (connected(name)[0] as { tool: Tool }).tool;
    const findSecret = (text: string | null) => {
      const secret = /adk_[A-Za-z0-9_-]{43}/.exec(text ?? "")?.[0];
      if (secret !== undefined) {
        hide(secret);
      }
      return secret;
    };
    // The secret as the screen gives it to Maestro. On an iPhone the element's
    // name can hide its text there, so the clipboard holds the secret instead.
    const keep =
      (label: string): Step =>
      async (shown) => {
        const secret = findSecret(shown) ?? findSecret(await phone.clipboard());
        if (secret === undefined) {
          throw new Error(`The app did not give the secret of ${label}`);
        }
        secrets[label] = secret;
      };
    // What the Copy button wrote, or null where nobody can read the clipboard.
    let copied: string | null = null;
    const secretShown: Step = async () => showsSecret(true);
    const secretGone: Step = async () => showsSecret(false);
    return {
      variables: { MACHINE: machine },
      work: ({ appDone }) => appDone,
      steps: {
        "before-boxes-secret": secretShown,
        // The clipboard is empty after this. So what "boxes-secret" finds there
        // comes from the text on the screen, which the person then copies with
        // the phone's own menu, and not from the button.
        "boxes-copied": async () => {
          copied = await phone.clipboard();
          if (copied !== null) {
            findSecret(copied);
            await phone.clearClipboard();
          }
        },
        "boxes-secret": keep("CI boxes"),
        paste: async () => phone.paste(),
        // Where the clipboard cannot be read, the person pastes it.
        pasted: async (text) => {
          if (!(copied ?? text).includes(secrets["CI boxes"] ?? "never kept")) {
            throw new Mismatch("Copy put something other than the shown key on the clipboard");
          }
        },
        "after-boxes-secret": secretGone,
        "enroll-boxes": async () => {
          await expectEnrollment("CI boxes", "other", ["cursor"], "harness_not_allowed");
          await connect(
            "box",
            await expectEnrollment("CI boxes", "box", ["claude-code", "codex"], "enrolled"),
          );
          await expectEnrollment("CI boxes", "second", ["claude-code"], "limit_reached");
        },
        "before-sandboxes-secret": secretShown,
        "sandboxes-secret": keep("Sandboxes"),
        "after-sandboxes-secret": secretGone,
        "enroll-sandbox": async () => {
          await connect(
            "sandbox",
            await expectEnrollment("Sandboxes", "sandbox", ["cursor"], "enrolled"),
          );
          decision = await ask(toolOf("sandbox"), TOPIC, "Keep the sandbox?");
        },
        // req-install-keys AC-3.2: the key is refused and its machine stays.
        "boxes-revoked": async () => {
          await expectEnrollment("CI boxes", "third", ["claude-code"], "revoked");
          await expectWorking("box");
        },
        // AC-4.1 and AC-4.2: the quiet machine's connection ends by itself. The
        // flow file sees its agent in the inbox before this, and not after.
        idle: async () => {
          await backend.call("idleKey", { email, label: "Sandboxes" });
          await backend.call("identity/ephemeral:sweep");
          await expectEnded("sandbox");
          await expectWorking("box");
          expectFields("The quiet machine's decision", await read(toolOf("box"), decision), {
            state: "cancelled",
            answer: null,
          });
        },
        "enroll-again": async () => {
          await connect(
            "sandbox",
            await expectEnrollment("Sandboxes", "again", ["cursor"], "enrolled"),
          );
          await backend.call("expireKey", { email, label: "Sandboxes" });
          await expectEnrollment("Sandboxes", "late", ["cursor"], "expired");
        },
        "sandboxes-revoked": async () => {
          await expectEnrollment("Sandboxes", "last", ["cursor"], "revoked");
          await expectEnded("sandbox");
          await expectWorking("box");
        },
      },
    };
  },
};
