import { getFunctionName } from "convex/server";
import * as Linking from "expo-linking";
import { type Href, router } from "expo-router";
import { act, fireEvent, screen, waitFor } from "expo-router/testing-library";
import { agent, decision } from "./data";
import { queryCalls, setQuery, signInAs } from "./fakes";
import {
  findInbox,
  findLargeTitle,
  pressTab,
  queryLargeTitle,
  renderApp,
  selectedTab,
} from "./render";

// component-mobile-app §Screens: each tab has its own list. These tests open a
// tab at one of its other screens and check that back reaches the tab's list,
// whether or not the tab was open before.

const listPending = "decisions/app:listPending";
const liveAgents = "agents/app:liveAgents";
const history = "decisions/app:searchHistory";
// Mutations that History and Add machine bind as they open. No test calls them.
const bound = ["decisions/app:remove", "identity/deviceRequests:lookupDeviceRequest"];

type ConvexReactMock = {
  useMutation: (reference: unknown) => unknown;
  usePaginatedQuery?: unknown;
};

const urlListeners = new Set<Linking.URLListener>();

beforeEach(() => {
  jest.spyOn(Linking, "addEventListener").mockImplementation((_type, listener) => {
    urlListeners.add(listener);
    return { remove: () => urlListeners.delete(listener) } as never;
  });
  setQuery(listPending, []);
  setQuery(liveAgents, []);
  setQuery("identity/connections:listConnections", []);
  setQuery("identity/installKeys:listInstallKeys", []);
  setQuery("decisions/app:get", (args: { decisionId: string }) =>
    decision({ id: args.decisionId }),
  );
  setQuery("agents/app:get", (args: { agentSessionId: string }) => ({
    agent: agent({ id: args.agentSessionId }),
    history: [],
    pending_decisions: [],
  }));
  setQuery("notifications/digests:get", (args: { digestId: string }) => ({
    id: args.digestId,
    sent_at: "2026-10-12T09:00:00.000Z",
    pending_decisions: [],
    events: [],
  }));
  // The shared Convex mock has no usePaginatedQuery. This one returns no rows
  // and records the read, so a test can tell whether History started.
  const convexReact = jest.requireMock<ConvexReactMock>("convex/react");
  convexReact.usePaginatedQuery = () => {
    queryCalls.push({ name: history, args: {} });
    return { results: [], status: "Exhausted", isLoading: false, loadMore: () => {} };
  };
  const sharedUseMutation = convexReact.useMutation;
  jest
    .spyOn(convexReact, "useMutation")
    .mockImplementation((reference: unknown) =>
      bound.includes(getFunctionName(reference as never))
        ? jest.fn()
        : sharedUseMutation(reference),
    );
  signInAs("sess_a");
});

afterEach(() => {
  jest.restoreAllMocks();
  delete jest.requireMock<ConvexReactMock>("convex/react").usePaginatedQuery;
});

const links = [["/decision/d_1"], ["/agent/a_1"], ["/digest/g_1"]];

function queried(name: string) {
  return queryCalls.some((call) => call.name === name);
}

// Starts the app at a URL. The tab bar appears once the account is ready.
async function openAt(url: string, tab: string) {
  renderApp(url);
  await waitFor(() => expect(selectedTab()).toBe(tab));
}

async function push(href: string) {
  act(() => router.push(href as Href));
  await waitFor(() => expect(screen).toHavePathname(href));
}

// Opens a link in the running app, as the system does through expo-linking.
async function openLink(path: string, pathname = path) {
  act(() => {
    for (const listener of urlListeners) {
      listener({ url: `agentdesk://${path}` });
    }
  });
  await waitFor(() => expect(screen).toHavePathname(pathname));
}

// Goes back once to the tab's list, then leaves the tab and returns to it.
async function expectBackToList(tab: "Inbox" | "History", other: string) {
  act(() => router.back());
  expect(await findLargeTitle(tab)).toBeOnTheScreen();
  expect(selectedTab()).toBe(tab);

  pressTab(other);
  await waitFor(() => expect(selectedTab()).toBe(other));
  pressTab(tab);
  expect(await findLargeTitle(tab)).toBeOnTheScreen();
}

describe("a link that starts the app", () => {
  test.each(links)("to %s has the inbox under it", async (link) => {
    await openAt(link, "Inbox");

    expect(screen).toHavePathname(link);
    await expectBackToList("Inbox", "Settings");
  });

  test.each(links)("to %s in the History tab has history under it", async (link) => {
    await openAt(`/(settled)${link}`, "History");

    expect(screen).toHavePathname(link);
    await expectBackToList("History", "Settings");
  });
});

describe("a link opened while the app shows another tab", () => {
  test.each(links)("to %s has the inbox under it", async (link) => {
    await openAt("/settings", "Settings");
    expect(queried(liveAgents)).toBe(false);

    await openLink(link);

    expect(selectedTab()).toBe("Inbox");
    await expectBackToList("Inbox", "Settings");
  });

  test.each(links)("to %s in the History tab has history under it", async (link) => {
    await openAt("/", "Inbox");
    expect(queried(history)).toBe(false);

    await openLink(`/(settled)${link}`, link);

    expect(selectedTab()).toBe("History");
    await expectBackToList("History", "Inbox");
  });
});

describe("a screen pushed inside the app", () => {
  test("from the inbox to an open Settings tab keeps that tab's screens under it", async () => {
    await openAt("/", "Inbox");
    pressTab("Settings");
    await findLargeTitle("Settings");
    await push("/settings/account");
    pressTab("Inbox");
    await findInbox();

    fireEvent.press(screen.getByRole("button", { name: "Enter installer code" }));
    await waitFor(() => expect(screen).toHavePathname("/settings/add-machine"));

    act(() => router.back());
    await waitFor(() => expect(screen).toHavePathname("/settings/account"));
    act(() => router.back());
    expect(await findLargeTitle("Settings")).toBeOnTheScreen();
  });

  test("on the same tab goes back to the screen that opened it", async () => {
    await openAt("/", "Inbox");
    await push("/decision/d_1");
    await push("/agent/a_1");

    act(() => router.back());
    await waitFor(() => expect(screen).toHavePathname("/decision/d_1"));
    act(() => router.back());
    expect(await findInbox()).toBeOnTheScreen();
  });
});

test("a tab's list starts its queries only when the person first opens the tab", async () => {
  await openAt("/settings", "Settings");
  expect(queried(liveAgents)).toBe(false);
  expect(queried(history)).toBe(false);
  expect(queryLargeTitle("Inbox")).toBeNull();

  pressTab("Inbox");
  await findInbox();
  expect(queried(liveAgents)).toBe(true);
  expect(queried(history)).toBe(false);

  pressTab("History");
  await findLargeTitle("History");
  expect(queried(history)).toBe(true);
});
