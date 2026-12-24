/** @jest-environment node */
import { execFile } from "node:child_process";
import { resolve } from "node:path";

// component-mobile-app §Simulator suite rule 3: the suite's own build variable
// is the only thing that changes the resolved Expo configuration. The snapshot
// was recorded from the configuration before that variable existed, so a match
// proves that a build without it, such as a store build, is unchanged. A
// deliberate change to app.config.ts or to an Expo package updates the snapshot
// with `pnpm --filter @agentdesk/mobile test e2e-config -u`.

const project = resolve(__dirname, "..");

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// The configuration as `expo config --type introspect --json` prints it, with
// the checkout's own path replaced. Only the variables named here reach Expo,
// so a developer's EAS or Firebase variables cannot change the result.
function introspect(env: Record<string, string> = {}): Promise<{ [key: string]: Json }> {
  return new Promise((settle, fail) => {
    execFile(
      process.execPath,
      [resolve(project, "node_modules/expo/bin/cli"), "config", "--type", "introspect", "--json"],
      {
        cwd: project,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          CI: "1",
          EXPO_NO_DOTENV: "1",
          EXPO_NO_TELEMETRY: "1",
          ...env,
        } as unknown as NodeJS.ProcessEnv,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          fail(error);
        } else {
          settle(JSON.parse(stdout.replaceAll(project, "<project>")));
        }
      },
    );
  });
}

// Every path at which two JSON values differ, with both values.
function differences(a: Json | undefined, b: Json | undefined, path = ""): unknown[] {
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const left = a as Record<string, Json>;
    const right = b as Record<string, Json>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
      differences(left[key], right[key], `${path}/${key}`),
    );
  }
  return a === b ? [] : [{ path, without: a, with: b }];
}

test("without the suite's variable the resolved configuration is the store build's", async () => {
  const [unset, off, on] = await Promise.all([
    introspect(),
    introspect({ AGENTDESK_E2E_BUILD: "0" }),
    introspect({ AGENTDESK_E2E_BUILD: "1" }),
  ]);
  expect(unset).toMatchSnapshot();
  expect(off).toEqual(unset);
  // The suite's build allows HTTP to its local backend on Android, and changes
  // nothing else.
  expect(differences(unset, on)).toEqual([
    {
      path: "/plugins/5/1/android",
      without: undefined,
      with: { usesCleartextTraffic: true },
    },
    {
      path: "/_internal/modResults/android/manifest/manifest/application/0/$/android:usesCleartextTraffic",
      without: undefined,
      with: "true",
    },
  ]);
}, 120_000);
