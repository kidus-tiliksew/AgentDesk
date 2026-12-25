import { GATEWAY_URL } from "./lib/config.ts";
import { sleep, waitFor } from "./lib/exec.ts";

// Plays the coding agent (component-mobile-app §Simulator suite rule 4). It
// knows only the gateway's public surface: the sign-in endpoints under
// `/device/` and the MCP tools. It imports no Convex function and no code of the
// app or the gateway, so an answer it reads back has made the whole trip.

// The gateway allows 10 `/device/start` calls a minute from one address. The
// agent stays below that and waits for room instead of being refused.
export const STARTS_PER_MINUTE = 8;
const MINUTE_MS = 60_000;

// The installer code: eight characters, without I, L, O, and U, which are easy
// to misread (req-accounts-and-connections AC-6.1).
const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export type SignIn = { code: string; deviceSecret: string; intervalMs: number; expiresAt: number };
export type Connection = { harness: string; token: string };
// Who asks to connect: harnesses through the installer, or AgentDesk for Mac.
export type Requester = { harnesses: string[] } | { client: "macos" };
// What a finished sign-in or an enrollment returned.
export type Outcome = {
  status: string;
  harness?: string;
  connections?: Connection[];
  api_token?: { token: string };
};
export type Answer =
  | { kind: "approve" | "reject" }
  | { kind: "option"; option_id: string }
  | { kind: "options"; option_ids: string[] }
  | { kind: "text"; text: string };
export type Decision = {
  id: string;
  title: string;
  state: string;
  answer: Answer | null;
  answered_via: string | null;
  note: string | null;
  priority: string;
  notification_action: string | null;
  applied_by_default: boolean;
  chat_message: string | null;
  relayed_by_agent_session_id: string | null;
  parent_id: string | null;
  follow_up_ids: string[];
  agent_session_id: string | null;
};
export type Session = {
  id: string;
  display_name: string;
  topic: string;
  state: string | null;
  line: string | null;
  pending_decision_count: number;
};
export type ToolName = "status" | "ask" | "check" | "cancel" | "resolve";
export type Tool = (name: ToolName, args: object) => Promise<unknown>;

