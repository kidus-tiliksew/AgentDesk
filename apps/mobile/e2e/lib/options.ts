import { CLERK_PUBLISHABLE_KEY, IOS_RUNTIME, MIN_XCODE, XCODE } from "./config.ts";
import type { Variables } from "./exec.ts";

// The command's arguments and environment. Everything here is checked before
// the suite starts or writes anything.

export type Platform = "android" | "ios";
export const FLOW_NAMES = [
  "signup",
  "signin",
  "pair",
  "machines",
  "keys",
  "answers",
  "inbox",
  "outcomes",
  "agent-digest",
  "history",
  "rules",
  "notifications",
] as const;
export type FlowName = (typeof FLOW_NAMES)[number];

export const USAGE = `Usage: apps/mobile/e2e/run <android|ios> [${FLOW_NAMES.join("|")} ...]`;

export type Options = {
  platform: Platform;
  flows: FlowName[];
  clerkPublishableKey: string;
  // The instance's Frontend API origin, which issues its session tokens.
  clerkIssuer: string;
  clerkSecretKey: string | null;
  xcode: string;
  iosRuntime: string;
};

// A mistake in how the suite was called or set up. Its message says what to do.
export class UsageError extends Error {}

export function parseArguments(args: string[]): { platform: Platform; flows: FlowName[] } {
  const [platform, ...names] = args;
  if (platform !== "android" && platform !== "ios") {
    throw new UsageError(USAGE);
  }
  for (const name of names) {
    if (!(FLOW_NAMES as readonly string[]).includes(name)) {
      throw new UsageError(`Unknown flow "${name}".\n${USAGE}`);
    }
  }
  // Each flow once, in the suite's order.
  const flows = FLOW_NAMES.filter((name) => names.length === 0 || names.includes(name));
  return { platform, flows };
}

// A Clerk publishable key is `pk_test_` or `pk_live_` and the instance's host
// with a trailing `$`, in base64. Production keys are refused (rule 2), and so
// is a host that is not a Clerk development instance.
export function clerkIssuer(publishableKey: string): string {
  if (publishableKey.startsWith("pk_live_")) {
    throw new UsageError(
      "The Clerk publishable key is a production key (pk_live_). Use a development instance's pk_test_ key.",
    );
  }
  const host = publishableKey.startsWith("pk_test_")
    ? Buffer.from(publishableKey.slice("pk_test_".length), "base64").toString("utf8")
    : "";
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.clerk\.accounts\.dev\$$/.test(host)) {
    throw new UsageError("The Clerk publishable key is not a development instance's pk_test_ key.");
  }
  return `https://${host.slice(0, -1)}`;
}

export function clerkSecretKey(value: string | undefined): string | null {
  const key = value?.trim() ?? "";
  if (key === "") {
    return null;
  }
  // The message never repeats the value.
  if (key.startsWith("sk_live_")) {
    throw new UsageError(
      "CLERK_E2E_SECRET_KEY is a production key (sk_live_). Use the development instance's sk_test_ key.",
    );
  }
  if (!/^sk_test_[A-Za-z0-9]+$/.test(key)) {
    throw new UsageError("CLERK_E2E_SECRET_KEY is not a development instance's sk_test_ key.");
  }
  return key;
}

// An Apple version from the environment, or the suite's pin.
function appleVersion(env: Variables, name: string, pin: string): string {
  const version = env[name]?.trim() || pin;
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new UsageError(`${name} must be an exact version such as ${pin}.`);
  }
  return version;
}

export function readOptions(args: string[], env: Variables): Options {
  const { platform, flows } = parseArguments(args);
  const clerkPublishableKey = env.CLERK_E2E_PUBLISHABLE_KEY?.trim() || CLERK_PUBLISHABLE_KEY;
  const xcode = appleVersion(env, "E2E_XCODE", XCODE);
  if (Number.parseInt(xcode, 10) < MIN_XCODE) {
    throw new UsageError(
      `E2E_XCODE must be ${MIN_XCODE}.0 or later. Older versions cannot build the app.`,
    );
  }
  return {
    platform,
    flows,
    clerkPublishableKey,
    clerkIssuer: clerkIssuer(clerkPublishableKey),
    clerkSecretKey: clerkSecretKey(env.CLERK_E2E_SECRET_KEY),
    xcode,
    iosRuntime: appleVersion(env, "E2E_IOS_RUNTIME", IOS_RUNTIME),
  };
}
