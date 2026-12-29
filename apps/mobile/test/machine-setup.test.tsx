import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { AccessibilityInfo, Dimensions, Share, StyleSheet } from "react-native";
import type { SetupEmailResult } from "../../../convex/identity/setupEmail";
import { haptic } from "../src/haptics";
import { MachineSetup, retryMessage } from "../src/machine-setup";
import { clipboard, deferred, sendSetupEmail } from "./fakes";
import { expectMachineSetup, INSTALLER } from "./render";

// component-mobile-app §Screens, Machine setup guidance (req-mobile-app
// AC-9.3 to AC-9.5). The route tests cover where it appears.

jest.mock("../src/haptics", () => ({
  haptic: { success: jest.fn(), warning: jest.fn(), error: jest.fn(), selection: jest.fn() },
}));

const COPY_FAILED = "Could not copy the command. Select it and copy it instead.";
const SHARE_FAILED = "Could not open share sheet. Copy the command instead.";
const UNAVAILABLE = "Setup email is unavailable right now. Copy or share the command instead.";
const EMAIL_FAILED = "Could not send setup email. Try again.";
const SENT = "Sent setup instructions to a@example.com";

const sent: SetupEmailResult = { status: "sent", email: "a@example.com" };

let announce: jest.SpyInstance;
let share: jest.SpyInstance;

beforeEach(() => {
  jest.mocked(haptic.success).mockClear();
  jest.mocked(haptic.error).mockClear();
  announce = jest
    .spyOn(AccessibilityInfo, "announceForAccessibility")
    .mockClear()
    .mockImplementation(() => {});
  share = jest
    .spyOn(Share, "share")
    .mockReset()
    .mockResolvedValue({ action: Share.sharedAction, activityType: null });
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function press(name: string) {
  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name }));
  });
}

function expectFailure(message: string) {
  expect(screen.getByText(message)).toBeOnTheScreen();
  expect(announce).toHaveBeenLastCalledWith(message);
  expect(haptic.error).toHaveBeenCalledTimes(1);
  expect(haptic.success).not.toHaveBeenCalled();
}

test("shows the command, the harnesses, and the actions", () => {
  render(<MachineSetup />);

  expectMachineSetup();
});

test("Copy and Share stack at large text sizes", () => {
  const row = () => {
    let node = screen.getByRole("button", { name: "Copy" }).parent;
    while (node !== null && StyleSheet.flatten(node.props.style)?.gap !== 10) {
      node = node.parent;
    }
    return StyleSheet.flatten(node?.props.style);
  };
  const size = { width: 402, height: 874, scale: 3 };
  const window = jest.spyOn(Dimensions, "get").mockReturnValue({ ...size, fontScale: 1 });
  const view = render(<MachineSetup />);
  expect(row()).toMatchObject({ flexDirection: "row" });
  view.unmount();

  window.mockReturnValue({ ...size, fontScale: 2 });
  render(<MachineSetup />);
  expect(row()).not.toHaveProperty("flexDirection");
});

// req-mobile-app AC-9.3
describe("Copy", () => {
  test("writes the exact command and confirms it by sight, speech, and haptic", async () => {
    render(<MachineSetup />);

    await press("Copy");

    expect(clipboard.setStringAsync.mock.calls).toEqual([[INSTALLER]]);
    expect(screen.getByRole("button", { name: "Copied" })).toBeOnTheScreen();
    expect(announce.mock.calls).toEqual([["Installer command copied"]]);
    expect(haptic.success).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a rejected write", () => clipboard.setStringAsync.mockRejectedValueOnce(new Error("No"))],
    ["a refused write", () => clipboard.setStringAsync.mockResolvedValueOnce(false)],
  ])("%s shows the fallback, and a retry clears it", async (_case, script) => {
    script();
    render(<MachineSetup />);

    await press("Copy");

    expectFailure(COPY_FAILED);
    expect(screen.queryByText("Copied")).not.toBeOnTheScreen();

    await press("Copy");

    expect(screen.queryByText(COPY_FAILED)).not.toBeOnTheScreen();
    expect(screen.getByText("Copied")).toBeOnTheScreen();
  });
});