// The gateway refused a request. `code` is the contract's error code.
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(what: string, status: number, body: string) {
    super(`${what} answered ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.code = refusalCode(body);
  }
}

function refusalCode(body: string): string {
  try {
    const code = JSON.parse(body)?.error?.code;
    return typeof code === "string" ? code : "";
  } catch {
    return "";
  }
}

export class Agent {
  private starts: number[] = [];
  private readonly learned: (secret: string) => void;

  // `learned` hears of every secret as it arrives, before anything can log it.
  constructor(learned: (secret: string) => void) {
    this.learned = learned;
  }

  private async post(path: string, body: object, signal?: AbortSignal) {
    const response = await fetch(`${GATEWAY_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: deadline(signal),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Refusal(path, response.status, text);
    }
    return JSON.parse(text);
  }

  // Asks for a sign-in code, as the installer or the Mac app does on a new
  // machine.
  async startSignIn(machine: string, requester: Requester, signal?: AbortSignal): Promise<SignIn> {
    const recent = () => this.starts.filter((at) => at > Date.now() - MINUTE_MS);
    while (recent().length >= STARTS_PER_MINUTE) {
      await sleep(1000, signal);
    }
    this.starts = [...recent(), Date.now()];
    const body = await this.post("/device/start", { machine_name: machine, ...requester }, signal);
    this.learned(body.device_secret);
    if (!CODE.test(body.user_code)) {
      throw new Error(
        `/device/start returned "${body.user_code}", not a code of 8 unambiguous characters`,
      );
    }
    return {
      code: body.user_code,
      deviceSecret: body.device_secret,
      intervalMs: body.interval * 1000,
      expiresAt: Date.now() + body.expires_in * 1000,
    };
  }

  // Polls at the interval the gateway asked for until the person approves or
  // declines in the app, or the code expires. A failed poll is repeated, as the
  // installer does: a busy machine can make the local backend miss one.
  async outcome(signIn: SignIn, signal: AbortSignal): Promise<Outcome> {
    let lastFailure = "";
    while (Date.now() < signIn.expiresAt) {
      let body: Outcome;
      try {
        body = await this.post("/device/poll", { device_secret: signIn.deviceSecret }, signal);
      } catch (error) {
        lastFailure = `. The last failed poll: ${error instanceof Error ? error.message : error}`;
        await sleep(signIn.intervalMs, signal);
        continue;
      }
      if (body.status !== "pending") {
        this.learnTokens(body);
        return body;
      }
      await sleep(signIn.intervalMs, signal);
    }
    throw new Error(`Nobody settled the sign-in before its code expired${lastFailure}`);
  }

  // Waits for an approval, and collects one connection for each harness.
  async collect(signIn: SignIn, harnesses: string[], signal: AbortSignal): Promise<Connection[]> {
    const { status, connections = [] } = await this.outcome(signIn, signal);
    if (status !== "approved") {
      throw new Error(`The sign-in ended as ${status}`);
    }
    const collected = connections.map(({ harness }) => harness).sort();
    if (collected.join() !== [...harnesses].sort().join()) {
      throw new Error(`The sign-in connected ${collected.join(", ") || "nothing"}`);
    }
    return connections;
  }

  // Connects a machine with an install key, as the installer does in a sandbox.
  async enroll(
    installKey: string,
    machine: string,
    harnesses: string[],
    signal: AbortSignal,
  ): Promise<Outcome> {
    const body = await this.post(
      "/device/enroll",
      { install_key: installKey, machine_name: machine, harnesses },
      signal,
    );
    this.learnTokens(body);
    return body;
  }

  // The harness a token connects, or null once the gateway refuses the token.
  async connected(token: string, signal: AbortSignal): Promise<string | null> {
    const response = await fetch(`${GATEWAY_URL}/device/connection`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: deadline(signal),
    });
    const text = await response.text();
    if (response.status === 401) {
      return null;
    }
    if (!response.ok) {
      throw new Refusal("/device/connection", response.status, text);
    }
    return JSON.parse(text).harness;
  }

  // Ends a connection from its own machine, as the installer's uninstall does.
  async disconnect(token: string, signal: AbortSignal): Promise<void> {
    const response = await fetch(`${GATEWAY_URL}/device/connection`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: deadline(signal),
    });
    if (!response.ok) {
      throw new Refusal("/device/connection", response.status, await response.text());
    }
  }

  private learnTokens({ connections = [], api_token }: Outcome): void {
    for (const { token } of [...connections, ...(api_token === undefined ? [] : [api_token])]) {
      this.learned(token);
    }
  }

  // Opens an MCP session with a connection's token and returns its tools.
  async connect({ token }: Connection, signal: AbortSignal): Promise<Tool> {
    let session: string | null = null;
    let nextId = 1;
    const send = async (method: string, params?: object, notification = false) => {
      const response = await fetch(`${GATEWAY_URL}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          ...(session === null ? {} : { "Mcp-Session-Id": session }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params === undefined ? {} : { params }),
          ...(notification ? {} : { id: nextId++ }),
        }),
        signal: deadline(signal),
      });
      session = response.headers.get("mcp-session-id") ?? session;
      const text = await response.text();
      if (!response.ok) {
        throw new Refusal(`/mcp ${method}`, response.status, text);
      }
      if (notification) {
        return null;
      }
      const body = JSON.parse(text);
      if (body.error !== undefined) {
        throw new Error(`/mcp ${method} failed: ${JSON.stringify(body.error).slice(0, 300)}`);
      }
      return body.result;
    };
    await send("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "agentdesk-e2e", version: "1.0.0" },
    });
    await send("notifications/initialized", undefined, true);
    return async (name, args) => {
      const result = await send("tools/call", { name, arguments: args });
      const text = result.content.map((part: { text: string }) => part.text).join("");
      if (result.isError) {
        throw new Refusal(`The ${name} tool`, 200, text);
      }
      return JSON.parse(text);
    };
  }
}

function deadline(signal?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(20_000);
  return signal === undefined ? limit : AbortSignal.any([signal, limit]);
}

// Reads decisions with `check` until every one of these ids is settled. A
// decision that nobody asked for ends the wait, for the caller to report.
export async function readAnswers(
  tool: Tool,
  ids: string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Decision[]> {
  let latest: Decision[] = [];
  try {
    return await waitFor(
      "The answers",
      timeoutMs,
      async () => {
        ({ decisions: latest } = (await tool("check", { decision_ids: ids })) as {
          decisions: Decision[];
        });
        const settled = (id: string) =>
          latest.some((decision) => decision.id === id && decision.state !== "pending");
        const other = latest.some(({ id }) => !ids.includes(id));
        return other || ids.every(settled) ? latest : null;
      },
      { signal },
    );
  } catch (error) {
    // An answer that never arrived is a result, not a failed read.
    if (latest.length > 0 && !signal.aborted) {
      return latest;
    }
    throw error;
  }
}
