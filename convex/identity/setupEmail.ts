import { errorCodeSchema } from "@agentdesk/contract";
import { type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery } from "../_generated/server";
import { appError } from "../lib/errors";
import { HARNESSES } from "./harnesses";
import { identity } from "./refs";
import { getUserByClerkId } from "./users";

// component-identity §Setup email: one static email with the machine setup
// instructions, sent through Resend when an account is created and when the
// signed-in person asks for it. It carries no token, code, or account data.

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
export const DEFAULT_FROM = "AgentDesk <hello@agentdesk.kidus.sh>";
// The shortest time between two on-demand sends.
export const COOLDOWN_MS = 60_000;
// At most SEND_LIMIT on-demand sends within any window of this length.
export const WINDOW_MS = 60 * 60_000;
export const SEND_LIMIT = 5;
// A provider call is aborted after this long.
export const FETCH_TIMEOUT_MS = 10_000;
// How long one request holds the account's in-flight guard if it never
// finishes. It outlasts the provider call, so two calls cannot overlap.
export const GUARD_MS = 30_000;

export const SETUP_EMAIL_SUBJECT = "Set up AgentDesk on your computer";

const harnessList = HARNESSES.map((harness) => harness.name).join(", ");

export const SETUP_EMAIL_TEXT = `Run this command on each macOS or Linux computer where your coding agents work:

curl -fsSL https://agentdesk.kidus.sh/install | sh

It sets up every supported harness it finds: ${harnessList}.

To approve the computer:

1. The installer shows an 8-character code.
2. In the AgentDesk mobile app, open Settings, then Add machine, and enter the code.
3. Check the machine name and the harnesses, then tap Approve. Approve only a code from an installer you started.
4. When the installer finishes, start a new agent session.

AgentDesk for Mac: https://github.com/kidus-tiliksew/AgentDesk/releases?q=macos-v&expanded=true
Source code and documentation: https://github.com/kidus-tiliksew/AgentDesk
`;

// Null when the deployment has no key, which turns setup email off.
function resendApiKey(): string | null {
  return process.env.RESEND_API_KEY?.trim() || null;
}

// Makes one attempt and reports whether Resend accepted the email. The log
// holds only a short code: never the address, the key, or the response.
async function deliver(apiKey: string, to: string): Promise<boolean> {
  // A timer rather than AbortSignal.timeout, so tests can drive it with fake
  // timers.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL?.trim() || DEFAULT_FROM,
        to,
        subject: SETUP_EMAIL_SUBJECT,
        text: SETUP_EMAIL_TEXT,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error(`setup_email_failed http_${response.status}`);
    }
    return response.ok;
  } catch {
    console.error("setup_email_failed network");
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function isActive(user: Doc<"users"> | null): user is Doc<"users"> {
  return user !== null && user.deletingAt === undefined;
}

// The account's address, or null for a missing or deleting account, which
// gets no email.
export const activeEmail = internalQuery({
  args: { userId: v.id("users") },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { userId }): Promise<string | null> => {
    const user = await ctx.db.get("users", userId);
    return isActive(user) ? user.email : null;
  },
});

// The email for a new account, scheduled by `ensureUser`. It is attempted once
// and leaves the on-demand limits alone, so the person can still ask for
// another copy at once.
export const sendWelcomeEmail = internalAction({
  args: { userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, { userId }): Promise<null> => {
    const apiKey = resendApiKey();
    if (apiKey === null) {
      return null;
    }
    const email = await ctx.runQuery(identity.setupEmail.activeEmail, { userId });
    if (email !== null) {
      await deliver(apiKey, email);
    }
    return null;
  },
});

const unavailable = v.object({ status: v.literal("unavailable") });
const rateLimited = v.object({
  status: v.literal("rate_limited"),
  retryAfterSeconds: v.number(),
});

const reservation = v.union(
  v.object({ status: v.literal("reserved"), userId: v.id("users") }),
  rateLimited,
  unavailable,
);

