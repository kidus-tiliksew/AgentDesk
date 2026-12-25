// The phone a run tests on: an Android emulator or an iOS simulator that the
// run creates, and removes at its end.
export type Device = {
  // The id Maestro and the platform's tools know it by.
  id: () => string;
  // Creates and starts the phone, and waits until it is usable.
  boot: () => Promise<void>;
  install: (app: string) => Promise<void>;
  // Makes sure that the phone answers and reaches the private backend. Runs
  // before each Maestro run, because a busy phone can drop its connection.
  ready: () => Promise<void>;
  // Leaves the app as a new install finds it: no data and no saved sign-in.
  reset: () => Promise<void>;
  // The next three serve a flow's steps, so each ends well before a
  // stopped bridge stops its wait for a step (lib/bridge.ts).
  // The text on the phone's clipboard, or null where the system keeps it from
  // everything but the app in front, as Android does.
  clipboard: () => Promise<string | null>;
  // Takes that text away, where it can be read.
  clearClipboard: () => Promise<void>;
  // Presses the paste key, where the phone has one.
  paste: () => Promise<void>;
  // Writes the app's recent device log to a file.
  saveLog: (file: string) => Promise<void>;
  // Stops and removes everything `boot` made, however far it got.
  remove: () => Promise<void>;
};
