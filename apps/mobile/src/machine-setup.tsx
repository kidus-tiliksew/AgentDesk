import { useAction } from "convex/react";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, Share, useWindowDimensions, View } from "react-native";
import { HARNESSES } from "../../../convex/identity/harnesses";
import { identity } from "../../../convex/identity/refs";
import { Button } from "./button";
import { INSTALL_COMMAND } from "./config";
import { haptic } from "./haptics";
import { makeStyles, radius, spacing } from "./theme";
import { AppText, type TextTone } from "./ui/text";

// The handoff from the phone to the computer (component-mobile-app §Screens,
// Machine setup guidance): the installer command, and Copy, Share, and Email
// me to get it there.

const names = HARNESSES.map((harness) => harness.name);
const HARNESS_LIST = `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;

export const SUPPORTED = `Works with ${HARNESS_LIST} on macOS and Linux.`;
export const SHARE_MESSAGE = `Set up AgentDesk on your computer.

1. Run this command in a terminal on macOS or Linux:

${INSTALL_COMMAND}

2. The installer connects ${HARNESS_LIST}, and shows a code.
3. In the AgentDesk app on your phone, open Settings, then Add machine, and enter the code.
4. Check the machine name, then tap Approve.`;

export const COPY_FAILURE = "Could not copy the command. Select it and copy it instead.";
export const SHARE_FAILURE = "Could not open share sheet. Copy the command instead.";
export const EMAIL_UNAVAILABLE =
  "Setup email is unavailable right now. Copy or share the command instead.";
export const EMAIL_FAILURE = "Could not send setup email. Try again.";

// The server's wait, in seconds up to a minute and in whole minutes above.
export function retryMessage(seconds: number) {
  const [count, unit] = seconds <= 60 ? [seconds, "second"] : [Math.ceil(seconds / 60), "minute"];
  return `Too many setup emails. Try again in ${count} ${unit}${count === 1 ? "" : "s"}.`;
}

const mono = Platform.select({ ios: "Menlo", default: "monospace" });

const useStyles = makeStyles((theme) => ({
  setup: { alignSelf: "stretch", gap: 12 },
  helper: { gap: 8, paddingHorizontal: spacing.screen, paddingTop: 32 },
  command: {
    backgroundColor: theme.fill,
    borderRadius: radius.small,
    fontFamily: mono,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  center: { textAlign: "center" },
  row: { flexDirection: "row", gap: 10 },
  stack: { gap: 10 },
}));

type Feedback = { message: string; tone: TextTone };

// The command with its actions. One line below them tells how the last action
// ended, and the next action clears it.
export function MachineSetup() {
  const styles = useStyles();
  // At large text sizes the pair stacks, so neither label is cut short.
  const stacked = useWindowDimensions().fontScale > 1.35;
  const sendSetupEmail = useAction(identity.setupEmail.sendSetupEmail);
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // Set synchronously, so a second press before the re-render sends nothing.
  const pending = useRef(false);
  // Cleared on unmount, so an email that settles later is not announced over
  // another screen.
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const clear = () => {
    setCopied(false);
    setFeedback(null);
  };

  // The line appears away from the pressed button, so it is read out too.
  const report = (message: string, tone: TextTone) => {
    setFeedback({ message, tone });
    AccessibilityInfo.announceForAccessibility(message);
  };

  const fail = (message: string) => {
    haptic.error();
    report(message, "red");
  };

  const copy = async () => {
    clear();
    let written = false;
    try {
      written = await Clipboard.setStringAsync(INSTALL_COMMAND);
    } catch {
      // Reported below, as a refused write is.
    }
    if (!mounted.current) {
      return;
    }
    if (!written) {
      fail(COPY_FAILURE);
      return;
    }
    setCopied(true);
    haptic.success();
    AccessibilityInfo.announceForAccessibility("Installer command copied");
  };

  const share = async () => {
    clear();
    try {
      // A dismissed share sheet resolves too, and needs no message.
      await Share.share({ message: SHARE_MESSAGE });
    } catch {
      if (mounted.current) {
        fail(SHARE_FAILURE);
      }
    }
  };

  const email = async () => {
    if (pending.current) {
      return;
    }
    pending.current = true;
    setSending(true);
    clear();
    try {
      const result = await sendSetupEmail({});
      if (!mounted.current) {
        return;
      }
      switch (result.status) {
        case "sent":
          haptic.success();
          report(`Sent setup instructions to ${result.email}`, "green");
          break;
        case "rate_limited":
          report(retryMessage(result.retryAfterSeconds), "secondary");
          break;
        case "unavailable":
          report(EMAIL_UNAVAILABLE, "secondary");
          break;
        default:
          fail(EMAIL_FAILURE);
      }
    } catch {
      if (mounted.current) {
        fail(EMAIL_FAILURE);
      }
    } finally {
      pending.current = false;
      if (mounted.current) {
        setSending(false);
      }
    }
  };

  return (
    <View style={styles.setup}>
      <AppText selectable variant="subhead" style={styles.command}>
        {INSTALL_COMMAND}
      </AppText>
      <AppText variant="footnote" tone="secondary" style={styles.center}>
        {SUPPORTED}
      </AppText>
      <View style={stacked ? styles.stack : styles.row}>
        <Button
          label={copied ? "Copied" : "Copy"}
          icon={copied ? "checkmark" : "copy-outline"}
          variant="tinted"
          grow={!stacked}
          onPress={() => void copy()}
        />
        <Button
          label="Share"
          icon="share-outline"
          variant="tinted"
          grow={!stacked}
          onPress={() => void share()}
        />
      </View>
      <Button
        label={sending ? "Sending..." : "Email me"}
        icon="mail-outline"
        variant="tinted"
        disabled={sending}
        onPress={() => void email()}
      />
      {feedback === null ? null : (
        <AppText variant="footnote" tone={feedback.tone} style={styles.center}>
          {feedback.message}
        </AppText>
      )}
    </View>
  );
}

// The same command and actions below code entry, for a person who opened it
// before they had a code.
export function MachineSetupHelper() {
  const styles = useStyles();
  return (
    <View style={styles.helper}>
      <AppText variant="headline" accessibilityRole="header" style={styles.center}>
        Need the installer?
      </AppText>
      <AppText variant="footnote" tone="secondary" style={styles.center}>
        Run this command in a terminal on your computer. It shows the code to enter here.
      </AppText>
      <MachineSetup />
    </View>
  );
}
