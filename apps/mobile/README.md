# @agentdesk/mobile

The AgentDesk Expo app (`component-mobile-app`). This guide takes a fresh checkout to the inbox on an iOS simulator or an Android emulator, as a development build against your own Clerk instance and Convex dev deployment. The iOS requirements below were observed on a first run on 2026-10-12, and the Android requirements on a first run on 2026-10-21.

## 1. Toolchain

### Both platforms

- **Node 22.** The root `package.json` requires `>=22 <23`. Run `pnpm install` from the repository root.

Never edit `ios/` or `android/`. Both are generated, git-ignored output.

### iOS

- **Xcode 27 or later.** Xcode 26.1.1 (Swift 6.2.1) cannot build the native modules:
  - `expo-modules-jsi` fails with `'weak' must be a mutable variable` on its `weak let` declarations, and with C++ interop errors such as `cannot be annotated with either SWIFT_RETURNS_RETAINED or SWIFT_RETURNS_UNRETAINED` in `RuntimeScheduler.h`.
  - `clerk-ios` fails the same way.

  Xcode 27.0 (Swift 6.4) builds the app.
- **Simulator.** Xcode 27 ships no standalone Simulator app. Install an iOS simulator runtime from Xcode's settings. From `apps/mobile`, `npx expo run:ios` boots the simulator and opens the app.

The iOS deployment target is 17.0, the minimum `@clerk/expo`'s native module supports. `app.config.ts` sets it through the `@clerk/expo` config plugin, so every prebuild and EAS build gets it.

**Scene life cycle.** iOS 27 stops an app built with Xcode 27 at launch unless the app adopts the `UIScene` life cycle. The crash log names `___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption_block_invoke`. The `expo-build-properties` setting `ios.enableSceneSupport: true` in `app.config.ts` gives the generated project a scene manifest with Expo's scene delegate, `EXExpoAppSceneDelegate`. It also moves React Native startup from `AppDelegate.swift` to that delegate. An `ios/` directory generated before this setting still crashes. From `apps/mobile`, regenerate it:

```sh
npx expo prebuild --platform ios --clean
```

A notification button pressed while the app is not running can launch it with no scene. In a Release build, the `notification-action-background` module then starts React Native without a window, so JavaScript can answer the press within the background time iOS grants. A Debug development build does not start it (section 5).

### Android

An Android build needs no Xcode.

- **JDK 17 or later.**
- **Android SDK.** Install it, for example through Android Studio, and set `ANDROID_HOME` to its installation directory.
- **Emulator.** Install an Android emulator system image and create an Android Virtual Device (AVD) from it, for example in Android Studio's Device Manager.

The emulator image's API level is separate from the app's own API levels. The app takes the levels Expo SDK 57 ships: minimum API 24, and target and compile API 36. `app.config.ts` overrides none of them. The 2026-10-21 first run used an API 35 emulator image.

## 2. Clerk instance

These settings apply to both platforms.

In the Clerk dashboard for the instance whose publishable key the app uses:

1. **Turn passwords off, or make them optional.** The app collects only an email address and the emailed code. If a password is required, sign-up stays at `missing_requirements` after the code verifies, and the app offers to start sign-up again.
2. **Activate the Convex integration.** It adds `aud: "convex"` to the session token. `ConvexProviderWithClerk` then sends the session token itself instead of requesting a `convex` JWT template.
3. **Add an `email` claim to the session token.** Under Sessions, customize the session token with:

   ```json
   { "email": "{{user.primary_email_address}}" }
   ```

   The backend creates the account from the token's email and refuses a token without one. The app then ends the Clerk session and returns to sign-in.

## 3. Convex deployment

This deployment serves both platforms.

Run these from the repository root:

1. Select a dev deployment with `npx convex dev`. It writes `CONVEX_DEPLOYMENT` to the git-ignored `.env.local`. If the first push stops because `CLERK_JWT_ISSUER_DOMAIN` is not set, stop it and continue with the next step.
2. Set the Clerk instance's issuer, the Frontend API URL shown in the Clerk dashboard:

   ```sh
   npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-instance>.clerk.accounts.dev
   ```

