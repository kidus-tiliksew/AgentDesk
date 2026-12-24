import { GATEWAY_URL } from "./lib/config.ts";
import { sleep, waitFor } from "./lib/exec.ts";

// Plays the coding agent (component-mobile-app §Simulator suite rule 4). It
// knows only the gateway's public surface: `/device/start`, `/device/poll`, and
// the MCP tools `status`, `ask`, and `check`. It imports no Convex function and
// no code of the app or the gateway, so an answer it reads back has made the
// whole trip.

// The gateway allows 10 `/device/start` calls a minute from one address. The
// agent stays below that and waits for room instead of being refused.
export const STARTS_PER_MINUTE = 8;
const MINUTE_MS = 60_000;

// The installer code: eight characters, without I, L, O, and U, which are easy
// to misread (req-accounts-and-connections AC-6.1).
const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export type SignIn = { code: string; deviceSecret: string; intervalMs: number; expiresAt: number };
export type Connection = { harness: string; token: string };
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
};
export type Tool = (name: "status" | "ask" | "check", args: object) => Promise<unknown>;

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
      throw new Error(`${path} answered ${response.status}: ${text.slice(0, 300)}`);
    }
    return JSON.parse(text);
  }

  // Asks for a sign-in code, as the installer does on a new machine.
  async startSignIn(machine: string, harnesses: string[], signal?: AbortSignal): Promise<SignIn> {
    const recent = () => this.starts.filter((at) => at > Date.now() - MINUTE_MS);
    while (recent().length >= STARTS_PER_MINUTE) {
      await sleep(1000, signal);
    }
    this.starts = [...recent(), Date.now()];
    const body = await this.post("/device/start", { machine_name: machine, harnesses }, signal);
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

  // Polls at the interval the gateway asked for until the person approves in
  // the app, and collects one connection per harness. A failed poll is repeated
  // until the code expires, as the installer does: a busy machine can make the
  // local backend miss one.
  async collect(signIn: SignIn, harnesses: string[], signal: AbortSignal): Promise<Connection[]> {
    let lastFailure = "";
    while (Date.now() < signIn.expiresAt) {
      let body: { status: string; connections?: Connection[] };
      try {
        body = await this.post("/device/poll", { device_secret: signIn.deviceSecret }, signal);
      } catch (error) {
        lastFailure = `. The last failed poll: ${error instanceof Error ? error.message : error}`;
        await sleep(signIn.intervalMs, signal);
        continue;
      }
      if (body.status === "approved") {
        const connections = body.connections ?? [];
        for (const { token } of connections) {
          this.learned(token);
        }
        const collected = connections.map(({ harness }) => harness).sort();
        if (collected.join() !== [...harnesses].sort().join()) {
          throw new Error(`The sign-in connected ${collected.join(", ") || "nothing"}`);
        }
        return connections;
      }
      if (body.status !== "pending") {
        throw new Error(`The sign-in ended as ${body.status}`);
      }
      await sleep(signIn.intervalMs, signal);
    }
    throw new Error(`Nobody approved the sign-in before its code expired${lastFailure}`);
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
        throw new Error(`/mcp ${method} answered ${response.status}: ${text.slice(0, 300)}`);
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
        throw new Error(`The ${name} tool failed: ${text.slice(0, 300)}`);
      }
      return JSON.parse(text);
    };
  }
}

function deadline(signal?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(20_000);
  return signal === undefined ? limit : AbortSignal.any([signal, limit]);
}

// Reads decisions with `check` until every one is settled.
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
        return latest.length === ids.length && latest.every(({ state }) => state !== "pending")
          ? latest
          : null;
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
