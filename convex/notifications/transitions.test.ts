import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { agents } from "../agents/refs";
import { touch } from "../agents/sessions";
import { answerDecision } from "../decisions/model";
import { decisions } from "../decisions/refs";
import { notifications } from "./refs";
import {
  eventsOf,
  openSession,
  queued,
  register,
  type Setup,
  scheduledRoutes,
  setup,
} from "./test.setup";

// The emitters of component-decisions §State machine and
// component-agent-presence §Lifecycle and §Sweep, each raising exactly one
// event per transition through `emit`.

const START = Date.UTC(2026, 9, 11, 12, 0, 0);
const MINUTE = 60_000;

const approve = { title: "Ship it?", input_type: "approve_reject", topic: "repo/x" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

async function decisionSetup() {
  const base = await setup();
  const { t, userA } = base;
  const agentSessionId = await openSession(t, userA);
  const ask = (input: Record<string, unknown>) =>
    t.mutation(decisions.operations.create, { userId: userA, agentSessionId, input });
  const kinds = async () => (await eventsOf(t)).map((event) => event.kind);
  return { ...base, agentSessionId, ask, kinds };
}

describe("decision transitions", () => {
  test("create emits one decision.created and schedules its route", async () => {
    const { t, userA, agentSessionId, ask } = await decisionSetup();

    const decision = await ask({ ...approve, priority: "urgent" });

    const events = await eventsOf(t);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      userId: userA,
      kind: "decision.created",
      topic: "repo/x",
      decisionId: decision.id,
      agentSessionId,
      priority: "urgent",
      occurredAt: START,
    });
    expect(await scheduledRoutes(t)).toEqual([events[0]?._id]);
  });

  test("an idempotent retry emits nothing", async () => {
    const { ask, kinds } = await decisionSetup();
    const first = await ask({ ...approve, idempotency_key: "k1" });

    vi.setSystemTime(START + MINUTE);
    const retried = await ask({ ...approve, idempotency_key: "k1" });

    expect(retried.id).toBe(first.id);
    expect(await kinds()).toEqual(["decision.created"]);
  });

  test("answer emits one decision.answered with a null action", async () => {
    const { t, ask, kinds } = await decisionSetup();
    const decision = await ask(approve);

    vi.setSystemTime(START + MINUTE);
    await t.run(async (ctx) => {
      const doc = await ctx.db.get("decisions", decision.id as Id<"decisions">);
      if (doc === null) throw new Error("missing");
      await answerDecision(ctx, doc, { kind: "approve" }, undefined, "app", Date.now());
    });

    expect(await kinds()).toEqual(["decision.created", "decision.answered"]);
    const answered = (await eventsOf(t))[1];
    expect(answered).toMatchObject({ occurredAt: START + MINUTE, action: null });
    expect(await scheduledRoutes(t)).toHaveLength(1);
  });

  test("cancel emits one decision.cancelled with a null action", async () => {
    const { t, userA, ask, kinds } = await decisionSetup();
    const decision = await ask(approve);

    await t.mutation(decisions.operations.cancel, { userId: userA, decisionId: decision.id });

    expect(await kinds()).toEqual(["decision.created", "decision.cancelled"]);
    expect((await eventsOf(t))[1]?.action).toBeNull();
    expect(await scheduledRoutes(t)).toHaveLength(1);
  });

  test.each([
    ["with", { default: { kind: "reject" } }],
    ["without", {}],
  ])("expiry %s a default emits one decision.expired", async (_label, extra) => {
    const { t, ask, kinds } = await decisionSetup();
    const deadline = START + 10 * MINUTE;
    const decision = await ask({
      ...approve,
      ...extra,
      deadline: new Date(deadline).toISOString(),
    });

    vi.setSystemTime(deadline);
    await t.mutation(decisions.expire.run, { decisionId: decision.id as Id<"decisions"> });

    expect(await kinds()).toEqual(["decision.created", "decision.expired"]);
    const expired = (await eventsOf(t))[1];
    expect(expired).toMatchObject({ decisionId: decision.id, occurredAt: deadline });
    expect(await scheduledRoutes(t)).toEqual((await eventsOf(t)).map((event) => event._id));
  });

  test("a created decision reaches the owner's device through its route", async () => {
    const { t, asA, ask } = await decisionSetup();
    await register(asA, "install-1", "ExponentPushToken[1]");

    await ask(approve);
    // Runs the scheduled route alone; draining every scheduled job would also
    // start the push component's sender.
    for (const eventId of await scheduledRoutes(t)) {
      await t.mutation(notifications.route.run, { eventId });
    }

    const [push] = await queued(t, "install-1");
    expect(push).toMatchObject({
      title: "Claude Code · repo/x",
      body: "Ship it?",
      categoryId: "decision-approve-reject",
    });
    expect((await eventsOf(t))[0]?.action).toBe("push");
  });
});

