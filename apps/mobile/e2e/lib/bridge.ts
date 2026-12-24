import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { TIMEOUTS } from "./config.ts";

// Lets a flow file ask the agent's half to act at one exact moment, such as
// "cancel this decision now that it is on screen". flows/steps/tell.js calls a
// step by name and waits for it. A step can take one value, such as an install
// key read from the screen, and returns values the flow reads as output.
//
// One bridge serves one attempt. It listens on loopback, takes a token made for
// that attempt, and closes with it, so no other attempt can call its steps.

export type Step = (
  value: string,
  signal: AbortSignal,
) => Promise<void> | Promise<Record<string, string>>;
export type Steps = Record<string, Step>;

export type Bridge = {
  // What tell.js needs. It travels in the environment, never in arguments.
  url: string;
  token: string;
  // The first step's error, which explains why the flow file stopped.
  failure: () => unknown;
  // The steps that the flow file never called.
  missed: () => string[];
  // Ends the steps, and waits for one that is still at work, so that it cannot
  // act during the cleanup or the next attempt.
  stop: () => Promise<void>;
};

const MAX_BODY = 64 * 1024;

async function readValue(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > MAX_BODY) {
      throw new Error("the request is too large");
    }
  }
  const { value } = JSON.parse(text) as { value?: unknown };
  return typeof value === "string" ? value : "";
}

export async function openBridge(
  steps: Steps,
  options: { signal: AbortSignal; timeoutMs?: number; stopMs?: number },
): Promise<Bridge> {
  // A step that ignores its signal ends with the command it runs, so the longest
  // command is the longest wait.
  const { timeoutMs = TIMEOUTS.step, stopMs = TIMEOUTS.step } = options;
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const closed = new AbortController();
  const stopped = AbortSignal.any([options.signal, closed.signal]);
  // A step runs once. A repeated request gets the first one's result.
  const results = new Map<string, Promise<Record<string, string>>>();
  // The steps' own work, which can outlast the wait for it.
  const running = new Set<Promise<unknown>>();
  let failure: unknown = null;

  const runStep = async (name: string, step: Step, value: string) => {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(timeoutMs)]);
    const late = new Promise<never>((_settle, fail) => {
      const stop = () =>
        fail(
          new Error(
            stopped.aborted
              ? `The step "${name}" was stopped`
              : `The step "${name}" took longer than ${Math.round(timeoutMs / 1000)} s`,
          ),
        );
      if (signal.aborted) {
        stop();
      }
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const work = Promise.resolve(step(value, signal));
      running.add(work);
      const done = () => running.delete(work);
      work.then(done, done);
      return (await Promise.race([work, late])) ?? {};
    } catch (error) {
      failure ??= error;
      throw error;
    }
  };

  const server = createServer(async (request, response) => {
    const answer = (status: number, body: object) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const given = Buffer.from(request.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      answer(401, { error: "not this attempt's token" });
      return;
    }
    const name = (request.url ?? "").slice(1);
    const step = Object.hasOwn(steps, name) ? steps[name] : undefined;
    if (request.method !== "POST" || step === undefined) {
      const error = new Error(`The flow file called an unknown step "${name}"`);
      failure ??= error;
      answer(404, { error: error.message });
      return;
    }
    try {
      const value = await readValue(request);
      let result = results.get(name);
      if (result === undefined) {
        result = runStep(name, step, value);
        results.set(name, result);
      }
      answer(200, await result);
    } catch {
      // The reason stays here. It reaches the report through `failure`.
      answer(500, { error: `the step "${name}" failed` });
    }
  });
  await new Promise<void>((settle, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", settle);
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token,
    failure: () => failure,
    missed: () => Object.keys(steps).filter((name) => !results.has(name)),
    async stop() {
      closed.abort();
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((settle) => {
        timer = setTimeout(settle, stopMs);
      });
      await Promise.race([Promise.allSettled([...running]), limit]);
      clearTimeout(timer);
      server.closeAllConnections();
      await new Promise<void>((settle) => {
        server.close(() => settle());
      });
    },
  };
}