3. Push the functions before the first sign-in by running `npx convex dev`, or `pnpm dev`, which runs it. Against a deployment without the functions, the app shows "The AgentDesk backend did not accept this sign-in."

## 4. App build

From `apps/mobile`:

1. Copy `.env.example` to `.env` and replace the placeholders with your Convex deployment URL and your Clerk publishable key.
2. Build and run a development build.

   On an iOS simulator:

   ```sh
   npx expo run:ios
   ```

   On an Android emulator, boot the AVD first, for example from Android Studio's Device Manager or with `"$ANDROID_HOME/emulator/emulator" -avd <your-avd-name>`, then run:

   ```sh
   npx expo run:android
   ```

Expo Go cannot load this app. It depends on `expo-dev-client` and Clerk's native module, which only a development build contains. After the first build, `npx expo start` serves JavaScript changes to the installed development build on either platform.

### Android build output

Keep the build output visible. On the 2026-10-21 first run, `npx expo run:android` piped through a log filter showed no progress, so the build could not be told apart from a stalled one. Run the command with its output unfiltered.

After `npx expo run:android` has generated `android/`, you can diagnose the native build on its own. From `apps/mobile/android`, with the output unfiltered:

```sh
./gradlew app:assembleDebug
```

This assembles the debug APK only. It neither installs nor launches the app; `npx expo run:android` does both. The generated `android/` directory stays git-ignored, and you never edit it.

### Android emulator cannot resolve host names

This note applies to the emulator only. It does not apply to a physical phone, and it does not fix every reason the app stays on "Loading".

The app stays on "Loading" while Clerk cannot load. Missing DNS in the emulator is one cause; a wrong publishable key or an unreachable network are others. Before you apply the workaround, confirm that the emulator cannot resolve host names: a web page opened in the emulator's browser fails with a "name not resolved" error. Do not change the Clerk setup to diagnose this.

On the 2026-10-21 first run, the Mac's VPN supplied the DNS resolvers, the emulator resolved no host names, and Clerk never loaded. To restart the emulator with public resolvers:

1. Stop the affected emulator.
2. Restart its existing AVD from a terminal, and keep the command's output visible:

   ```sh
   "$ANDROID_HOME/emulator/emulator" -avd <your-avd-name> -dns-server 8.8.8.8,1.1.1.1
   ```

   Replace `<your-avd-name>` with the AVD's name. `"$ANDROID_HOME/emulator/emulator" -list-avds` prints the names.
3. Open the installed development build again.

## 5. Notification actions

Pushed approve-or-reject decisions and single-choice decisions with two or three options carry buttons that answer without opening the app (`component-mobile-app` §Notifications). The app entry `index.ts` loads `src/notification-action-task.ts` before registering the screen root. That module installs the response listener and reads the launch response before registering the categories `decision-approve-reject`, `decision-choice-2`, and `decision-choice-3` one at a time (the native category manager performs a read-then-write). On Android it also defines the notification task.

Release iOS retains `@expo/metro-runtime` (at the SDK 57 version) for the stock entry's native polyfills, then registers a lazy root using the same `renderRootComponent` helper as the pinned Expo Router entry. It evaluates Router's stock `App` from `expo-router/build/qualified-entry` only when a scene actually renders that root. The route context, Head provider, layouts, account gate, splash handling, and native host/scene reuse are retained; no timer or app-state event loads the UI during a no-scene launch. Debug, Android and web retain `expo-router/entry`. Both Router entry exports are internal SDK integration points: recheck them on an upgrade, and keep the entry and route regression tests. The action handler imports its answer formatter without screen dependencies and loads Clerk and the HTTP client only for a valid action, after adopting its background window.

This defers JavaScript UI evaluation, not Expo's native module registration. Expo still eagerly constructs its linked native module definitions, including Router's link-preview views. Slow Swift protocol-conformance scans there can still consume the background window before JavaScript runs. Do not treat an import regression test or a quiet simulator timing as a guarantee against that timeout.

Native configuration and its limits:

