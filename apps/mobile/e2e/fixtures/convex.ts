import { v } from "convex/values";
import type { Doc, Id } from "../../../../convex/_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "../../../../convex/_generated/server";
import { ATTEMPT_RETENTION_MS } from "../../../../convex/identity/deviceRequests";
import { ensureSettings } from "../../../../convex/notifications/settings";

// Test data for the simulator suite's private deployment, and nothing else
// (component-mobile-app §Simulator suite). lib/backend.ts adds these functions to
// the run's private copy of convex/ after it has checked that the deployment is
// local, so no other deployment ever holds them.
//
// Each one only moves a stored time into the past. The backend's own scheduled
// functions then do the work that the time makes due, so a flow never sees an
// outcome that this file wrote. Every function takes the attempt's address and
// touches only that account's rows.

const DAY = 24 * 60 * 60_000;

async function account(ctx: Pick<QueryCtx, "db">, email: string): Promise<Doc<"users">> {
  const user = await ctx.db
    .query("users")
    .filter((q) => q.eq(q.field("email"), email))
    .unique();
  if (user === null) {
    throw new Error("No account has this address");
  }
  return user;
}

async function agentSession(
  ctx: Pick<QueryCtx, "db">,
  email: string,
  agentSessionId: string,
): Promise<Doc<"agentSessions">> {
  const user = await account(ctx, email);
  const id = ctx.db.normalizeId("agentSessions", agentSessionId);
  const session = id === null ? null : await ctx.db.get("agentSessions", id);
  if (session === null || session.userId !== user._id) {
    throw new Error("The account has no such agent session");
  }
  return session;
}

async function installKey(
  ctx: Pick<QueryCtx, "db">,
  email: string,
  label: string,
): Promise<Doc<"installKeys">> {
  const user = await account(ctx, email);
  const key = await ctx.db
    .query("installKeys")
    .withIndex("by_user", (q) => q.eq("userId", user._id))
    .filter((q) => q.eq(q.field("label"), label))
    .unique();
  if (key === null) {
    throw new Error("The account has no such install key");
  }
  return key;
}

// The account that an address signs in to.
export const accountId = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }): Promise<Id<"users">> => (await account(ctx, email))._id,
});

// A sign-in code whose 10 minutes have passed. A pending request belongs to no
// account, so the machine name, which holds the attempt's id, scopes it.
export const expireCode = internalMutation({
  args: { code: v.string(), machine: v.string() },
  handler: async (ctx, { code, machine }) => {
    const request = await ctx.db
      .query("deviceRequests")
      .withIndex("by_code", (q) => q.eq("userCode", code))
      .unique();
    if (request === null || request.machineName !== machine) {
      throw new Error("This attempt started no such sign-in");
    }
    await ctx.db.patch("deviceRequests", request._id, { expiresAt: Date.now() - 1000 });
  },
});

// Wrong codes that the account entered before the lock's window and the lock
// itself, so the lock has ended.
export const ageWrongCodes = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const user = await account(ctx, email);
    const attempts = await ctx.db
      .query("codeAttempts")
      .withIndex("by_user_at", (q) => q.eq("userId", user._id))
      .collect();
    for (const attempt of attempts) {
      await ctx.db.patch("codeAttempts", attempt._id, {
        at: attempt.at - ATTEMPT_RETENTION_MS,
      });
    }
  },
});

// A digest that is due now. notifications/digest:dispatchDue sends it.
export const makeDigestDue = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const now = Date.now();
    const settings = await ensureSettings(ctx, (await account(ctx, email))._id, now);
    await ctx.db.patch("settings", settings._id, { nextDigestAt: now - 1000 });
  },
});

// The account's newest digest, which a person reaches from its push.
export const newestDigest = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }): Promise<Id<"digests"> | null> => {
    const user = await account(ctx, email);
    const digest = await ctx.db
      .query("digests")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .first();
    return digest?._id ?? null;
  },
});

// An agent that has been silent for longer than the longest stale threshold.
// agents/sweep:run marks it stale.
export const silenceAgent = internalMutation({
  args: { email: v.string(), agentSessionId: v.string() },
  handler: async (ctx, { email, agentSessionId }) => {
    const session = await agentSession(ctx, email, agentSessionId);
    await ctx.db.patch("agentSessions", session._id, { lastActivityAt: Date.now() - DAY / 4 });
  },
});

// An agent session that ended before the retention period. agents/purge:run
// deletes it.
export const ageEndedAgent = internalMutation({
  args: { email: v.string(), agentSessionId: v.string() },
  handler: async (ctx, { email, agentSessionId }) => {
    const session = await agentSession(ctx, email, agentSessionId);
    if (session.endedAt === undefined) {
      throw new Error("The agent session has not ended");
    }
    await ctx.db.patch("agentSessions", session._id, { endedAt: session.endedAt - 8 * DAY });
  },
});

// An install key whose expiry has passed.
export const expireKey = internalMutation({
  args: { email: v.string(), label: v.string() },
  handler: async (ctx, { email, label }) => {
    const key = await installKey(ctx, email, label);
    await ctx.db.patch("installKeys", key._id, { expiresAt: Date.now() - 1000 });
  },
});

// Connections of an ephemeral install key whose machine has gone quiet.
// identity/ephemeral:sweep ends them.
export const idleKey = internalMutation({
  args: { email: v.string(), label: v.string() },
  handler: async (ctx, { email, label }) => {
    const key = await installKey(ctx, email, label);
    const connections = await ctx.db
      .query("credentials")
      .withIndex("by_install_key", (q) => q.eq("installKeyId", key._id).eq("revokedAt", undefined))
      .collect();
    for (const connection of connections) {
      if (connection.idleDeadlineAt !== undefined) {
        await ctx.db.patch("credentials", connection._id, { idleDeadlineAt: Date.now() - 1000 });
      }
    }
  },
});
