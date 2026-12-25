import { existsSync, mkdirSync } from "node:fs";
import { arch } from "node:os";
import { join } from "node:path";
import { portInUse } from "./backend.ts";
import { ANDROID_API, ANDROID_PROFILE, APP_ID, CONVEX_PORT, TIMEOUTS } from "./config.ts";
import type { Device } from "./device.ts";
import {
  baseEnv,
  type Env,
  Fatal,
  type RunOptions,
  run,
  type Service,
  start,
  waitFor,
} from "./exec.ts";

// The Android phone: a new virtual device in the run's own directory, so no
// developer's emulator is touched.

const ADB_SERVER_PORT = 5037;

// Android without Google's apps, which AgentDesk does not use. On their first
// start they keep a small machine so busy that the system stops other apps. The
// emulator runs the host's own instruction set.
export const ANDROID_ABI = arch() === "arm64" ? "arm64-v8a" : "x86_64";
export const ANDROID_IMAGE = `system-images;android-${ANDROID_API};default;${ANDROID_ABI}`;

export function androidTools(home: string) {
  return {
    adb: join(home, "platform-tools/adb"),
    emulator: join(home, "emulator/emulator"),
    avdmanager: join(home, "cmdline-tools/latest/bin/avdmanager"),
    image: join(home, ...ANDROID_IMAGE.split(";")),
  };
}

// The SDK's own adb comes first, for Maestro too.
export function androidEnv(avdHome?: string): Env {
  const env = baseEnv();
  env.PATH = `${join(env.ANDROID_HOME ?? "", "platform-tools")}:${env.PATH ?? ""}`;
  return avdHome === undefined ? env : { ...env, ANDROID_AVD_HOME: avdHome };
}

type Common = Pick<RunOptions, "redactor" | "signal"> & { logs: string; temp: string };

export function androidPhone(common: Common): Device {
  const { redactor, signal } = common;
  const avdHome = join(common.temp, "avd");
  const env = androidEnv(avdHome);
  const tools = androidTools(env.ANDROID_HOME ?? "");
  const log = join(common.logs, "device.log");
  const name = "agentdesk-e2e";
  let port = 0;
  let emulator: Service | null = null;
  let ownsAdbServer = false;
  // Once the run's emulator has stopped, another one can take its address, and
  // the suite clears app data and deletes accounts. So the address is given out
  // only while the run's own emulator runs.
  const id = () => {
    if (emulator === null || emulator.exited() !== null) {
      throw new Error("The run's Android emulator is not running");
    }
    return `emulator-${port}`;
  };
  // Both are async, so a stopped emulator rejects a command like any failure.
  const adb = async (args: string[], timeoutMs = TIMEOUTS.deviceCommand) =>
    run(tools.adb, ["-s", id(), ...args], { env, log, redactor, timeoutMs, signal });
  // Cleanup runs after a stopped run too, so the run's signal does not stop it.
  const adbAlways = async (args: string[], timeoutMs: number) =>
    run(tools.adb, ["-s", id(), ...args], { env, log, redactor, timeoutMs });

  return {
    id,
    async boot() {
      mkdirSync(avdHome, { recursive: true });
      await run(
        tools.avdmanager,
        ["create", "avd", "--name", name, "--package", ANDROID_IMAGE, "--device", ANDROID_PROFILE],
        // It asks whether to customize the hardware.
        { env, log, redactor, signal, timeoutMs: TIMEOUTS.deviceCommand, input: "no\n" },
      );
      // An emulator takes an even console port and the odd adb port above it.
      for (port = 5554; port <= 5584; port += 2) {
        if (!(await portInUse(port)) && !(await portInUse(port + 1))) {
          break;
        }
      }
      if (port > 5584) {
        throw new Error("Every Android emulator port from 5554 to 5585 is in use.");
      }
      // The emulator and the commands below start an adb server if none runs.
      ownsAdbServer = !(await portInUse(ADB_SERVER_PORT));
      const service = start(
        tools.emulator,
        [
          ["-avd", name],
          ["-port", String(port)],
          ["-gpu", "swiftshader_indirect"],
          ["-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-no-metrics"],
        ].flat(),
        { env, log: join(common.logs, "emulator.log"), redactor },
      );
      emulator = service;
      await waitFor(
        "The Android emulator",
        TIMEOUTS.deviceBoot,
        async () => {
          const exited = service.exited();
          if (exited !== null) {
            throw new Fatal(exited);
          }
          const booted = await adb(["shell", "getprop", "sys.boot_completed"], 15_000);
          return booted.trim() === "1" ? true : null;
        },
        { signal, intervalMs: 2000 },
      );
      for (const scale of ["window_animation", "transition_animation", "animator_duration"]) {
        await adb(["shell", "settings", "put", "global", `${scale}_scale`, "0"]);
      }
      // A slow first start can make one of the phone's own apps stop responding,
      // and the system's dialog about it would cover AgentDesk. AgentDesk's own
      // crash still fails a flow, because its screen goes.
      await adb(["shell", "settings", "put", "global", "hide_error_dialogs", "1"]);
    },
    async ready() {
      await adbAlways(["wait-for-device"], TIMEOUTS.evidence);
      // The phone's own 127.0.0.1 reaches the backend on this machine. A phone
      // that reconnects has lost this.
      const port = `tcp:${CONVEX_PORT}`;
      await adbAlways(["reverse", port, port], TIMEOUTS.evidence);
    },
    async install(app) {
      await adb(["install", "-r", app]);
    },
    async reset() {
      await adb(["shell", "pm", "clear", APP_ID]);
      await adb(["logcat", "-c"]);
    },
    clipboard: async () => null,
    clearClipboard: async () => undefined,
    async paste() {
      await adb(["shell", "input", "keyevent", "KEYCODE_PASTE"], TIMEOUTS.evidence);
    },
    async saveLog(file) {
      await run(
        tools.adb,
        [
          "-s",
          id(),
          "logcat",
          "-d",
          "-t",
          "3000",
          "ReactNative:V",
          "ReactNativeJS:V",
          "AndroidRuntime:E",
          "*:W",
        ],
        { env, log: file, redactor, timeoutMs: TIMEOUTS.evidence },
      );
    },
    async remove() {
      if (emulator !== null) {
        if (emulator.exited() === null) {
          await adbAlways(["reverse", "--remove-all"], TIMEOUTS.stop).catch(() => undefined);
          await adbAlways(["emu", "kill"], TIMEOUTS.stop).catch(() => undefined);
        }
        await emulator.stop();
      }
      if (ownsAdbServer && existsSync(tools.adb)) {
        await run(tools.adb, ["kill-server"], { env, log, redactor, timeoutMs: TIMEOUTS.stop });
      }
    },
  };
}
