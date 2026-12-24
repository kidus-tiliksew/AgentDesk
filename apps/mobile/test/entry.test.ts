import type { ComponentType, ReactElement } from "react";

const mockEvents: string[] = [];
let mockRoot: (() => ReactElement) | undefined;
const mockRouterApp = () => null;

jest.mock("../src/notification-action-task", () => {
  mockEvents.push("listener");
  // Model an action continuation queued by the listener's launch-response
  // read. It must get a turn without evaluating the UI graph first.
  Promise.resolve().then(() => mockEvents.push("answer continuation"));
  return {};
});
jest.mock("@expo/metro-runtime", () => {
  mockEvents.push("runtime");
  return {};
});
jest.mock("expo-router/build/renderRootComponent", () => ({
  renderRootComponent: (root: ComponentType) => {
    mockEvents.push("register");
    mockRoot = root as () => ReactElement;
  },
}));
jest.mock("expo-router/build/qualified-entry", () => {
  mockEvents.push("router UI");
  return { App: mockRouterApp };
});
jest.mock("expo-router/entry", () => {
  mockEvents.push("stock entry");
  return {};
});

async function start(platform: "ios" | "android" | "web", development: boolean, run: () => void) {
  await jest.isolateModulesAsync(async () => {
    const { Platform } = require("react-native");
    const originalPlatform = Platform.OS;
    const originalDev = __DEV__;
    Platform.OS = platform;
    (global as typeof globalThis & { __DEV__: boolean }).__DEV__ = development;
    try {
      require("../index");
      await Promise.resolve();
      run();
    } finally {
      Platform.OS = originalPlatform;
      (global as typeof globalThis & { __DEV__: boolean }).__DEV__ = originalDev;
    }
  });
}

beforeEach(() => {
  mockEvents.length = 0;
  mockRoot = undefined;
});

test("Release iOS registers one lazy root and lets headless actions run without Router UI", async () => {
  await start("ios", false, () => {
    expect(mockEvents).toEqual(["listener", "runtime", "register", "answer continuation"]);
    expect(mockRoot).toBeDefined();
    // A native scene mounting the registered root, not an AppState change
    // or timer, is what loads the stock Router App.
    const element = (mockRoot as () => { type: unknown })();
    expect(element.type).toBe(mockRouterApp);
    expect(mockEvents).toEqual([
      "listener",
      "runtime",
      "register",
      "answer continuation",
      "router UI",
    ]);
    expect((mockRoot as () => { type: unknown })().type).toBe(mockRouterApp);
    expect(mockEvents.filter((event) => event === "router UI")).toHaveLength(1);
    expect(mockEvents.filter((event) => event === "register")).toHaveLength(1);
  });
});

test.each([
  ["ios", true],
  ["android", false],
  ["android", true],
  ["web", false],
] as const)(
  "%s development=%s retains the stock entry after the listener",
  async (platform, dev) => {
    await start(platform, dev, () => {
      expect(mockEvents).toEqual(["listener", "stock entry", "answer continuation"]);
      expect(mockRoot).toBeUndefined();
    });
  },
);