describe("agent transitions", () => {
  function status(t: Setup["t"], userId: Id<"users">, agentSessionId: Id<"agentSessions">) {
    return (state: string) =>
      t.mutation(agents.sessions.status, {
        userId,
        agentSessionId,
        topic: "repo/x",
        state,
        line: `Now ${state}`,
      });
  }

  test("a status emits one agent.status_changed", async () => {
    const { t, userA } = await setup();
    const agentSessionId = await openSession(t, userA);

    vi.setSystemTime(START + MINUTE);
    await status(t, userA, agentSessionId)("working");

    const events = await eventsOf(t);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      userId: userA,
      kind: "agent.status_changed",
      topic: "repo/x",
      agentSessionId,
      occurredAt: START + MINUTE,
    });
    expect(events[0]?.priority).toBeUndefined();
    expect(events[0]?.decisionId).toBeUndefined();
  });

  test("a done status emits agent.status_changed, then agent.done, at one time", async () => {
    const { t, userA } = await setup();
    const agentSessionId = await openSession(t, userA);

    vi.setSystemTime(START + MINUTE);
    await status(t, userA, agentSessionId)("done");

    const events = await eventsOf(t);
    expect(events.map((event) => [event.kind, event.occurredAt])).toEqual([
      ["agent.status_changed", START + MINUTE],
      ["agent.done", START + MINUTE],
    ]);
    expect(await scheduledRoutes(t)).toEqual(events.map((event) => event._id));
  });

  test("a rejected status emits nothing", async () => {
    const { t, userA } = await setup();
    const agentSessionId = await openSession(t, userA);

    await expect(status(t, userA, agentSessionId)("sleeping")).rejects.toThrow();

    expect(await eventsOf(t)).toEqual([]);
  });

  // req-agent-status AC-3.2, AC-3.3
  test("the sweep emits one agent.stale per silence", async () => {
    const { t, userA } = await setup();
    const agentSessionId = await openSession(t, userA);
    await status(t, userA, agentSessionId)("working");
    const sweep = async (at: number) => {
      vi.setSystemTime(at);
      await t.mutation(agents.sweep.run, {});
    };
    const stale = async () => (await eventsOf(t)).filter((event) => event.kind === "agent.stale");

    await sweep(START + 29 * MINUTE);
    expect(await stale()).toEqual([]);
    await sweep(START + 30 * MINUTE);
    await sweep(START + 31 * MINUTE);
    await sweep(START + 45 * MINUTE);
    expect((await stale()).map((event) => event.occurredAt)).toEqual([START + 30 * MINUTE]);

    const touchedAt = START + 46 * MINUTE;
    await t.run((ctx) => touch(ctx, userA, agentSessionId, undefined, touchedAt));
    await sweep(touchedAt + 30 * MINUTE);
    await sweep(touchedAt + 31 * MINUTE);

    const events = await stale();
    expect(events.map((event) => event.occurredAt)).toEqual([
      START + 30 * MINUTE,
      touchedAt + 30 * MINUTE,
    ]);
    expect(events[0]).toMatchObject({ userId: userA, topic: "repo/x", agentSessionId });
  });

  // Account A with one session, active on `repo/x` at START, and helpers that
  // open more sessions on its connection. Times are minutes after START.
  async function staleSetup() {
    const base = await setup();
    const { t, userA } = base;
    const first = await openSession(t, userA);
    const { credentialId } = await load(first);

    async function load(id: Id<"agentSessions">) {
      const session = await t.run((ctx) => ctx.db.get("agentSessions", id));
      if (session === null) throw new Error("missing");
      return session;
    }
    const at = (minutes: number) => vi.setSystemTime(START + minutes * MINUTE);
    const open = async (minutes: number, owner: { userId?: Id<"users"> } = {}) => {
      at(minutes);
      const { agentSessionId } = await t.mutation(agents.sessions.open, {
        userId: owner.userId ?? userA,
        credentialId,
        clientName: "Claude Code",
        clientVersion: "2.1.0",
      });
      return agentSessionId;
    };
    const report = async (id: Id<"agentSessions">, minutes: number, state = "working") => {
      at(minutes);
      await status(t, userA, id)(state);
    };
    const call = async (
      id: Id<"agentSessions">,
      minutes: number,
      { userId = userA, topic = "repo/x" }: { userId?: Id<"users">; topic?: string } = {},
    ) => {
      at(minutes);
      await t.run((ctx) => touch(ctx, userId, id, topic, Date.now()));
    };
    const sweep = async (...minutes: number[]) => {
      for (const minute of minutes) {
        at(minute);
        await t.mutation(agents.sweep.run, {});
      }
    };
    // The minute of a session's stale mark, or undefined without one.
    const markOf = async (id: Id<"agentSessions">) => {
      const { staleSince } = await load(id);
      return staleSince === undefined ? undefined : (staleSince - START) / MINUTE;
    };
    // Every `agent.stale` event as its session and minute, oldest first.
    const alerts = async () =>
      (await eventsOf(t))
        .filter((event) => event.kind === "agent.stale")
        .map((event) => [event.agentSessionId, (event.occurredAt - START) / MINUTE]);

    return { ...base, first, open, report, call, sweep, markOf, alerts };
  }

  test("a session without a status is marked stale and emits only after its first status", async () => {
    const { first, report, sweep, markOf, alerts } = await staleSetup();

    await sweep(30, 31, 60);
    expect(await markOf(first)).toBe(30);
    expect(await alerts()).toEqual([]);

    await report(first, 61);
    expect(await markOf(first)).toBeUndefined();
    await sweep(90);
    expect(await alerts()).toEqual([]);
    await sweep(91, 92, 120);
    expect(await markOf(first)).toBe(91);
    expect(await alerts()).toEqual([[first, 91]]);
  });

  test.each<{ label: string; state: string | null; ownMark?: number; ownAlert: boolean }>([
    { label: "live", state: "working", ownMark: 40, ownAlert: true },
    { label: "done", state: "done", ownMark: undefined, ownAlert: false },
    { label: "statusless", state: null, ownMark: 40, ownAlert: false },
  ])("a session replaced by a $label session is marked stale and never emits", async (row) => {
    const { first, open, report, call, sweep, markOf, alerts } = await staleSetup();
    await report(first, 0);
    const later = await open(10);
    await (row.state === null ? call(later, 10) : report(later, 10, row.state));

    await sweep(30, 31);
    expect(await markOf(first)).toBe(30);
    expect(await alerts()).toEqual([]);

    // The later session's own silence never releases the earlier one's event.
    await sweep(40, 41, 90);
    expect(await markOf(first)).toBe(30);
    expect(await markOf(later)).toBe(row.ownMark);
    expect(await alerts()).toEqual(row.ownAlert ? [[later, 40]] : []);
  });

  test("a chain of three sessions emits one event, for the last session", async () => {
    const { first, open, report, sweep, markOf, alerts } = await staleSetup();
    await report(first, 0);
    const second = await open(10);
    await report(second, 10);
    const third = await open(20);
    await report(third, 20);

    await sweep(30, 40, 49);
    expect(await alerts()).toEqual([]);
    await sweep(50, 51, 90);

    expect([await markOf(first), await markOf(second), await markOf(third)]).toEqual([30, 40, 50]);
    expect(await alerts()).toEqual([[third, 50]]);
  });

  test("a session that starts after the event leaves the event in place", async () => {
    const { first, open, report, sweep, markOf, alerts } = await staleSetup();
    await report(first, 0);
    await sweep(30);
    expect(await alerts()).toEqual([[first, 30]]);

    const later = await open(35);
    await report(later, 35);
    await sweep(36, 60);

    expect(await markOf(first)).toBe(30);
    expect(await alerts()).toEqual([[first, 30]]);
  });

  // Each other session differs from a replacement in one field only. None has a
  // status, so any event belongs to the first session.
  test.each<{
    label: string;
    other: (s: Awaited<ReturnType<typeof staleSetup>>) => Promise<unknown>;
  }>([
    {
      label: "has another connection",
      other: async ({ t, userA, call }) => call(await openSession(t, userA), 20),
    },
    {
      label: "has another topic",
      other: async ({ open, call }) => call(await open(20), 20, { topic: "repo/y" }),
    },
    {
      label: "belongs to another user",
      other: async ({ userB, open, call }) =>
        call(await open(20, { userId: userB }), 20, { userId: userB }),
    },
    { label: "was only initialized", other: ({ open }) => open(20) },
    {
      label: "was last active earlier",
      other: async ({ open, call }) => call(await open(5), 5),
    },
    {
      label: "was last active at the same time",
      other: async ({ open, call }) => call(await open(10), 10),
    },
  ])("the event is still sent when the other session $label", async ({ other }) => {
    const s = await staleSetup();
    await s.report(s.first, 10);
    await other(s);

    await s.sweep(39);
    expect(await s.alerts()).toEqual([]);
    await s.sweep(40, 41, 90);

    expect(await s.markOf(s.first)).toBe(40);
    expect(await s.alerts()).toEqual([[s.first, 40]]);
  });
});
