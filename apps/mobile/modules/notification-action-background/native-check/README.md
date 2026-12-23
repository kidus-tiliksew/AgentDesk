# Native check of the cold notification press handoff

A notification button pressed while the app is not running can launch it with
no scene. `ios/ColdPressHostStart.swift` then starts the React host, but only
after expo-notifications has queued every press it has recorded. This check exercises that order and the bounded action mirror
against the pinned expo-notifications source. Queue ordering alone does not
cover late delegate records or events emitted before JS subscribes.

From `apps/mobile`, on a Mac with Xcode 27 and `pnpm install` done:

```sh
modules/notification-action-background/native-check/run.sh
```

The script copies these files into `Generated/`, which Git ignores:

- `NotificationCenterManager.swift` from the installed expo-notifications.
- `Mutex.swift` from the installed expo-modules-core.
- `ColdPressHostStart.swift` and `PendingActionResponses.swift` from `../ios`.

The script makes two edits to the manager copy, and prints them. A test
process has no app bundle, so `UNUserNotificationCenter.current()` stops it.
The edits remove that call and point the manager's delegate check at a stub.
The delegate loop and the response queue stay as pinned. When an Expo upgrade
changes the edited lines, the script stops instead of testing other code.

The tests run on macOS with `swift test`. A fake emitter stands in for
expo-notifications' `EmitterModule`, and a fake host registers it when the
host starts. The control test shows that an emitter that registers inside the
delegate loop misses the press. The other tests show that the emitter receives
each press once in both registration orders, off the main thread too. The
overlap control shows that a host started while a second press is between
the delegate list copy and the queue append misses that press. The overlap
test holds the second press there after the first press is queued, and shows
that the host waits, starts once, and the emitter receives both presses.

The check does not build the app or run JavaScript. The Jest suites cover the
JavaScript response handler. A physical iPhone shows the native timing.


The replay tests force two distinct failure schedules. In the first, A's
check has already decided to start, then B takes a delegate snapshot without
the emitter and stops before the capturing delegate. After registration B
continues and queues too late for that emitter. In the second, B is nested
synchronously inside A, so B queues first and both replay before JS subscribes;
only A remains in the emitter's last-response slot. Both tests require the
same two request ids to remain available through the normal launch slot and
the bounded mirror. No timeout or second scene rescues either response.

For the negative capture control, run from `apps/mobile`:

```sh
ACTION_REPLAY_BASELINE=1 modules/notification-action-background/native-check/run.sh
```

This test-only switch disables the capturing fake delegate to mirror the
`3b02148` transport. The same two-response assertions must fail because B is
missing, not because an API is absent. It does not modify shipping code.
The real JS wiring tests separately compare the old startup with the repaired
consumer, fake bridge traces and fake clients. The Mac coordinator also runs
both schedules through the actual system notification and pinned manager.

Other native tests cover FIFO capacity, coalescing, pin/unpin, finished and
expired state, accepted-key bounds, duplicate capture after window pruning,
generation isolation, detach/reload, minimal payload validation and all seven
button pairs. Negative manager controls intentionally leave responses queued;
a short-lived fake emitter drains that test queue only in teardown, after the
queue assertions, so the next capture fixture cannot ingest an old response.
No native test changes the system delegate or calls a live backend.
