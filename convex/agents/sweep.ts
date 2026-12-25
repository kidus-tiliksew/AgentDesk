import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type QueryCtx } from "../_generated/server";
import { agentEvent, emit } from "../notifications/events";
import { staleThresholdMs } from "./settings";

// component-agent-presence §Sweep. Runs every minute from convex/crons.ts.

// Five minutes is the smallest allowed stale threshold (req-agent-status
// AC-3.1), so no session silent for less can need a change.
const MIN_SILENCE_MS = 5 * 60_000;
// A session silent this long leaves the live set (REQ-4).
const IDLE_MS = 24 * 60 * 60_000;

async function ownerActive(ctx: Pick<QueryCtx, "db">, userId: Id<"users">): Promise<boolean> {
  const owner = await ctx.db.get("users", userId);
  return owner !== null && owner.deletingAt === undefined;
}

// Whether a later session has taken over this one's work. A harness that starts
// a new process for each turn opens a new session each time and never ends the
// earlier one, so a later call on the same connection and topic shows that the
// agent is still at work. Ended sessions count, and so do sessions without a
// status. The strict comparison leaves out the session itself.
async function replaced(
  ctx: Pick<QueryCtx, "db">,
  session: Doc<"agentSessions">,
): Promise<boolean> {
  const later = await ctx.db
    .query("agentSessions")
    .withIndex("by_credential", (q) => q.eq("credentialId", session.credentialId))
    .filter((q) =>
      q.and(
        q.eq(q.field("userId"), session.userId),
        q.eq(q.field("topic"), session.topic),
        q.neq(q.field("activatedAt"), undefined),
        q.gt(q.field("lastActivityAt"), session.lastActivityAt),
      ),
    )
    .first();
  return later !== null;
}

export const run = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    const now = Date.now();
    const candidates = await ctx.db
      .query("agentSessions")
      .withIndex("by_activity", (q) => q.lte("lastActivityAt", now - MIN_SILENCE_MS))
      .filter((q) => q.eq(q.field("endedAt"), undefined))
      .collect();

    for (const session of candidates) {
      const silence = now - session.lastActivityAt;
      if (silence >= IDLE_MS) {
        await ctx.db.patch("agentSessions", session._id, { endedAt: now, endReason: "idle" });
        continue;
      }
      // REQ-3: only an activated session that is not done and not already
      // marked goes stale, so each silence is marked once (AC-3.2).
      // An owner being deleted gets no stale event: the account purge
      // deletes the session, and an event would outlive the purge's pass
      // over events (§Account deletion).
      if (
        session.activatedAt !== undefined &&
        session.state !== "done" &&
        session.staleSince === undefined &&
        (await ownerActive(ctx, session.userId)) &&
        silence >= (await staleThresholdMs(ctx, session.userId))
      ) {
        await ctx.db.patch("agentSessions", session._id, { staleSince: now });
        // Every silent session keeps its mark, but only one that has reported a
        // status and is the last of its chain alerts the user. The check runs
        // once, with the mark, so the event is never sent later in the same
        // silence. The status test comes first because the lookup can read
        // every session the connection still stores.
        if (session.statusAt !== undefined && !(await replaced(ctx, session))) {
          await emit(ctx, agentEvent("agent.stale", session, now));
        }
      }
    }
  },
});
