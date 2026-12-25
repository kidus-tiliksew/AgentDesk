import { join } from "node:path";
import { APP_ID, APP_SCHEME, IOS_DEVICE, TIMEOUTS } from "./config.ts";
import type { Device } from "./device.ts";
import { baseEnv, type RunOptions, run } from "./exec.ts";

// The iPhone: a new simulator of a pinned model and iOS version. It shares this
// machine's network, so 127.0.0.1 is already the private backend.

type Runtime = {
  identifier: string;
  version: string;
  isAvailable: boolean;
  supportedDeviceTypes: { name: string }[];
};
type Common = Pick<RunOptions, "redactor" | "signal"> & {
  logs: string;
  version: string;
  runId: string;
};

// The installed runtime of exactly this iOS version that can run the suite's
// iPhone, from `simctl list runtimes --json`, or null. Xcode can hold two
// runtimes of one version, one of them for a single other model.
export function findRuntime(list: string, version: string): string | null {
  const { runtimes } = JSON.parse(list) as { runtimes: Runtime[] };
  const found = runtimes.find(
    (runtime) =>
      runtime.isAvailable &&
      runtime.identifier.includes(".SimRuntime.iOS-") &&
      runtime.supportedDeviceTypes.some(({ name }) => name === IOS_DEVICE) &&
      runtime.version === version,
  );
  return found?.identifier ?? null;
}

// The ids of every simulator with a name, from `simctl list devices --json`.
export function findDevices(list: string, name: string): string[] {
  const { devices } = JSON.parse(list) as {
    devices: Record<string, { name: string; udid: string }[]>;
  };
  return Object.values(devices)
    .flat()
    .filter((device) => device.name === name)
    .map(({ udid }) => udid);
}

export function iosPhone(common: Common): Device {
  const { redactor, signal } = common;
  const env = baseEnv();
  const log = join(common.logs, "device.log");
  // No other simulator has this name.
  const name = `agentdesk-e2e-${common.runId}`;
  let creating = false;
  let udid: string | null = null;
  let app: string | null = null;
  const id = () => {
    if (udid === null) {
      throw new Error("The iPhone simulator does not exist yet");
    }
    return udid;
  };
  const simctl = (args: string[], timeoutMs = TIMEOUTS.deviceCommand, input?: string) =>
    run("xcrun", ["simctl", ...args], { env, log, redactor, timeoutMs, signal, input });
  // Cleanup runs after a stopped run too, so the run's signal does not stop it.
  const simctlAlways = (args: string[], timeoutMs = TIMEOUTS.evidence, file = log) =>
    run("xcrun", ["simctl", ...args], { env, log: file, redactor, timeoutMs });

  return {
    id,
    async boot() {
      const runtime = findRuntime(await simctl(["list", "runtimes", "--json"]), common.version);
      if (runtime === null) {
        throw new Error(
          `No iOS ${common.version} simulator runtime for an ${IOS_DEVICE} is installed.`,
        );
      }
      // A stop lets the creation finish, because a simulator that exists must
      // have a known id to be removed.
      creating = true;
      const created = await simctlAlways(
        ["create", name, IOS_DEVICE, runtime],
        TIMEOUTS.deviceCommand,
      );
      udid = created.trim().split("\n").at(-1) || null;
      signal?.throwIfAborted();
      await simctl(["bootstatus", id(), "-b"], TIMEOUTS.deviceBoot);
      // The simulator asks before it opens a link from outside, and a tapped push
      // never does. This records the person's yes in advance. Without it,
      // flows/steps/open-link.yaml answers the question.
      const approval = `com.apple.CoreSimulator.CoreSimulatorBridge-->${APP_SCHEME}`;
      await simctl(
        [
          ...["spawn", id(), "defaults", "write"],
          ...["com.apple.launchservices.schemeapproval", approval, APP_ID],
        ],
        TIMEOUTS.evidence,
      ).catch(() => undefined);
    },
    async install(path) {
      app = path;
      await simctl(["install", id(), path]);
    },
    ready: async () => undefined,
    // Uninstalling keeps the Keychain, which holds Clerk's session.
    async reset() {
      await simctl(["uninstall", id(), APP_ID]);
      await simctl(["keychain", id(), "reset"]);
      if (app !== null) {
        await simctl(["install", id(), app]);
      }
    },
    clipboard: () => simctl(["pbpaste", id()], TIMEOUTS.evidence),
    async clearClipboard() {
      await simctl(["pbcopy", id()], TIMEOUTS.evidence, "nothing");
    },
    paste: async () => undefined,
    async saveLog(file) {
      await simctlAlways(
        [
          ...["spawn", id(), "log", "show", "--last", "10m", "--style", "compact"],
          ...["--predicate", 'process == "AgentDesk" AND messageType >= 16'],
        ],
        TIMEOUTS.evidence,
        file,
      );
    },
    async remove() {
      let ids = udid === null ? [] : [udid];
      if (udid === null && creating) {
        // The creation failed or took too long, and can still have made one.
        ids = findDevices(await simctlAlways(["list", "devices", "--json"]), name);
      }
      for (const device of ids) {
        await simctlAlways(["shutdown", device]).catch(() => undefined);
        await simctlAlways(["delete", device]);
      }
    },
  };
}