- **Android.** `expo-task-manager` runs the notification task `agentdesk-notification-action` when a button is pressed while the app is in the background or not running. The package's config plugin only adds the iOS `fetch` background mode, which nothing here uses, so `app.config.ts` does not list it. Prebuild still applies it on its own, as one of Expo's automatic plugins for installed packages, so the generated iOS `Info.plist` declares `fetch`. Android has no authentication option for a notification action.
- **iOS.** The notification task never receives a button press on iOS, because expo-notifications 57 runs it only when a push is received. The response listener and the launch response remain active. The action-only memory mirror below supplements both, through the same handler. The local Expo module `modules/notification-action-background` registers with expo-notifications' `NotificationCenterManager` at launch. It begins a `UIApplication` background task for each AgentDesk button press before expo-notifications completes the response. Under the scene life cycle (section 1), a press while the app is not running can launch it with no scene, and Expo's scene delegate starts React Native only when a scene connects. So for each AgentDesk button press the module also starts the React host of the app delegate's factory, with no window, when no host runs yet. JavaScript then loads the response listener and reads the launch response. The host-start helper records each AgentDesk button press as expo-notifications delivers it. It starts once every recorded press is queued, or once a press has waited about one second. This ordering alone is not delivery proof: a second delegate snapshot can omit the emitter and append its response after emitter registration. Even when both responses reach the emitter before JS subscribes, its single launch-response slot retains only the last one. The memory mirror preserves the admitted action responses across both gaps, without consuming or replaying Expo's queue. On a Mac, `modules/notification-action-background/native-check/run.sh` checks this order against the installed expo-notifications source. A scene that connects later reuses that host. A Debug build with the Expo dev launcher skips this start, because the dev launcher chooses the bundle and starts React Native only when a scene connects. So in a Debug development build, a button pressed while the app is not running sends no answer if no scene connects. A Release build starts the host, so JavaScript can answer within the background time iOS grants. The JavaScript ends that task once the answer, the dismissal, or the outcome notification has settled, and iOS ends it on expiry. iOS grants about 30 seconds and guarantees no duration. When the window expires before the answer is sent, the app sends nothing and posts "Could not answer. Open AgentDesk to try again." if JavaScript is still running. If iOS suspends the app first, the press can end with no notification at all. Every iOS action requires Face ID or the passcode on a locked iPhone. No `remote-notification` background mode is configured, because receiving a push in the background is not how a button press reaches the app.
- Expo autolinking finds the local module in `modules/`. `npx expo prebuild --platform ios` adds its pod, `NotificationActionBackground`, to the generated project. `ios/` and `android/` stay generated and git-ignored. A build without the module gets no protected background time. On iOS it also starts no React host for a press while the app is not running, so such a press sends no answer when no scene connects.

### iOS action replay

`PendingActionResponses.swift` captures only a nonempty request id, an exact one of the seven category/action pairs, `decision.created`, and a decision id of 1–128 ASCII letters, digits, underscore or hyphen. Remote data uses the `body` dictionary and local data uses `userInfo`, matching the pinned Expo serializer. It reconstructs the existing response shape from these fields only. It retains no notification text, entire payload, token, disk record or analytics event.

The main actor serializes capture, window creation, subscription, reads and acceptance. The FIFO holds at most **32 distinct request/action keys**, including offered but unacknowledged responses. Repeats share one sequence and original window. On overflow it preserves admitted work, skips the newest mirror and logs a payload-free capacity warning; normal Expo delivery remains active. A pending record pins the original window's terminal state against pruning. An expired replay cannot begin a new window; a finished replay is discarded. Accepted-key history is bounded to 64 and prevents a duplicate from creating an orphan window after its old window is pruned. These bounds are not a cross-restart exactly-once guarantee.

At module scope, before Router and independently of category registration, JS attaches expiry and availability listeners, then atomically subscribes and reads the pending batch. Availability signals carry a generation, not a second response delivery. One drain owner retains a dirty flag across subscription, reads and acknowledgments. It hands each record immediately to `handleNotificationResponse` and the **same `ResponseRegistry`**, without waiting for another press's authentication or network result. Only after synchronous registry ownership or duplicate joining does it accept the sequence and release the native payload/pin. Unaccepted records survive consumer reconnection. Stale generations cannot accept or detach a newer subscription. Teardown removes listeners; a bridge error stops replay rather than spinning. A missing or older native module leaves the original Expo paths working.