// req-mobile-app AC-9.4
describe("Share", () => {
  test("shares the command and the setup steps, and nothing about the account", async () => {
    render(<MachineSetup />);

    await press("Share");

    expect(share).toHaveBeenCalledTimes(1);
    const content = share.mock.calls[0]?.[0];
    expect(Object.keys(content)).toEqual(["message"]);
    expect(content.message.split("\n")).toContain(INSTALLER);
    expect(content.message).toContain("Claude Code, Codex, Cursor, and Antigravity");
    expect(content.message).toContain("open Settings, then Add machine, and enter the code");
    expect(content.message).toContain("tap Approve");
    expect(content.message).not.toContain("@");
  });

  test("a dismissed sheet says nothing", async () => {
    share.mockResolvedValueOnce({ action: Share.dismissedAction });
    render(<MachineSetup />);

    await press("Share");

    expect(screen.queryByText(SHARE_FAILED)).not.toBeOnTheScreen();
    expect(announce).not.toHaveBeenCalled();
    expect(haptic.error).not.toHaveBeenCalled();
  });

  test("a failed sheet points to Copy", async () => {
    share.mockRejectedValueOnce(new Error("No activity"));
    render(<MachineSetup />);

    await press("Share");

    expectFailure(SHARE_FAILED);
  });
});

// req-mobile-app AC-9.5
describe("Email me", () => {
  test("sends once while it runs, then names the address the server returned", async () => {
    const send = deferred<SetupEmailResult>();
    sendSetupEmail.mockReturnValueOnce(send.promise);
    render(<MachineSetup />);
    const button = screen.getByRole("button", { name: "Email me" });

    // Both presses arrive before the button renders disabled.
    act(() => {
      button.props.onClick?.({ stopPropagation() {} });
      button.props.onClick?.({ stopPropagation() {} });
    });

    expect(sendSetupEmail.mock.calls).toEqual([[{}]]);
    expect(screen.getByRole("button", { name: "Sending..." })).toBeDisabled();
    expect(announce).not.toHaveBeenCalled();

    await act(async () => send.resolve(sent));

    expect(screen.getByText(SENT)).toBeOnTheScreen();
    expect(announce.mock.calls).toEqual([[SENT]]);
    expect(haptic.success).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Email me" })).toBeEnabled();
  });

  test.each([
    ["the cooldown", 42, "Too many setup emails. Try again in 42 seconds."],
    ["the hourly limit", 2700, "Too many setup emails. Try again in 45 minutes."],
  ])("%s shows when to try again", async (_case, retryAfterSeconds, message) => {
    sendSetupEmail.mockResolvedValueOnce({ status: "rate_limited", retryAfterSeconds });
    render(<MachineSetup />);

    await press("Email me");

    expect(screen.getByText(message)).toBeOnTheScreen();
    expect(announce).toHaveBeenLastCalledWith(message);
    expect(haptic.success).not.toHaveBeenCalled();
  });

  test.each([
    [1, "1 second"],
    [60, "60 seconds"],
    [61, "2 minutes"],
    [3600, "60 minutes"],
  ])("a wait of %d seconds reads %s, never less than the wait", (seconds, text) => {
    expect(retryMessage(seconds)).toBe(`Too many setup emails. Try again in ${text}.`);
  });

  test("an unavailable service points to Copy and Share", async () => {
    sendSetupEmail.mockResolvedValueOnce({ status: "unavailable" });
    render(<MachineSetup />);

    await press("Email me");

    expect(screen.getByText(UNAVAILABLE)).toBeOnTheScreen();
    expect(announce).toHaveBeenLastCalledWith(UNAVAILABLE);
    expect(haptic.success).not.toHaveBeenCalled();
  });

  test.each([
    ["a failed send", () => sendSetupEmail.mockResolvedValueOnce({ status: "failed" })],
    ["a rejected call", () => sendSetupEmail.mockRejectedValueOnce(new Error("Network"))],
  ])("%s shows a failure, and a retry clears it", async (_case, script) => {
    script();
    render(<MachineSetup />);

    await press("Email me");
    expectFailure(EMAIL_FAILED);

    const retry = deferred<SetupEmailResult>();
    sendSetupEmail.mockReturnValueOnce(retry.promise);
    await press("Email me");
    expect(screen.queryByText(EMAIL_FAILED)).not.toBeOnTheScreen();

    await act(async () => retry.resolve(sent));
    expect(sendSetupEmail).toHaveBeenCalledTimes(2);
    expect(screen.getByText(SENT)).toBeOnTheScreen();
  });

  test("a result that arrives after the guidance closed says nothing", async () => {
    const send = deferred<SetupEmailResult>();
    sendSetupEmail.mockReturnValueOnce(send.promise);
    render(<MachineSetup />);
    await press("Email me");
    screen.unmount();

    await act(async () => send.resolve(sent));

    expect(announce).not.toHaveBeenCalled();
    expect(haptic.success).not.toHaveBeenCalled();
  });
});
