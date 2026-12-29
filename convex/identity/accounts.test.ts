import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { modules } from "../lib/test.modules";
import schema from "../schema";
import { identity } from "./refs";

const asUserA = { subject: "user_a", email: "a@example.com" };
const unauthenticated = { data: { code: "unauthenticated" } };

// Fake timers keep the scheduled welcome email from running, and the blank key
// keeps it offline when a developer's shell has one.
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("RESEND_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("ensureAccount", () => {
  // req-accounts-and-connections AC-2.1
  test("creates one row on the first call and returns the same row on later calls", async () => {
    const t = convexTest(schema, modules).withIdentity(asUserA);

    const first = await t.mutation(identity.accounts.ensureAccount, {});
    const second = await t.mutation(identity.accounts.ensureAccount, {});

    expect(first).toMatchObject({ clerkUserId: "user_a", email: "a@example.com" });
    expect(second).toEqual(first);
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(1);
  });

  test("refuses a user whose deletingAt is set without inserting a row", async () => {
    const t = convexTest(schema, modules).withIdentity(asUserA);
    await t.run((ctx) =>
      ctx.db.insert("users", { clerkUserId: "user_a", email: "a@example.com", deletingAt: 1 }),
    );

    await expect(t.mutation(identity.accounts.ensureAccount, {})).rejects.toMatchObject(
      unauthenticated,
    );
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(1);
  });

  test("leaves the private setup email attempts out of the result", async () => {
    const t = convexTest(schema, modules).withIdentity(asUserA);
    await t.run((ctx) =>
      ctx.db.insert("users", {
        clerkUserId: "user_a",
        email: "a@example.com",
        setupEmailAttempts: [{ id: "attempt", reservedUntil: 1 }],
      }),
    );

    const account = await t.mutation(identity.accounts.ensureAccount, {});

    expect(Object.keys(account).sort()).toEqual(["_creationTime", "_id", "clerkUserId", "email"]);
  });

  test("refuses a call without an identity", async () => {
    const t = convexTest(schema, modules);

    await expect(t.mutation(identity.accounts.ensureAccount, {})).rejects.toMatchObject(
      unauthenticated,
    );
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
  });

  test("refuses an identity with no email without inserting a row", async () => {
    const t = convexTest(schema, modules).withIdentity({ subject: "user_a" });

    await expect(t.mutation(identity.accounts.ensureAccount, {})).rejects.toMatchObject(
      unauthenticated,
    );
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
  });
});