Live, launch and mirrored copies join one in-flight owner through settlement. The registry bounds completed history to 64 without evicting active work. The original Clerk singleton, account/session checks, action-scoped HTTP client, mutation, dismissal and local outcomes remain. Mirror adoption reads the original window by id and never creates one; a missing window is conservatively expired. Expiry before send permits no mutation and at most one generic failure while JS runs. An already sent mutation is neither retried nor rolled back. Denied background time retains the existing unprotected behavior. Suspension, process death, capacity overflow and the pre-JavaScript native stall can still prevent an answer.

### Simulator run before each store build

Before you build for a store, you need a run of the **Mobile simulators** workflow that passed on both platforms at the exact commit to build. A weekly run or a run on demand counts ([when it runs](#when-the-workflow-runs)). A cancelled run, or a run in which only one platform passed, does not count.

1. In the clean checkout that you will build, print the commit. `git status --short` must print nothing.

   ```sh
   git status --short
   git rev-parse HEAD
   ```

2. Look for a run of that commit.

   ```sh
   gh run list --workflow mobile-simulators.yml --commit "$(git rev-parse HEAD)"
   ```

3. If no run of that commit passed, start one on a pushed branch or tag that points to the commit. A run takes more than two hours. Then do step 2 again to get its ID.

   ```sh
   gh workflow run mobile-simulators.yml --ref <branch-or-tag>
   ```

4. Show the result and the commit of the run.

   ```sh
   gh run view <run-id> --json headSha,conclusion,jobs,url \
     --jq '.url, .headSha, .conclusion, (.jobs[] | "\(.name): \(.conclusion)")'
   ```

   `headSha` must equal the commit from step 1. The run, `android`, and `ios` must each say `success`. The name of a branch is not enough, because the branch can move after the run starts.

This run does not replace the device check below.

### Device check before each store release

Jest covers the JavaScript with fakes and cannot show native timing. An emulator, a simulator, and the Jest suite do not replace these checks. Before each store release, the operator checks the following on one physical iPhone and one Android phone, on a development or release build with EAS push credentials. On the iPhone, check the presses with the app not running (step 2) on a Release build, such as a `production` EAS build or `npx expo run:ios --configuration Release --device`, because a Debug development build does not answer them (the **iOS** item above).

On Android, the `default` channel's private lock-screen visibility leaves it to the phone's own lock-screen setting whether a locked phone shows a notification's text and buttons (DEC-17(6)). Run every step on the locked Android phone twice, once with each lock-screen setting. Device makers label the settings differently; pick the one with each meaning:

- **Hide sensitive content.** A locked phone shows only the app name, with no decision text and no buttons, until it is unlocked.
- **Show all content.** A locked phone shows the text and the buttons, and a press answers without unlock and without bringing the app forward.

Android offers no unlock requirement for a notification action. Android fixes a channel's lock-screen visibility when the app first creates the channel, so an install that created the channel with other settings can disagree with this list. Report such a mismatch; do not change native configuration to hide it.

1. Each button of each category: Approve and Reject, Option 1 and 2, and Option 1 to 3. Each press answers the decision and removes the notification.
   - Locked Android, hide sensitive content: no decision text and no buttons until unlock. After unlock, each press answers the decision and removes the notification.
   - Locked Android, show all content: the text and every button of the category show on the lock screen. Each press answers the decision and removes the notification without unlock.
2. Presses with the app in the background and with the app not running.
   - Locked Android, hide sensitive content: in both app states, the buttons stay hidden until unlock, and a press after unlock answers.
   - Locked Android, show all content: in both app states, a press on the lock screen answers without unlock and without opening the app.
3. On a locked iPhone, a press asks for Face ID or the passcode before anything is sent.
   - Locked Android, hide sensitive content: no button shows until unlock, so nothing can be pressed on the lock screen.
   - Locked Android, show all content: a press answers with no unlock. The device does not authenticate this answer; that is the expected Android behavior, not a failure.
4. A decision answered elsewhere first, a decision that expired with and without a default, and a cancelled decision. Each posts its outcome notification.
   - Locked Android, hide sensitive content: repeat each case, pressing a button after unlock. Each press posts the matching outcome notification. While the phone is locked, that notification shows only the app name.
   - Locked Android, show all content: repeat each case, pressing a button on the lock screen. Each press posts the matching outcome notification.
5. A slow or offline network, and a press left until the window expires. The app posts "Could not answer. Open AgentDesk to try again." or nothing, and never a false success.
   - Locked Android, hide sensitive content: repeat the slow network, the offline network, and the delayed press, pressing a button after unlock. Each ends with "Could not answer. Open AgentDesk to try again." or no notification, and never a false success.
   - Locked Android, show all content: repeat the same cases, pressing a button on the lock screen. Each ends with the same message or no notification, and never a false success.
   - The window that expires is the iOS background-time window. Android gives a press no such protected window, so on Android the delayed press checks only that no false success appears.
6. A tap on the notification body still opens the decision.
   - Locked Android, hide sensitive content: the notification shows no decision text. A body tap goes through the phone's unlock flow and then opens the decision.
   - Locked Android, show all content: a body tap opens the decision through the phone's normal unlock flow. Only a button press answers without unlock; a body tap answers nothing.
7. After signing out, a press on a notification delivered before the sign-out posts "Sign in to AgentDesk to answer" and answers nothing.
   - Locked Android, hide sensitive content: unlock, then press the button. The app posts "Sign in to AgentDesk to answer" and answers nothing. While the phone is locked, that notification shows only the app name.
   - Locked Android, show all content: press the button on the lock screen. The app posts "Sign in to AgentDesk to answer" and answers nothing.

## Tests

`pnpm test` in this directory runs the Jest suite. The root `pnpm check` runs it after typechecking, linting, and the Vitest suites.

## Simulator suite

The simulator suite taps through a Release build of the app on an Android emulator or an iOS simulator (`component-mobile-app` §Simulator suite). A script plays the coding agent through the gateway at the same time. No pull request check runs it.

### When the workflow runs

On GitHub, the **Mobile simulators** workflow (`.github/workflows/mobile-simulators.yml`) runs every flow on both platforms. It starts in two ways:

- **Once a week**, on Monday at 04:17 UTC, on `main`. GitHub can start it later than that. The run needs the repository secret `CLERK_E2E_SECRET_KEY`. Without it, both jobs fail before they build, and the error names the secret.
- **On demand**, for the branch or tag that you choose: `gh workflow run mobile-simulators.yml --ref <branch-or-tag>`. Without the secret, the run continues, and its report names each test user that it leaves in Clerk.

A pull request, a push to `main`, or a release tag never starts it, and a release does not wait for it. A weekly run can therefore find a fault that a release already contains. A store build does need a passed run, as [Simulator run before each store build](#simulator-run-before-each-store-build) describes.

### Run it yourself

From the repository root:

```sh
# All flows
apps/mobile/e2e/run android
apps/mobile/e2e/run ios

# One flow, or several
apps/mobile/e2e/run android pair
apps/mobile/e2e/run ios answers
```

| Flow | What passes it |
| --- | --- |
| `signup` | A new address signs up with a code and reaches the empty inbox. |
| `signin` | The person signs out and returns to the same account, after a wrong code and a new one. The app says when the backend is out of reach. |
| `pair` | The app approves an installer code and lists the connection. The agent script collects the connection and calls `status` with it. |
| `machines` | The app declines a code, refuses a wrong, an expired, and a locked one, and approves a Mac and several harnesses. The gateway refuses a revoked connection's next call. |
| `keys` | The agent script enrolls machines with install keys from the app. The gateway refuses a revoked, expired, or full key. |
| `answers` | The app answers decisions of each input type. The agent script reads the same answers and notes back with `check`. |
| `inbox` | The order, the topic filter, Undo, and changes that arrive while the inbox shows. |
| `outcomes` | Linked decisions, and each way that one settles while the app shows it. |
| `agent-digest` | An agent's live status, and a digest opened by its link. |
| `history` | Search, filters, a second page, and a deletion that the gateway confirms. |
| `rules` | The gateway reports the action that a rule of the app chose. |
| `notifications` | Every notification setting, read back after a return. |

`e2e/coverage.ts` lists every route file and action with the check that covers it, or the reason that a simulator cannot. A Jest test fails when a route file or a check is missing from it. When you add or change an action, change its row and its flow too.

Each flow signs up its own account and needs no other flow.

### What it needs

The command checks all of this first, and names everything that is missing.

- **Both platforms:** Git, pnpm, Node 22.18 or a later Node 22, JDK 17 or later, and [Maestro](https://maestro.dev) 2 on `PATH`. The workflow pins the Maestro version. Ports 3210, 3211, 3310, and 8787 must be free, so stop `pnpm dev`. The run needs the internet for packages and for Clerk.
- **Android:** `unzip`, `ANDROID_HOME`, and the SDK packages `platform-tools`, `emulator`, `cmdline-tools;latest`, and `system-images;android-35;default;x86_64` (`arm64-v8a` on an ARM machine). Linux also needs read and write access to `/dev/kvm`.
- **iOS:** a Mac with Xcode 27.2 selected, CocoaPods, and the iOS 27.2 simulator runtime. Both versions must match exactly, so `27.2.1` does not pass for `27.2`.

| Variable | Use |
| --- | --- |
| `CLERK_E2E_SECRET_KEY` | Optional, except in the weekly run. The `sk_test_` key of the Clerk development instance. With it, the private backend deletes each test user from Clerk, and the run checks that the user is gone. |
| `CLERK_E2E_PUBLISHABLE_KEY` | Optional. Another Clerk development instance, set up as in section 2 and in test mode. |
| `E2E_XCODE` | Optional. The exact version of the Xcode that you selected, `27.0` or later, for example `27.3`. |
| `E2E_IOS_RUNTIME` | Optional. The exact version of another installed iOS runtime, for example `27.0`. |

The command refuses `pk_live_` and `sk_live_` keys.

### What it does

1. It copies the source to a temporary directory and works only there. It never reads or changes your `.env.local`, `.env`, or `apps/gateway/.dev.vars`.
2. It builds the app with `AGENTDESK_E2E_BUILD=1`, which lets the Android app use HTTP, so that it can reach the local backend. The setting covers every address, so never set that variable for another build. The next run reuses the build only while all of these stay the same: the app's source, the lockfile, the build steps in `e2e/lib/`, the public configuration, and the native tools. The tools are Node, and for Android the JDK and each installed SDK package that a build uses, with its revision. For iOS they are Xcode with its build number, and CocoaPods. A new release of a pod that the podspecs allow does not start a new build. The builds are in `~/.cache/agentdesk-e2e`, and you can delete them at any time.
3. It starts a local Convex deployment and a local gateway with a new service secret, and creates a new phone. This deployment stops a function after 30 seconds instead of one, so a pass does not show that a function is fast enough for a hosted deployment. It also gets the functions of `e2e/fixtures/`, which move stored times into the past, so that a flow need not wait for a code to expire. No other deployment gets them.
4. It runs each flow on a cleared app. A flow file can ask the agent script to act at an exact moment, through `e2e/flows/steps/tell.js`. A flow that fails in the app runs once more with a new account. A wrong answer is never retried.
5. It deletes each account in the app, and then stops and removes everything it started, also after a failure or Ctrl-C.

Clerk limits a development instance to 100 users by default. Without `CLERK_E2E_SECRET_KEY`, each attempt leaves its user in the instance, and the report names it.

### Results

Each run that starts writes `apps/mobile/e2e/output/<platform>-<run>/`, which Git ignores: `report.md`, `results.json`, the logs, and each attempt's screenshots. The report names each flow, and each deletion of a test account, that passed only after a retry. The logs hold no token or key. The command exits with 0 when every flow passed and its cleanup succeeded, 1 when not, 2 when it refused to start, which writes no report, and 130 when you stopped it. Clerk users that a run without `CLERK_E2E_SECRET_KEY` leaves do not change the exit code. The report and `usersLeft` in `results.json` name them.

A pass does not show push delivery, notification buttons, lock-screen behavior, or Face ID. Those need the [device check](#device-check-before-each-store-release) on physical phones.

`test/e2e-config.test.ts` proves that without `AGENTDESK_E2E_BUILD` the resolved Expo configuration is unchanged. After a deliberate change to `app.config.ts` or an Expo package, update its snapshot with `pnpm --filter @agentdesk/mobile test e2e-config -u`, and review the difference.