// Checks the caller's account and limits and takes the account's in-flight
// guard in one transaction, so concurrent requests cannot pass the limits
// together. A caller without an active account is refused before anything
// else, and a deployment without a key writes nothing.
export const reserveSend = internalMutation({
  args: { attemptId: v.string(), configured: v.boolean() },
  returns: reservation,
  handler: async (ctx, { attemptId, configured }): Promise<Infer<typeof reservation>> => {
    const signedIn = await ctx.auth.getUserIdentity();
    const user = signedIn === null ? null : await getUserByClerkId(ctx, signedIn.subject);
    if (user === null) {
      throw appError(errorCodeSchema.enum.unauthenticated, "Not signed in to an active account");
    }
    if (!configured) {
      return { status: "unavailable" };
    }

    const now = Date.now();
    const expired = await ctx.db
      .query("setupEmailSends")
      .withIndex("by_user_sent", (q) => q.eq("userId", user._id).lte("sentAt", now - WINDOW_MS))
      .collect();
    for (const row of expired) {
      await ctx.db.delete("setupEmailSends", row._id);
    }
    const recent = await ctx.db
      .query("setupEmailSends")
      .withIndex("by_user_sent", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(SEND_LIMIT);
    const latest = recent[0];
    const limiting = recent[SEND_LIMIT - 1];
    const allowedAt = Math.max(
      latest === undefined ? 0 : latest.sentAt + COOLDOWN_MS,
      limiting === undefined ? 0 : limiting.sentAt + WINDOW_MS,
      user.setupEmailAttempt?.expiresAt ?? 0,
    );
    if (allowedAt > now) {
      return { status: "rate_limited", retryAfterSeconds: Math.ceil((allowedAt - now) / 1000) };
    }

    await ctx.db.patch("users", user._id, {
      setupEmailAttempt: { id: attemptId, expiresAt: now + GUARD_MS },
    });
    return { status: "reserved", userId: user._id };
  },
});

// The address to send to, read just before the provider call. Null when this
// attempt's guard would not outlast the call. An account whose deletion started
// after the reservation is refused.
export const attemptEmail = internalQuery({
  args: { userId: v.id("users"), attemptId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { userId, attemptId }): Promise<string | null> => {
    const user = await ctx.db.get("users", userId);
    if (!isActive(user)) {
      throw appError(errorCodeSchema.enum.unauthenticated, "Account is being deleted");
    }
    const attempt = user.setupEmailAttempt;
    return attempt?.id === attemptId && attempt.expiresAt >= Date.now() + FETCH_TIMEOUT_MS
      ? user.email
      : null;
  },
});

// Ends an attempt: clears its guard and, when Resend accepted the email, counts
// the send. An attempt that finishes after its guard expired still counts, and
// leaves a newer attempt's guard alone. It writes nothing once deletion has
// started, so it adds no row the purge has passed.
export const finishSend = internalMutation({
  args: { userId: v.id("users"), attemptId: v.string(), sent: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { userId, attemptId, sent }): Promise<null> => {
    const user = await ctx.db.get("users", userId);
    if (!isActive(user)) {
      return null;
    }
    if (user.setupEmailAttempt?.id === attemptId) {
      await ctx.db.patch("users", userId, { setupEmailAttempt: undefined });
    }
    if (sent) {
      await ctx.db.insert("setupEmailSends", { userId, sentAt: Date.now() });
    }
    return null;
  },
});

const sendResult = v.union(
  v.object({ status: v.literal("sent"), email: v.string() }),
  rateLimited,
  unavailable,
  v.object({ status: v.literal("failed") }),
);

export type SetupEmailResult = Infer<typeof sendResult>;

// Emails the signed-in person the setup instructions again. The Clerk identity
// alone selects the account and its stored address; the call takes no
// arguments and never creates an account. Only an accepted email counts toward
// the limits.
export const sendSetupEmail = action({
  args: {},
  returns: sendResult,
  handler: async (ctx): Promise<SetupEmailResult> => {
    const apiKey = resendApiKey();
    const attemptId = crypto.randomUUID();
    const reserved: Infer<typeof reservation> = await ctx.runMutation(
      identity.setupEmail.reserveSend,
      { attemptId, configured: apiKey !== null },
    );
    if (reserved.status !== "reserved") {
      return reserved;
    }
    const userId: Id<"users"> = reserved.userId;
    const email: string | null = await ctx.runQuery(identity.setupEmail.attemptEmail, {
      userId,
      attemptId,
    });
    const sent = apiKey !== null && email !== null && (await deliver(apiKey, email));
    await ctx.runMutation(identity.setupEmail.finishSend, { userId, attemptId, sent });
    return sent ? { status: "sent", email } : { status: "failed" };
  },
});
