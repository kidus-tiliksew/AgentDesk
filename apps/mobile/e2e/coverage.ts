import type { FlowName } from "./lib/options.ts";

// What the simulator suite covers (component-mobile-app §Simulator suite rule
// 1): every route file under apps/mobile/app, and every action, refusal, and
// outcome that a person can cause there. test/e2e-coverage.test.ts fails when a
// route file has no row, or when a row names no check of its flow. Whoever adds
// or changes an action adds its row and its check in the same change.

// A row names either the flow and the check that exercises the action, or the
// reason that no simulator can. `check` is the label of a command in
// flows/<flow>.yaml or in a step file that it runs.
export type Coverage = { route: string; action: string } & (
  | { flow: FlowName; check: string }
  | { limitation: string }
);

const ROOT = "_layout.tsx";
const AUTH = "(auth)/_layout.tsx";
const SIGN_IN = "(auth)/sign-in.tsx";
const APP = "(app)/_layout.tsx";
const TABS = "(app)/(tabs)/_layout.tsx";
const INBOX = "(app)/(tabs)/(inbox)/index.tsx";
const HISTORY = "(app)/(tabs)/(settled)/history.tsx";
const FEED = "(app)/(tabs)/(inbox,settled)/_layout.tsx";
const DECISION = "(app)/(tabs)/(inbox,settled)/decision/[id].tsx";
const AGENT = "(app)/(tabs)/(inbox,settled)/agent/[id].tsx";
const DIGEST = "(app)/(tabs)/(inbox,settled)/digest/[id].tsx";
const SETTINGS_STACK = "(app)/(tabs)/settings/_layout.tsx";
const SETTINGS = "(app)/(tabs)/settings/index.tsx";
const NOTIFICATIONS = "(app)/(tabs)/settings/notifications.tsx";
const RULES = "(app)/(tabs)/settings/rules.tsx";
const RULE = "(app)/(tabs)/settings/rule/[id].tsx";
const CONNECTIONS = "(app)/(tabs)/settings/connections.tsx";
const ADD_MACHINE = "(app)/(tabs)/settings/add-machine.tsx";
const INSTALL_KEYS = "(app)/(tabs)/settings/install-keys.tsx";
const ACCOUNT = "(app)/(tabs)/settings/account.tsx";

// Each limitation says what a simulator lacks. A missing check is not one.
const PUSH =
  "Expo gives push tokens only to physical phones, so no notification reaches a simulator. The checks on physical phones cover it.";
const SECOND_PHONE =
  "It needs a second phone that is signed in to the same account and acts first. A run has one phone, and no agent or public API can do it.";
const NEVER_FAILS =
  "The Convex client waits and reconnects when the backend is out of reach, so the screen keeps loading and no person can cause this failure. Jest covers it.";

const SHARE_SHEET =
  "The share sheet belongs to the phone and differs between platforms and versions, so no check can read it. The flows check that the button shows, and Jest covers what it shares.";
const NO_EMAIL =
  "The private backend has no email key, so it sends no setup email and never counts one toward the limits. Jest covers it.";

const covered = (route: string, flow: FlowName, rows: Record<string, string>): Coverage[] =>
  Object.entries(rows).map(([action, check]) => ({ route, action, flow, check }));
const impossible = (route: string, rows: Record<string, string>): Coverage[] =>
  Object.entries(rows).map(([action, limitation]) => ({ route, action, limitation }));

