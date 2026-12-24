import { type Agent, type Answer, type Decision, readAnswers } from "./agent.ts";
import { TIMEOUTS } from "./lib/config.ts";
import type { FlowName } from "./lib/options.ts";

// The agent's half of each flow. flows/<name>.yaml is the person's half: it
// taps the app while the agent's half talks to the gateway. A flow passes only
// when both halves do (component-mobile-app §Simulator suite rule 4).

export type Attempt = {
  agent: Agent;
  // A name no other attempt uses, for this attempt's machine.
  machine: string;
  // Settles when the person's half has finished without a failure.
  appDone: Promise<void>;
  signal: AbortSignal;
};

export type AgentHalf = {
  // Values flows/<name>.yaml reads.
  variables: Record<string, string>;
  // The rest of the agent's work, which runs beside the app.
  work: (attempt: Attempt) => Promise<void>;
};

type Flow = (attempt: Omit<Attempt, "appDone">) => Promise<AgentHalf>;

// An answer or a connection that does not match. It is a finding, not a flake,
// so the attempt is not repeated.
export class Mismatch extends Error {}

const HARNESSES = ["claude-code"];
const TOPIC = "e2e/storefront";

// One decision of each input type (packages/contract/src/answers.ts), and what
// the agent must read back for what flows/answers.yaml taps.
export const QUESTIONS: { ask: Record<string, unknown> & { title: string }; expected: Answer }[] = [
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
      options: [
        { id: "stripe", label: "Stripe" },
        { id: "adyen", label: "Adyen" },
        { id: "paypal", label: "PayPal" },
      ],
      recommendation: { kind: "option", option_id: "stripe" },
    },
    expected: { kind: "option", option_id: "adyen" },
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
  expected: { id: string; title: string; answer: Answer }[],
  decisions: Decision[],
): string[] {
  return expected.flatMap(({ id, title, answer }) => {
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
    return [];
  });
}

async function pairing({ agent, machine, signal }: Omit<Attempt, "appDone">) {
  const signIn = await agent.startSignIn(machine, HARNESSES, signal);
  const connect = async (attempt: Attempt) => {
    const [connection] = await attempt.agent.collect(signIn, HARNESSES, attempt.signal);
    if (connection === undefined) {
      throw new Mismatch("The approved sign-in carried no connection");
    }
    return attempt.agent.connect(connection, attempt.signal);
  };
  return { variables: { CODE: signIn.code, MACHINE: machine }, connect };
}

export const FLOWS: Record<FlowName, Flow> = {
  signup: async () => ({ variables: {}, work: ({ appDone }) => appDone }),

  pair: async (context) => {
    const { variables, connect } = await pairing(context);
    return {
      variables,
      work: async (attempt) => {
        const tool = await connect(attempt);
        const line = `Connected from ${attempt.machine}`;
        const session = (await tool("status", { topic: TOPIC, state: "working", line })) as {
          line?: string;
          harness?: string;
        };
        if (session.line !== line) {
          throw new Mismatch(`status returned the line ${JSON.stringify(session.line)}`);
        }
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
        await tool("status", { topic: TOPIC, state: "waiting", line: "Waiting for five answers" });
        const asked: { id: string; title: string; answer: Answer }[] = [];
        for (const { ask, expected } of QUESTIONS) {
          const { decision_id: id } = (await tool("ask", { topic: TOPIC, ...ask })) as {
            decision_id: string;
          };
          asked.push({ id, title: ask.title, answer: expected });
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
};
