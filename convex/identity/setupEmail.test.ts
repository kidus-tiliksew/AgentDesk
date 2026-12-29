import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Doc, Id } from "../_generated/dataModel";
import { modules } from "../lib/test.modules";
import schema from "../schema";
import { HARNESSES } from "./harnesses";
import { identity } from "./refs";
import { DEFAULT_FROM, deliver, FETCH_TIMEOUT_MS, RESERVATION_MS } from "./setupEmail";

// component-identity §Setup email: when the welcome email is scheduled, the
// request Resend receives, the on-demand limits, and the accounts that get no
// email. `fetch` is a fake, so no test contacts Resend.

const START = Date.UTC(2026, 11, 29, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const API_KEY = "re_test_key";
const BODY_MARKER = "provider-text-that-must-stay-out";
const EMAIL = "a@example.com";
const unauthenticated = { data: { code: "unauthenticated" } };

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(`{"id":"${BODY_MARKER}"}`));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RESEND_API_KEY", API_KEY);
  vi.stubEnv("RESEND_FROM_EMAIL", "");
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  const [userA, userB] = await t.run(async (ctx) => [
    await ctx.db.insert("users", { clerkUserId: "user_a", email: EMAIL }),
    await ctx.db.insert("users", { clerkUserId: "user_b", email: "b@example.com" }),
  ]);
  if (userA === undefined || userB === undefined) {
    throw new Error("No users");
  }
  return {
    t,
    userA,
    userB,
    // The token's address differs from the stored one, which must win.
    asA: t.withIdentity({ subject: "user_a", email: "token@example.com" }),
    asB: t.withIdentity({ subject: "user_b", email: "b@example.com" }),
  };
}

type T = Awaited<ReturnType<typeof setup>>["t"];
type Caller = Awaited<ReturnType<typeof setup>>["asA"];

const send = (as: Caller | T) => as.action(identity.setupEmail.sendSetupEmail, {});
const welcome = (t: T, userId: Id<"users">) =>
  t.action(identity.setupEmail.sendWelcomeEmail, { userId });

const sends = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) =>
    (
      await ctx.db
        .query("setupEmailSends")
        .withIndex("by_user_sent", (q) => q.eq("userId", userId))
        .collect()
    ).map((row) => row.sentAt),
  );
const attempts = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.get("users", userId))?.setupEmailAttempts ?? []);
const patchUser = (
  t: T,
  userId: Id<"users">,
  fields: Partial<Pick<Doc<"users">, "deletingAt" | "setupEmailAttempts">>,
) => t.run((ctx) => ctx.db.patch("users", userId, fields));

// The steps of sendSetupEmail, for tests that delay or drop one of them.
const reserve = (as: Caller, attemptId: string) =>
  as.mutation(identity.setupEmail.reserveSend, { attemptId, configured: true });
const start = (t: T, userId: Id<"users">, attemptId: string) =>
  t.mutation(identity.setupEmail.startSend, { userId, attemptId });
const finish = (t: T, userId: Id<"users">, attemptId: string, acceptedAt: number | null) =>
  t.mutation(identity.setupEmail.finishSend, { userId, attemptId, acceptedAt });

const addSends = (t: T, userId: Id<"users">, times: number[]) =>
  t.run(async (ctx) => {
    for (const sentAt of times) {
      await ctx.db.insert("setupEmailSends", { userId, sentAt });
    }
  });

function request(index = 0) {
  const call = fetchMock.mock.calls[index];
  if (call === undefined) {
    throw new Error(`No request ${index}`);
  }
  const [url, init] = call;
  return {
    url,
    method: init?.method,
    headers: init?.headers,
    body: JSON.parse(init?.body as string) as Record<string, string>,
  };
}

// A fetch that stays open until the test settles it.
function holdFetch() {
  let settle: (response: Response) => void = () => undefined;
  let started: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    started = resolve;
  });
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        settle = resolve;
        started();
      }),
  );
  return { reached, settle: (response: Response) => settle(response) };
}

