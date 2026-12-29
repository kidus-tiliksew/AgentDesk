import { errorCodeSchema } from "@agentdesk/contract";
import { type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "../_generated/server";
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
// How long a request that has not reached its provider call holds off others. A
// request that stops in between frees the account after this long.
export const RESERVATION_MS = 30_000;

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

// Makes one attempt and returns when Resend accepted the email, or null. The
// call never runs past `deadline`. The log holds only a short code: never the
// address, the key, or the response.
export async function deliver(
  apiKey: string,
  to: string,
  deadline: number,
): Promise<number | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    console.error("setup_email_failed network");
    return null;
  }
  // A timer rather than AbortSignal.timeout, so tests can drive it with fake
  // timers.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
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
      return null;
    }
    return Date.now();
  } catch {
    console.error("setup_email_failed network");
    return null;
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
      await deliver(apiKey, email, Date.now() + FETCH_TIMEOUT_MS);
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

type Attempt = NonNullable<Doc<"users">["setupEmailAttempts"]>[number];

// When the limits next allow this attempt to send, and the account's other
// attempts that still matter. An attempt whose provider call started counts as
// a send until its outcome is recorded, because Resend may have accepted it:
// a slow or lost completion cannot let another request past the limits.
async function limitsFor(
  ctx: Pick<QueryCtx, "db">,
  user: Doc<"users">,
  attemptId: string,
  now: number,
): Promise<{ allowedAt: number; others: Attempt[] }> {
  const others = (user.setupEmailAttempts ?? []).filter(
    (attempt) =>
      attempt.id !== attemptId &&
      ("sentBy" in attempt ? attempt.sentBy > now - WINDOW_MS : attempt.reservedUntil > now),
  );
  const recorded = await ctx.db
    .query("setupEmailSends")
    .withIndex("by_user_sent", (q) => q.eq("userId", user._id).gt("sentAt", now - WINDOW_MS))
    .order("desc")
    .take(SEND_LIMIT);
  const sends = recorded.map((row) => row.sentAt);
  let allowedAt = 0;
  for (const attempt of others) {
    if ("sentBy" in attempt) {
      sends.push(attempt.sentBy);
    } else {
      allowedAt = Math.max(allowedAt, attempt.reservedUntil);
    }
  }
  sends.sort((a, b) => b - a);
  const latest = sends[0];
  const limiting = sends[SEND_LIMIT - 1];
  if (latest !== undefined) {
    allowedAt = Math.max(allowedAt, latest + COOLDOWN_MS);
  }
  if (limiting !== undefined) {
    allowedAt = Math.max(allowedAt, limiting + WINDOW_MS);
  }
  return { allowedAt, others };
}

function refusal(allowedAt: number, now: number): Infer<typeof rateLimited> {
  return { status: "rate_limited", retryAfterSeconds: Math.ceil((allowedAt - now) / 1000) };
}

// Checks the caller's account and limits and reserves the account's next send
// in one transaction, so concurrent requests cannot pass the limits together. A
// caller without an active account is refused before anything else, and a
// deployment without a key writes nothing.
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
    const { allowedAt, others } = await limitsFor(ctx, user, attemptId, now);
    if (allowedAt > now) {
      return refusal(allowedAt, now);
    }
    await ctx.db.patch("users", user._id, {
      setupEmailAttempts: [...others, { id: attemptId, reservedUntil: now + RESERVATION_MS }],
    });
    return { status: "reserved", userId: user._id };
  },
});

const dispatch = v.union(
  v.object({ status: v.literal("ready"), email: v.string(), sentBy: v.number() }),
  rateLimited,
  v.object({ status: v.literal("expired") }),
);

// Runs just before the provider call. It checks the account, the limits, and
// the reservation again, because a send can be recorded or deletion can start
// after the reservation, and then counts the attempt as a send. The caller must
// not send after `sentBy`. An attempt that cannot send is removed.
export const startSend = internalMutation({
  args: { userId: v.id("users"), attemptId: v.string() },
  returns: dispatch,
  handler: async (ctx, { userId, attemptId }): Promise<Infer<typeof dispatch>> => {
    const user = await ctx.db.get("users", userId);
    if (!isActive(user)) {
      throw appError(errorCodeSchema.enum.unauthenticated, "Account is being deleted");
    }
    const now = Date.now();
    const { allowedAt, others } = await limitsFor(ctx, user, attemptId, now);
    const own = user.setupEmailAttempts?.find((attempt) => attempt.id === attemptId);
    const reserved = own !== undefined && "reservedUntil" in own && own.reservedUntil > now;
    if (allowedAt > now || !reserved) {
      await ctx.db.patch("users", userId, { setupEmailAttempts: others });
      return allowedAt > now ? refusal(allowedAt, now) : { status: "expired" };
    }
    const sentBy = now + FETCH_TIMEOUT_MS;
    await ctx.db.patch("users", userId, {
      setupEmailAttempts: [...others, { id: attemptId, sentBy }],
    });
    return { status: "ready", email: user.email, sentBy };
  },
});

// Ends an attempt: removes it and, when Resend accepted the email, records the
// send at the time of acceptance, however late this runs. Other attempts stay.
// It writes nothing once deletion has started, so it adds no row the purge has
// passed.
export const finishSend = internalMutation({
  args: {
    userId: v.id("users"),
    attemptId: v.string(),
    acceptedAt: v.union(v.null(), v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { userId, attemptId, acceptedAt }): Promise<null> => {
    const user = await ctx.db.get("users", userId);
    if (!isActive(user)) {
      return null;
    }
    await ctx.db.patch("users", userId, {
      setupEmailAttempts: user.setupEmailAttempts?.filter((attempt) => attempt.id !== attemptId),
    });
    if (acceptedAt !== null) {
      await ctx.db.insert("setupEmailSends", { userId, sentAt: acceptedAt });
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
// arguments and never creates an account. A failed send uses none of the limits.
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
    if (apiKey === null) {
      return { status: "unavailable" };
    }
    const userId: Id<"users"> = reserved.userId;
    const started: Infer<typeof dispatch> = await ctx.runMutation(identity.setupEmail.startSend, {
      userId,
      attemptId,
    });
    if (started.status === "rate_limited") {
      return started;
    }
    if (started.status === "expired") {
      return { status: "failed" };
    }
    const acceptedAt = await deliver(apiKey, started.email, started.sentBy);
    await ctx.runMutation(identity.setupEmail.finishSend, { userId, attemptId, acceptedAt });
    return acceptedAt === null ? { status: "failed" } : { status: "sent", email: started.email };
  },
});