export const COVERAGE: Coverage[] = [
  // The root layout: the deletion and push sessions above every route.
  ...covered(ROOT, "signin", {
    "Open the app signed out": "sign-in: privacy policy",
    "Delete the account while the backend is out of reach": "account: failed deletion",
  }),
  ...covered(ROOT, "signup", { "Delete the account": "account: delete" }),
  ...impossible(ROOT, {
    "Allow or refuse notifications after the explanation": PUSH,
    "Open a decision, an agent, or a digest from its notification": PUSH,
    "Answer from a notification's buttons, also on the lock screen": PUSH,
    "Retry the sign-out after a deletion that the backend finished":
      "The sign-out must fail after the backend deleted the account. The suite cannot make Clerk, a shared service, refuse one call.",
  }),

  // The redirects between the signed-out and the signed-in routes.
  ...covered(AUTH, "signin", { "Leave sign-in when the session starts": "sign-in: new account" }),
  ...covered(APP, "signin", {
    "Return to sign-in when the session ends": "account: sign out",
    "Wait for the backend to accept the session": "gate: waits for the backend",
    "Learn that the backend is out of reach": "gate: backend out of reach",
    "Sign out while the backend is out of reach": "gate: sign out",
  }),
  ...impossible(APP, { "Try again when the account could not be set up": NEVER_FAILS }),

  ...covered(SIGN_IN, "signin", {
    "Open the privacy policy": "sign-in: privacy policy",
    "Continue without an address": "sign-in: empty address",
    "Continue with an invalid address": "sign-in: invalid address",
    "Use a different email": "sign-in: change the address",
    "Verify without a code": "sign-in: empty code",
    "Sign up with a code": "sign-in: new account",
    "Return with a code": "sign-in: returning account",
    "Enter a wrong code": "sign-in: wrong code",
    "Wait before another code": "sign-in: resend waits",
    "Send a new code": "sign-in: new code",
  }),
  ...covered(SIGN_IN, "signup", { "Read that the account is being deleted": "account: delete" }),
  ...impossible(SIGN_IN, {
    "Start sign-up again after Clerk leaves it incomplete":
      "Clerk leaves a sign-up incomplete only when its instance asks for more than an address. The suite cannot change the shared development instance's settings.",
    "Enter a code that Clerk has expired":
      "Clerk's test codes do not expire within a run, and Clerk is a shared service whose clock the suite cannot move. The screen handles it as it does a wrong code.",
  }),

  ...covered(TABS, "inbox", {
    "Change tabs": "inbox: leave during undo",
    "See the pending count on the Inbox tab": "tabs: pending count",
  }),
  ...covered(FEED, "outcomes", {
    "Go back through pushed screens": "decision: back through the chain",
  }),
  ...covered(FEED, "history", { "Go back to the tab that opened a screen": "history: back" }),

  ...covered(INBOX, "inbox", {
    "Enter an installer code from the empty inbox": "inbox: enter installer code",
    "See that nothing waits": "inbox: nothing waits",
    "Read the decisions in order": "inbox: order",
    "Read a decision's facts": "inbox: decision facts",
    "Read an agent's facts": "inbox: agent facts",
    "Show more decisions": "inbox: show more",
    "Filter by a topic and its children": "inbox: filter by topic",
    "Filter to a topic without agents": "inbox: filter without agents",
    "Filter to a topic without decisions": "inbox: filter without decisions",
    "Lose the filter with its topic": "inbox: filter resets",
    "Return to all topics": "inbox: all topics",
    "Undo an answer": "inbox: undo",
    "Reject from a card": "inbox: reject from a card",
    "Leave the inbox while Undo shows": "inbox: leave during undo",
    "See a new decision arrive": "inbox: live creation",
    "See a cancelled decision go": "inbox: live cancellation",
    "Open an agent": "inbox: open an agent",
    "Open a decision": "inbox: open a decision",
    "See everything settle": "inbox: everything settles",
    "See the last machine go": "inbox: no machine",
    "Read how to set up a machine": "inbox: setup guidance",
    "Copy the installer command": "inbox: copy the installer command",
    "Email the setup instructions without an email service": "inbox: setup email unavailable",
  }),
  ...covered(INBOX, "answers", { "Approve from a card": "inbox: approve from a card" }),
  ...covered(INBOX, "outcomes", {
    "Answer from a card after the decision settled elsewhere": "inbox: settled first",
  }),
  ...covered(INBOX, "keys", {
    "See an agent go when its machine goes quiet": "inbox: idle agent leaves",
    "See an agent go when its key disconnects it": "inbox: disconnected agent leaves",
  }),
  ...impossible(INBOX, {
    "Try again when the inbox could not load": NEVER_FAILS,
    "Share the setup instructions": SHARE_SHEET,
    "Email the setup instructions, or ask again too soon": NO_EMAIL,
  }),

  ...covered(DECISION, "answers", {
    "Read a Markdown body": "decision: Markdown body",
    "Open a named link in the body": "decision: open a named link",
    "Open a bare address in the body": "decision: open a bare address",
    "Find the recommendation chosen": "decision: preselected recommendation",
    "Choose another option": "decision: choose an option",
    "Add a note": "decision: note",
    "Send without a choice": "decision: nothing to send",
    "Choose several options": "decision: choose several options",
    "Write an answer instead of an option": "decision: write another answer",
    "Write an answer": "decision: write an answer",
    Reject: "decision: reject",
    "Accept a recommended option": "decision: accept a recommended option",
    "Accept a recommended text": "decision: accept a recommended text",
    "Clear a recommended option": "decision: clear a recommended option",
  }),
  ...covered(DECISION, "outcomes", {
    Approve: "decision: approve",
    "Read the priority, deadline, default, topic, and body": "decision: details",
    "See that it is urgent": "decision: urgent",
    "Open the parent": "decision: open the parent",
    "Open a follow-up": "decision: open a follow-up",
    "Open the agent": "decision: open the agent",
    "Watch the deadline": "decision: countdown",
    "See the default applied at the deadline": "decision: default applied",
    "See the agent cancel it": "decision: cancelled while open",
    "See an answer given in chat": "decision: answered in chat while open",
    "Send an answer while offline": "decision: sending",
    "Send an answer after it settled elsewhere": "decision: settled first",
    "Leave the stored answer as it is": "decision: no stored answer changed",
    "Open a decision that does not exist": "decision: not found",
  }),
  ...covered(DECISION, "history", {
    "Read one that expired without an answer": "history: open a decision",
    "Read that its parent was deleted": "decision: parent unavailable",
  }),
  ...covered(DECISION, "keys", {
    "Read that the agent's machine disconnected": "decision: machine disconnected",
  }),
  ...impossible(DECISION, {
    "Try again when the decision, its agent, or its parent could not load": NEVER_FAILS,
    "Retry an answer that could not be sent": NEVER_FAILS,
  }),

  ...covered(AGENT, "agent-digest", {
    "Read the status and its pending count": "agent: status",
    "Read the earlier statuses": "agent: history",
    "See a status change": "agent: live status",
    "See the agent go stale": "agent: stale",
    "Open the agent's link": "agent: open link",
    "Open a pending decision": "agent: open a decision",
    "Undo an answer": "agent: undo",
    "Answer from a card": "agent: answer from a card",
    "Open an agent that does not exist": "agent: not found",
  }),
  ...impossible(AGENT, { "Try again when the agent could not load": NEVER_FAILS }),

  ...covered(DIGEST, "agent-digest", {
    "Open it by its link": "digest: open by its link",
    "Read its counts": "digest: counts",
    "Open a pending decision": "digest: open a decision",
    "Answer from a card": "digest: answer from a card",
    "Open an event's decision": "digest: open an event's decision",
    "Open an event's agent": "digest: open an event's agent",
    "See a decision settle": "digest: live outcome",
    "Open a settled decision": "digest: open a settled decision",
    "See that an event's agent is gone": "digest: agent is gone",
    "See that an event's decision is gone": "digest: decision is gone",
    "Open a digest that does not exist": "digest: not found",
  }),
  ...impossible(DIGEST, { "Try again when the digest could not load": NEVER_FAILS }),

  ...covered(HISTORY, "history", {
    "Open it before anything settled": "history: empty",
    "Read each outcome": "history: rows",
    "Search a title": "history: search a title",
    "Search a body": "history: search a body",
    "Search an answer": "history: search an answer",
    "Search a note": "history: search a note",
    "Clear the search": "history: clear the search",
    "Find nothing": "history: no matches",
    "Search within a state": "history: search with a state",
    "Filter by Expired": "history: expired",
    "Filter by Cancelled": "history: cancelled",
    "Show all states": "history: all states",
    "Filter by a listed topic": "history: filter by topic",
    "Type a topic": "history: type a topic",
    "Type a topic that is not valid": "history: invalid topic",
    "Show all topics": "history: all topics",
    "Filter by a topic while the keyboard is open": "history: topic while the keyboard is open",
    "Load more": "history: load more",
    "Open a decision": "history: open a decision",
    "Swipe a row": "history: swipe a row",
    "Cancel a deletion": "history: cancel a deletion",
    "Delete a decision": "history: delete",
  }),
  ...impossible(HISTORY, {
    "Try again when the history could not load": NEVER_FAILS,
    "Delete a decision that is already gone or pending again": SECOND_PHONE,
    "Try a failed deletion again": NEVER_FAILS,
  }),

  ...covered(SETTINGS_STACK, "inbox", {
    "Reach the settings after the inbox opened one of their screens":
      "settings: list after the installer code",
  }),
  ...covered(SETTINGS_STACK, "rules", {
    "Close the rule sheet": "rule: discard",
    "Return from a rule to the list": "rule: create",
  }),
  ...covered(SETTINGS, "signin", {
    "Open the privacy policy": "settings: privacy policy",
    "Read the app version": "settings: version",
    "Open Account": "settings: open account",
  }),
  ...covered(SETTINGS, "notifications", { "Open Notifications": "settings: open notifications" }),
  ...covered(SETTINGS, "rules", { "Open Rules": "rules: empty" }),
  ...covered(SETTINGS, "keys", { "Open Connections": "connections: empty" }),
  ...covered(SETTINGS, "machines", { "Open Add machine": "settings: open add machine" }),

  ...covered(NOTIFICATIONS, "notifications", {
    "Set up push again": "notifications: retry push",
    "Turn on quiet hours": "notifications: overnight",
    "Save equal quiet hours": "notifications: equal times",
    "Save a stale threshold outside its limits": "notifications: threshold limits",
    "Search for a time zone that is not listed": "time zone: no match",
    "Search for a time zone": "time zone: search",
    "Close the time zones without a choice": "time zone: cancel",
    "Type a time zone that does not exist": "time zone: no such zone",
    "Type a time zone": "time zone: type a zone",
    "Choose a time zone": "time zone: choose a zone",
    "Go on with an edit instead of leaving": "notifications: keep editing",
    "Save every field and return": "notifications: save",
    "Leave without saving": "notifications: discard",
    "Save quiet hours turned off": "notifications: save quiet hours off",
  }),
  ...impossible(NOTIFICATIONS, {
    "Open the system settings after refusing notifications": PUSH,
    "Try again when the settings could not load or save": NEVER_FAILS,
  }),

  ...covered(RULES, "rules", {
    "Open it without a rule": "rules: empty",
    "Read what happens without a rule": "rules: defaults",
    "Open a rule": "rules: open a rule",
    "Mute a topic and its children": "rules: mute",
    "Still see a muted decision": "rules: muted decision shows",
  }),
  ...impossible(RULES, { "Try again when the rules could not load": NEVER_FAILS }),
  ...covered(RULE, "rules", {
    "Save a rule that matches nothing": "rule: nothing to match",
    "Save a topic that is not valid": "rule: invalid topic",
    "Set the topic": "rule: topic",
    "Choose an event": "rule: event",
    "Choose a priority": "rule: priority",
    "Choose an agent": "rule: agent",
    "Choose an action": "rule: action",
    "Read that a rule never matches": "rule: never matches",
    "Create a rule": "rule: create",
    "Go on with an edit instead of cancelling it": "rule: keep editing",
    "Discard an edit": "rule: discard",
    "Edit a rule": "rule: edit",
    "Cancel a deletion": "rule: cancel a deletion",
    "Delete a rule": "rule: delete",
    "Open a rule that does not exist": "rule: not found",
  }),
  ...impossible(RULE, {
    "Save a rule that was deleted elsewhere": SECOND_PHONE,
    "Try again when the rule could not load, save, or be deleted": NEVER_FAILS,
  }),

  ...covered(CONNECTIONS, "pair", {
    "Add the first machine from the empty list": "connections: add the first machine",
  }),
  ...covered(CONNECTIONS, "keys", {
    "Open it without a machine": "connections: empty",
    "Read how to set up a machine": "connections: setup guidance",
    "Copy the installer command": "connections: copy the installer command",
    "Email the setup instructions without an email service": "connections: setup email unavailable",
    "Open the install keys": "connections: open install keys",
    "Read which key made a connection": "connections: via a key",
    "See an idle connection go": "connections: idle connection leaves",
  }),
  ...covered(CONNECTIONS, "machines", {
    "Read the harnesses and the Mac": "connections: list",
    "Add a machine": "connections: add machine",
    "Cancel a revocation": "connections: cancel a revocation",
    "Swipe a row": "connections: swipe a row",
    "Revoke a connection": "connections: revoke",
  }),
  ...impossible(CONNECTIONS, {
    "Try again when the connections or keys could not load": NEVER_FAILS,
    "Try a failed revocation again": NEVER_FAILS,
    "Share the setup instructions": SHARE_SHEET,
    "Email the setup instructions, or ask again too soon": NO_EMAIL,
  }),

  ...covered(ADD_MACHINE, "pair", { "Approve one harness": "add machine: approve" }),
  ...covered(ADD_MACHINE, "machines", {
    "Read how to set up a machine": "add machine: setup helper",
    "Copy the installer command": "add machine: copy the installer command",
    "Email the setup instructions without an email service": "add machine: setup email unavailable",
    "See the setup helper go with a found request": "add machine: setup helper hides",
    "See the setup helper return with another code": "add machine: setup helper returns",
    "Enter a code that is too short": "add machine: code too short",
    "Enter an unknown code": "add machine: unknown code",
    "Correct the code": "add machine: correct the code",
    "Use another code": "add machine: use another code",
    "Decline a request": "add machine: decline",
    "Enter an expired code": "add machine: expired code",
    "Approve AgentDesk for Mac": "add machine: approve a Mac",
    "Approve several harnesses": "add machine: approve several harnesses",
    "Enter another code after an outcome": "add machine: enter another code",
    "Finish with Done": "add machine: done",
    "Enter a code after five wrong ones": "add machine: locked",
    "Enter a code after the lock ends": "add machine: lock ends",
  }),
  ...impossible(ADD_MACHINE, {
    "Try a failed lookup, approval, or refusal again": NEVER_FAILS,
    "Share the setup instructions": SHARE_SHEET,
    "Email the setup instructions, or ask again too soon": NO_EMAIL,
  }),

  ...covered(INSTALL_KEYS, "keys", {
    "Create with values outside the limits": "install keys: field limits",
    "Choose and clear harnesses": "install keys: choose harnesses",
    "Create a persistent key": "install keys: create a persistent key",
    "Copy the secret": "install keys: copy",
    "Dismiss the secret": "install keys: secret shown once",
    "Leave while the secret shows": "install keys: leaving hides the secret",
    "Connect machines within a key's limits": "install keys: enroll within the limits",
    "Read a key's facts": "install keys: list",
    "Create an ephemeral key": "install keys: create an ephemeral key",
    "Read an ephemeral key's facts": "install keys: ephemeral key",
    "Read that a key expired": "install keys: expired key",
    "Close the revoke panel": "install keys: close the revoke panel",
    "Cancel a revocation": "install keys: cancel a revocation",
    "Revoke a key and keep its machines": "install keys: revoke only the key",
    "Revoke a key and disconnect its machines": "install keys: revoke with connections",
  }),
  ...impossible(INSTALL_KEYS, {
    "Try again when the keys could not load, be created, or be revoked": NEVER_FAILS,
    "Read that the secret could not be copied":
      "The system clipboard does not refuse text on a simulator, and the suite cannot make it.",
  }),

  ...covered(ACCOUNT, "signin", {
    "Read this device's push status": "account: push status",
    "Try notifications again": "account: retry push",
    "Cancel a sign-out": "account: cancel sign-out",
    "Sign out": "account: sign out",
    "Cancel a deletion": "account: cancel deletion",
    "Read that the deletion failed": "account: failed deletion",
    "Try the deletion again": "account: retry deletion",
  }),
  ...covered(ACCOUNT, "signup", { "Delete the account": "account: delete" }),
  ...impossible(ACCOUNT, {
    "Turn on notifications after Not now": PUSH,
    "Try a sign-out again after the device could not be unregistered": PUSH,
  }),
];
