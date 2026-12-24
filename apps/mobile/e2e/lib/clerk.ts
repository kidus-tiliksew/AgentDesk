import { TIMEOUTS } from "./config.ts";
import { waitFor } from "./exec.ts";

// Checks that a test user is gone from Clerk (component-mobile-app §Simulator
// suite rule 7). The backend deletes the user; this only looks, with the
// development instance's secret key. After a failure it deletes a user that is
// still there, because the instance holds 100 users by default.

const API = "https://api.clerk.com/v1";

export type ClerkUsers = {
  // The user's id, or null when no user has the address.
  find: (email: string) => Promise<string | null>;
  // Waits until the user is gone, and reports whether it went.
  gone: (id: string) => Promise<boolean>;
  remove: (id: string) => Promise<void>;
};

export function clerkUsers(
  secretKey: string,
  request: typeof fetch = fetch,
  timeoutMs = TIMEOUTS.clerkDeletion,
  intervalMs = 2000,
): ClerkUsers {
  const call = (path: string, method = "GET") =>
    request(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(20_000),
    });
  return {
    async find(email) {
      const response = await call(`/users?email_address=${encodeURIComponent(email)}`);
      if (!response.ok) {
        throw new Error(`Clerk answered ${response.status} to a search for a test user`);
      }
      const users = (await response.json()) as { id: string }[];
      return users[0]?.id ?? null;
    },
    async gone(id) {
      try {
        return await waitFor(
          "Clerk's deletion",
          timeoutMs,
          async () =>
            (await call(`/users/${encodeURIComponent(id)}`)).status === 404 ? true : null,
          { intervalMs },
        );
      } catch {
        return false;
      }
    },
    async remove(id) {
      const response = await call(`/users/${encodeURIComponent(id)}`, "DELETE");
      if (!response.ok && response.status !== 404) {
        throw new Error(`Clerk answered ${response.status} to a deletion of a test user`);
      }
    },
  };
}