// Checks every logged line against the exact expected codes, which leaves no
// room for an address, a key, or a response body.
function expectLogs(...codes: string[]) {
  expect(errors.mock.calls).toEqual(codes.map((code) => [`setup_email_failed ${code}`]));
}

describe("the welcome email", () => {
  test("is scheduled once, when the account is created", async () => {
    const t = convexTest(schema, modules);
    const newcomer = t.withIdentity({ subject: "user_new", email: "new@example.com" });
    const jobs = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());

    const account = await newcomer.mutation(identity.accounts.ensureAccount, {});
    await newcomer.mutation(identity.accounts.ensureAccount, {});

    expect(await jobs()).toMatchObject([
      {
        name: "identity/setupEmail:sendWelcomeEmail",
        args: [{ userId: account._id }],
        scheduledTime: START,
      },
    ]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await newcomer.mutation(identity.accounts.ensureAccount, {});

    expect(await jobs()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(request().body.to).toBe("new@example.com");
  });

  test("a provider failure leaves the new account usable", async () => {
    const t = convexTest(schema, modules);
    const newcomer = t.withIdentity({ subject: "user_new", email: "new@example.com" });
    fetchMock.mockRejectedValue(new Error(BODY_MARKER));

    const account = await newcomer.mutation(identity.accounts.ensureAccount, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(await newcomer.mutation(identity.accounts.ensureAccount, {})).toEqual(account);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectLogs("network");
  });

  test("sends the instructions to Resend and leaves the on-demand limits alone", async () => {
    const { t, userA, asA } = await setup();

    await welcome(t, userA);

    const sent = request();
    expect(sent).toMatchObject({
      url: "https://api.resend.com/emails",
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: { from: "AgentDesk <hello@agentdesk.kidus.sh>", to: EMAIL },
    });
    expect(Object.keys(sent.body).sort()).toEqual(["from", "subject", "text", "to"]);
    const text = sent.body.text ?? "";
    expect(text).toContain("curl -fsSL https://agentdesk.kidus.sh/install | sh\n");
    for (const { name } of HARNESSES) {
      expect(text).toContain(name);
    }
    for (const part of [
      "8-character code",
      "enter the code",
      "Check the machine name and the harnesses",
      "tap Approve",
      "start a new agent session",
      "https://github.com/kidus-tiliksew/AgentDesk/releases?q=macos-v&expanded=true\n",
      "https://github.com/kidus-tiliksew/AgentDesk\n",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain(userA);
    expect(text).not.toContain(EMAIL);
    expect(await sends(t, userA)).toEqual([]);
    expect(await attempts(t, userA)).toEqual([]);

    // The first on-demand request passes at once and sends the same content.
    expect(await send(asA)).toEqual({ status: "sent", email: EMAIL });
    expect(request(1)).toEqual(sent);
  });

  test("uses RESEND_FROM_EMAIL when it is set", async () => {
    const { t, userA } = await setup();
    vi.stubEnv("RESEND_FROM_EMAIL", " Setup <setup@example.com> ");

    await welcome(t, userA);

    expect(request().body.from).toBe("Setup <setup@example.com>");
  });

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["blank", "  \n"],
  ])("sends nothing with an %s API key", async (_name, key) => {
    const { t, userA } = await setup();
    vi.stubEnv("RESEND_API_KEY", key);

    await welcome(t, userA);

    expect(fetchMock).not.toHaveBeenCalled();
    expectLogs();
  });

  test("sends nothing when deletion starts between scheduling and execution", async () => {
    const t = convexTest(schema, modules);
    const newcomer = t.withIdentity({ subject: "user_new", email: "new@example.com" });
    const account = await newcomer.mutation(identity.accounts.ensureAccount, {});
    await patchUser(t, account._id, { deletingAt: START });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).not.toHaveBeenCalled();
    expectLogs();
  });

  test("sends nothing for a missing account", async () => {
    const { t, userA } = await setup();
    await t.run((ctx) => ctx.db.delete("users", userA));

    await welcome(t, userA);

    expect(fetchMock).not.toHaveBeenCalled();
    expectLogs();
  });

  test("logs only a short code for a refusal and does not retry", async () => {
    const { t, userA } = await setup();
    fetchMock.mockImplementation(async () => new Response(BODY_MARKER, { status: 422 }));

    await welcome(t, userA);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectLogs("http_422");
  });
});

describe("sendSetupEmail", () => {
  test("sends to the stored address and records the send", async () => {
    const { t, userA, asA } = await setup();

    expect(await send(asA)).toEqual({ status: "sent", email: EMAIL });

    expect(request().body).toMatchObject({ from: DEFAULT_FROM, to: EMAIL });
    expect(await sends(t, userA)).toEqual([START]);
    expect(await attempts(t, userA)).toEqual([]);
    expectLogs();
  });

  test("refuses a second request for 60 seconds and allows it at 60", async () => {
    const { t, userA, asA } = await setup();
    await send(asA);

    vi.setSystemTime(START + 1);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 60 });
    vi.setSystemTime(START + 59 * SECOND);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START + 60 * SECOND);
    expect(await send(asA)).toMatchObject({ status: "sent" });
    expect(await sends(t, userA)).toEqual([START, START + 60 * SECOND]);
  });

  test("refuses a sixth request until the fifth-newest send is an hour old", async () => {
    const { t, userA, asA } = await setup();
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(START + i * MINUTE);
      expect(await send(asA)).toMatchObject({ status: "sent" });
    }

    vi.setSystemTime(START + 5 * MINUTE);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 55 * 60 });
    vi.setSystemTime(START + HOUR - 1);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    vi.setSystemTime(START + HOUR);
    expect(await send(asA)).toMatchObject({ status: "sent" });
    // The window rolls: the next slot opens an hour after the second send.
    vi.setSystemTime(START + HOUR + 30 * SECOND);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 30 });
    expect(await sends(t, userA)).toHaveLength(5);
  });

  test("reports the cooldown when it ends after the hourly limit", async () => {
    const { t, userA, asA } = await setup();
    await addSends(t, userA, [
      START - HOUR + 10 * SECOND,
      START - 40 * MINUTE,
      START - 30 * MINUTE,
      START - 20 * MINUTE,
      START - 5 * SECOND,
    ]);

    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 55 });
  });

  test("prunes the account's old records on a refusal too, and no other account's", async () => {
    const { t, userA, userB, asA } = await setup();
    await addSends(t, userA, [START - 2 * HOUR, START - HOUR, START - HOUR + 1, START - 1]);
    await addSends(t, userB, [START - 2 * HOUR]);

    expect(await send(asA)).toMatchObject({ status: "rate_limited" });

    expect(await sends(t, userA)).toEqual([START - HOUR + 1, START - 1]);
    expect(await sends(t, userB)).toEqual([START - 2 * HOUR]);
  });

  test("limits each account separately", async () => {
    const { asA, asB } = await setup();
    await send(asA);

    expect(await send(asB)).toEqual({ status: "sent", email: "b@example.com" });
  });

  test("concurrent requests send one email", async () => {
    const { t, userA, asA } = await setup();
    const held = holdFetch();

    const first = send(asA);
    await held.reached;
    vi.setSystemTime(START + 5 * SECOND);
    expect(await send(asA)).toEqual({
      status: "rate_limited",
      // Resend can accept the first email until 10 seconds, and the cooldown follows.
      retryAfterSeconds: 65,
    });
    held.settle(new Response("{}"));

    expect(await first).toMatchObject({ status: "sent" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The cooldown starts when Resend accepted the email.
    expect(await sends(t, userA)).toEqual([START + 5 * SECOND]);
  });

  test("a reservation whose request stopped before the provider call expires at no charge", async () => {
    const { t, userA, asA } = await setup();
    await reserve(asA, "lost");
    vi.setSystemTime(START + RESERVATION_MS - 1);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 1 });

    vi.setSystemTime(START + RESERVATION_MS);
    expect(await start(t, userA, "lost")).toEqual({ status: "expired" });
    expect(await send(asA)).toMatchObject({ status: "sent" });
    expect(await sends(t, userA)).toEqual([START + RESERVATION_MS]);
  });

  test("an accepted email whose record is late still holds the cooldown", async () => {
    const { t, userA, asA } = await setup();
    await reserve(asA, "slow");
    expect(await start(t, userA, "slow")).toEqual({
      status: "ready",
      email: EMAIL,
      sentBy: START + FETCH_TIMEOUT_MS,
    });

    // Resend accepts the email at 1 second, and the record waits past the
    // reservation time and the cooldown.
    vi.setSystemTime(START + RESERVATION_MS + SECOND);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 39 });
    vi.setSystemTime(START + FETCH_TIMEOUT_MS + 60 * SECOND - 1);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 1 });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(START + FETCH_TIMEOUT_MS + 60 * SECOND);
    const held = holdFetch();
    const next = send(asA);
    await held.reached;
    const pending = await attempts(t, userA);
    expect(pending.map((attempt) => attempt.id)).toEqual(["slow", expect.any(String)]);

    // The late record carries the time of acceptance and leaves the newer
    // attempt alone.
    await finish(t, userA, "slow", START + SECOND);
    expect(await sends(t, userA)).toEqual([START + SECOND]);
    expect(await attempts(t, userA)).toEqual(pending.slice(1));

    held.settle(new Response("{}"));
    expect(await next).toMatchObject({ status: "sent" });
    expect(await attempts(t, userA)).toEqual([]);
  });

  test("an accepted email whose record is late still holds the fifth place in the hour", async () => {
    const { t, userA, asA } = await setup();
    const oldest = START - 50 * MINUTE;
    await addSends(t, userA, [
      oldest,
      START - 40 * MINUTE,
      START - 30 * MINUTE,
      START - 20 * MINUTE,
    ]);
    await reserve(asA, "slow");
    await start(t, userA, "slow");

    vi.setSystemTime(START + 2 * MINUTE);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 8 * 60 });
    await finish(t, userA, "slow", START + SECOND);
    expect(await send(asA)).toEqual({ status: "rate_limited", retryAfterSeconds: 8 * 60 });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(oldest + HOUR);
    expect(await send(asA)).toMatchObject({ status: "sent" });
  });

  test("a late failure frees the place that its attempt held", async () => {
    const { t, userA, asA } = await setup();
    await addSends(
      t,
      userA,
      [40, 30, 20, 10].map((minutes) => START - minutes * MINUTE),
    );
    await reserve(asA, "slow");
    await start(t, userA, "slow");
    vi.setSystemTime(START + 2 * MINUTE);
    expect(await send(asA)).toMatchObject({ status: "rate_limited" });

    await finish(t, userA, "slow", null);

    expect(await sends(t, userA)).toHaveLength(4);
    expect(await send(asA)).toMatchObject({ status: "sent" });
  });

  test("an attempt that never reports its outcome stops counting after an hour", async () => {
    const { t, userA, asA } = await setup();
    await addSends(
      t,
      userA,
      [10, 20, 30, 40].map((minutes) => START + minutes * MINUTE),
    );
    await patchUser(t, userA, { setupEmailAttempts: [{ id: "lost", sentBy: START }] });

    vi.setSystemTime(START + HOUR - 1);
    expect(await send(asA)).toMatchObject({ status: "rate_limited" });
    vi.setSystemTime(START + HOUR);
    expect(await send(asA)).toMatchObject({ status: "sent" });
    expect(await attempts(t, userA)).toEqual([]);
  });

  test.each([
    ["the cooldown", [], 41],
    ["the hourly limit", [50, 40, 30, 20], 10 * 60 - 20],
  ])(
    "a send recorded after the reservation blocks the provider call by %s",
    async (_name, minutes, retryAfterSeconds) => {
      const { t, userA, asA } = await setup();
      await addSends(
        t,
        userA,
        minutes.map((ago) => START - ago * MINUTE),
      );
      vi.setSystemTime(START + 20 * SECOND);
      expect(await reserve(asA, "blocked")).toMatchObject({ status: "reserved" });

      // Another attempt records its accepted email in between.
      await finish(t, userA, "other", START + SECOND);

      expect(await start(t, userA, "blocked")).toEqual({
        status: "rate_limited",
        retryAfterSeconds,
      });
      expect(await attempts(t, userA)).toEqual([]);
    },
  );

  test("an attempt whose reservation was replaced does not send", async () => {
    const { t, userA, asA } = await setup();
    await reserve(asA, "older");
    vi.setSystemTime(START + RESERVATION_MS);
    await reserve(asA, "newer");

    expect(await start(t, userA, "older")).toEqual({
      status: "rate_limited",
      retryAfterSeconds: RESERVATION_MS / SECOND,
    });

    expect(await start(t, userA, "newer")).toMatchObject({ status: "ready" });
    await finish(t, userA, "older", null);
    expect(await attempts(t, userA)).toMatchObject([{ id: "newer" }]);
  });

  test("a provider call does not start after its deadline", async () => {
    expect(await deliver(API_KEY, EMAIL, START)).toBeNull();

    expect(fetchMock).not.toHaveBeenCalled();
    expectLogs("network");
  });

  test.each([
    ["an HTTP refusal", async () => new Response(BODY_MARKER, { status: 500 }), "http_500"],
    ["a network error", () => Promise.reject(new Error(BODY_MARKER)), "network"],
  ])("%s returns failed, logs a short code, and uses no quota", async (_name, respond, code) => {
    const { t, userA, asA } = await setup();
    fetchMock.mockImplementationOnce(respond);

    expect(await send(asA)).toEqual({ status: "failed" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectLogs(code);
    expect(await sends(t, userA)).toEqual([]);
    // The next request passes at once.
    expect(await send(asA)).toMatchObject({ status: "sent" });
  });

  test("aborts a provider call that hangs", async () => {
    const { t, userA, asA } = await setup();
    let started: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          started();
        }),
    );

    const pending = send(asA);
    await reached;
    vi.advanceTimersByTime(FETCH_TIMEOUT_MS);

    expect(await pending).toEqual({ status: "failed" });
    expectLogs("network");
    expect(await attempts(t, userA)).toEqual([]);
  });

  test.each([
    ["absent", undefined],
    ["blank", "   "],
  ])("returns unavailable with an %s API key and writes nothing", async (_name, key) => {
    const { t, userA, asA } = await setup();
    vi.stubEnv("RESEND_API_KEY", key);

    expect(await send(asA)).toEqual({ status: "unavailable" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await sends(t, userA)).toEqual([]);
    expect(await attempts(t, userA)).toEqual([]);
    expectLogs();
  });

  test.each([
    ["with a key", API_KEY],
    ["without a key", undefined],
  ])("refuses a caller without an active account %s", async (_name, key) => {
    const { t, userA, asA } = await setup();
    vi.stubEnv("RESEND_API_KEY", key);
    await patchUser(t, userA, { deletingAt: START });

    await expect(send(t)).rejects.toMatchObject(unauthenticated);
    await expect(send(asA)).rejects.toMatchObject(unauthenticated);
    await expect(
      send(t.withIdentity({ subject: "user_c", email: "c@example.com" })),
    ).rejects.toMatchObject(unauthenticated);

    expect(fetchMock).not.toHaveBeenCalled();
    // The unknown subject gained no account.
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(2);
  });

  test("refuses when deletion starts between the reservation and the send", async () => {
    const { t, userA, asA } = await setup();
    expect(await reserve(asA, "attempt")).toEqual({ status: "reserved", userId: userA });
    await patchUser(t, userA, { deletingAt: START });

    await expect(start(t, userA, "attempt")).rejects.toMatchObject(unauthenticated);
  });

  test("a send that completes after deletion leaves no record", async () => {
    const { t, userA, asA } = await setup();
    const held = holdFetch();
    const pending = send(asA);
    await held.reached;
    await patchUser(t, userA, { deletingAt: START });
    held.settle(new Response("{}"));

    expect(await pending).toMatchObject({ status: "sent" });
    expect(await sends(t, userA)).toEqual([]);

    // The same once the purge has deleted the account.
    await t.run((ctx) => ctx.db.delete("users", userA));
    await finish(t, userA, "late", START);
    expect(await sends(t, userA)).toEqual([]);
  });
});
