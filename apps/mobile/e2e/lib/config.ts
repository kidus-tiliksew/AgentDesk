// The simulator suite's fixed choices (component-mobile-app §Simulator suite).

export const APP_ID = "sh.kidus.agentdesk";
// The scheme of the app's own links (app.config.ts).
export const APP_SCHEME = "agentdesk";

// The private backend's loopback ports. The app's bundle holds CONVEX_URL, and
// apps/gateway/wrangler.toml points the gateway at the Convex site port.
export const CONVEX_PORT = 3210;
export const CONVEX_SITE_PORT = 3211;
export const GATEWAY_PORT = 8787;
// The app reaches the deployment through CONVEX_PORT, which the suite forwards
// to this port, so that a flow can take the app offline.
export const CONVEX_DIRECT_PORT = 3310;
export const CONVEX_URL = `http://127.0.0.1:${CONVEX_PORT}`;
export const CONVEX_SITE_URL = `http://127.0.0.1:${CONVEX_SITE_PORT}`;
export const GATEWAY_URL = `http://127.0.0.1:${GATEWAY_PORT}`;

// The publishable key of AgentDesk's Clerk development instance, which is in
// test mode. A publishable key is public: every app build embeds one.
export const CLERK_PUBLISHABLE_KEY = "pk_test_Z2VudWluZS1jaWNhZGEtNjgyOC5jbGVyay5hY2NvdW50cy5kZXYk";

// The Android phone: an API level the app supports, on a Pixel profile.
export const ANDROID_API = 35;
export const ANDROID_PROFILE = "pixel_6";
// The exact Xcode and iOS versions, so another installed version stops the run
// instead of changing the test. E2E_XCODE and E2E_IOS_RUNTIME name others.
export const XCODE = "27.2";
export const IOS_RUNTIME = "27.2";
// The oldest Xcode that builds the app (component-mobile-app §Stack).
export const MIN_XCODE = 27;
export const IOS_DEVICE = "iPhone 17";
export const MAESTRO_MAJOR = 2;

// A flow that fails in the app runs once more with a new account. The report
// names every flow that needed it. An answer that reads back wrong is never
// retried.
export const MAX_ATTEMPTS = 2;

const MINUTE = 60_000;
export const TIMEOUTS = {
  install: 15 * MINUTE,
  prebuild: 5 * MINUTE,
  pods: 20 * MINUTE,
  build: 75 * MINUTE,
  convexCommand: 3 * MINUTE,
  backendReady: 3 * MINUTE,
  deviceBoot: 15 * MINUTE,
  deviceCommand: 5 * MINUTE,
  // The longest flows took nine minutes on a slow Mac.
  flow: 15 * MINUTE,
  // How long Maestro may be silent after it has lost the phone. It can hang then.
  lostPhone: MINUTE,
  // One act of the agent's half that a flow file waits for.
  step: 90_000,
  // How long the agent waits for an answer after the app has sent the last one.
  answer: 30_000,
  // The backend first asks Clerk one minute after the deletion, and again a
  // minute after a failure.
  clerkDeletion: 3 * MINUTE,
  evidence: MINUTE,
  stop: 10_000,
};
