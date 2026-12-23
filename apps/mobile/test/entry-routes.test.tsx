import { render } from "@testing-library/react-native";
import * as Linking from "expo-router/build/link/linking";
import { act, screen } from "expo-router/testing-library";
import type { ComponentType } from "react";
import { Platform } from "react-native";
import { decision } from "./data";
import { setQuery, signInAs, tap, tapResponse } from "./fakes";
import { findInbox } from "./render";

// Jest has no native ScriptURL. Supply the development-server metadata
// needed by metro-runtime in NODE_ENV=test; the real Release bundle uses
// the production branch instead. No network request is made.
jest.mock("react-native/Libraries/Core/Devtools/getDevServer", () => () => ({
  url: "http://metro.test:8081/",
  bundleLoadedFromServer: true,
}));

let mockRoot: ComponentType;
jest.mock("../src/notification-action-task", () => ({}));
jest.mock("expo-router/build/renderRootComponent", () => ({
  renderRootComponent: (root: ComponentType) => {
    mockRoot = root;
  },
}));
// Only Metro's generated context is substituted. The lazy root renders the
// real pinned Router App, Head provider, layouts, account gate and routes.
// Native URL delivery is represented by Router's linking adapter below.
jest.mock("expo-router/_ctx", () => ({
  ctx: require("expo-router/testing-library").getMockContext("./app"),
}));

beforeAll(() => {
  const runtime = global as typeof globalThis & { __DEV__: boolean };
  const original = runtime.__DEV__;
  const originalPlatform = Platform.OS;
  runtime.__DEV__ = false;
  Platform.OS = "ios";
  try {
    require("../index");
  } finally {
    runtime.__DEV__ = original;
    Platform.OS = originalPlatform;
  }
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Linking, "getInitialURL").mockReturnValue("agentdesk:///");
  setQuery("decisions/app:get", (args: { decisionId: string }) =>
    decision({ id: args.decisionId, title: `Decision ${args.decisionId}` }),
  );
});

afterEach(() => jest.restoreAllMocks());

function mountScene() {
  const Root = mockRoot;
  return render(<Root />);
}

test("the lazy Release root renders the real sign-in screen", async () => {
  mountScene();
  expect(await screen.findByLabelText("Email address")).toBeOnTheScreen();
});

test("a first scene after a headless start reads its cold URL through the stock Router App", async () => {
  signInAs("sess_a");
  jest.mocked(Linking.getInitialURL).mockReturnValue("agentdesk://decision/d_1");
  mountScene();
  expect(await screen.findByText("Decision d_1")).toBeOnTheScreen();
});

test("a body tap still routes after the lazy root mounts", async () => {
  signInAs("sess_a");
  mountScene();
  await findInbox();
  act(() => tap(tapResponse("n_2", { kind: "decision.created", decisionId: "d_2" })));
  expect(await screen.findByText("Decision d_2")).toBeOnTheScreen();
});
