import ExpoNotifications
@testable import Handoff
@preconcurrency import UserNotifications
import XCTest

// These tests run the pinned expo-notifications delegate loop and queue
// (`NotificationCenterManager.userNotificationCenter(_:didReceive:withCompletionHandler:)`
// and `addDelegate`). A fake emitter stands in for expo-notifications'
// `EmitterModule`: React Native creates that module when a host starts, it
// registers through `addDelegate`, and every response it receives reaches the
// JavaScript response listener and the launch response. Each test uses its
// own request id, because the manager is a process-wide singleton whose queue
// keeps earlier tests' responses.

/// Mirrors `EmitterModule.didReceive`: it takes every response it is offered.
final class FakeEmitter: NotificationDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var received: [UNNotificationResponse] = []
  var lastRequestId: String? {
    lock.lock(); defer { lock.unlock() }
    return received.last?.notification.request.identifier
  }

  func count(requestId: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return received.filter { $0.notification.request.identifier == requestId }.count
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    lock.lock()
    received.append(response)
    lock.unlock()
    completionHandler()
    return true
  }
}

/// Mirrors `ActionResponseDelegate.didReceive`: it requests a host start and
/// returns false.
final class RequestingDelegate: NotificationDelegate, @unchecked Sendable {
  let handoff: ColdPressHostStart

  init(handoff: ColdPressHostStart) {
    self.handoff = handoff
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    handoff.request(requestId: response.notification.request.identifier, actionId: response.actionIdentifier)
    return false
  }
}

/// The defect the review found: a delegate that starts the host, and so
/// registers the emitter, inside the delegate loop.
final class InlineStartDelegate: NotificationDelegate, @unchecked Sendable {
  let emitter: FakeEmitter

  init(emitter: FakeEmitter) {
    self.emitter = emitter
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    NotificationCenterManager.shared.addDelegate(emitter)
    return false
  }
}

/// A later delegate in the copied list that holds the delegate loop open until
/// the test releases it, so the press stays out of the queue meanwhile. With
/// a request id, it holds only that press and lets every other press pass.
final class BlockingDelegate: NotificationDelegate, @unchecked Sendable {
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  private let requestId: String?

  init(requestId: String? = nil) {
    self.requestId = requestId
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    if let requestId, response.notification.request.identifier != requestId {
      return false
    }
    entered.signal()
    release.wait()
    return false
  }
}

/// The test's React host: starting it registers the emitter at once, the
/// earliest that a real host could.
@MainActor
final class FakeHost {
  let emitter = FakeEmitter()
  private(set) var running = false
  private(set) var starts = 0
  var onStart: (() -> Void)?
  var beforeStart: (() -> Void)?

  func start() {
    beforeStart?()
    starts += 1
    running = true
    NotificationCenterManager.shared.addDelegate(emitter)
    onStart?()
  }

  func hooks(isQueued: (@MainActor @Sendable (String, String) -> Bool)? = nil) -> ColdPressHostStart.Hooks {
    return ColdPressHostStart.Hooks(
      hostRunning: { [unowned self] in self.running },
      isQueued: isQueued ?? { requestId, actionId in
        isQueuedInNotificationCenter(requestId: requestId, actionId: actionId)
      },
      startHost: { [unowned self] in self.start() }
    )
  }
}

func makeResponse(requestId: String, actionId: String = "approve", categoryId: String = "decision-approve-reject", data: [String: Any]? = nil) -> UNNotificationResponse {
  let content = UNMutableNotificationContent()
  content.categoryIdentifier = categoryId
  content.userInfo = data ?? ["kind": "decision.created", "decisionId": requestId]
  let request = UNNotificationRequest(identifier: requestId, content: content, trigger: nil)
  // UserNotifications has no public initializers for these two types.
  let notification = (UNNotification.self as AnyObject)
    .perform(NSSelectorFromString("notificationWithRequest:date:"), with: request, with: Date())!
    .takeUnretainedValue() as! UNNotification
  return (UNNotificationResponse.self as AnyObject)
    .perform(NSSelectorFromString("responseWithNotification:actionIdentifier:"), with: notification, with: actionId)!
    .takeUnretainedValue() as! UNNotificationResponse
}

/// The manager ignores the center argument. The instance is allocated and
/// never initialized or released, because `current()` stops a test process.
let unusedCenter = (UNUserNotificationCenter.self as AnyObject)
  .perform(NSSelectorFromString("alloc"))!
  .takeUnretainedValue() as! UNUserNotificationCenter

func deliver(_ response: UNNotificationResponse) {
  NotificationCenterManager.shared.userNotificationCenter(
    unusedCenter,
    didReceive: response,
    withCompletionHandler: {}
  )
}

@MainActor
final class ColdPressHostStartTests: XCTestCase {
  private var added: [AnyObject] = []

  override func tearDown() {
    for delegate in added {
      NotificationCenterManager.shared.removeDelegate(delegate)
    }
    added = []
    // The pinned manager is a singleton. Negative controls deliberately leave
    // responses queued; do not let the next capture delegate see that fixture.
    let cleanup = FakeEmitter()
    NotificationCenterManager.shared.addDelegate(cleanup)
    NotificationCenterManager.shared.removeDelegate(cleanup)
    super.tearDown()
  }

  private func add(_ delegate: NotificationDelegate) {
    NotificationCenterManager.shared.addDelegate(delegate)
    added.append(delegate)
  }

  private func waitForStart(_ host: FakeHost, timeout: TimeInterval = 3) {
    let started = expectation(description: "host started")
    host.onStart = { started.fulfill() }
    wait(for: [started], timeout: timeout)
  }

  /// Pumps the main queue so scheduled checks can run.
  private func pump(seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  /// Control: with the pinned manager, an emitter that registers inside the
  /// delegate loop misses the press on both paths, and the press stays queued.
  func testEmitterRegisteredInsideDelegateLoopMissesThePress() {
    let requestId = "inline-start"
    let emitter = FakeEmitter()
    add(InlineStartDelegate(emitter: emitter))
    added.append(emitter)

    deliver(makeResponse(requestId: requestId))

    XCTAssertEqual(emitter.count(requestId: requestId), 0)
    XCTAssertTrue(isQueuedInNotificationCenter(requestId: requestId, actionId: "approve"))
  }

  /// A cold press delivered on the main thread: the host starts after the
  /// delegate loop queues the press, and the emitter receives it once.
  func testHostStartsAfterTheQueueAndTheEmitterReceivesThePressOnce() {
    let requestId = "main-thread-press"
    let host = FakeHost()
    add(RequestingDelegate(handoff: ColdPressHostStart(hooks: host.hooks())))
    added.append(host.emitter)

    deliver(makeResponse(requestId: requestId))
    XCTAssertEqual(host.starts, 0, "the host must not start inside the delegate loop")

    waitForStart(host)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: requestId), 1)
  }

  /// A cold press delivered off the main thread, with the delegate loop held
  /// open after the request: the host waits until the press is queued.
  func testOffMainDeliveryWaitsUntilThePressIsQueued() {
    let requestId = "off-main-press"
    let host = FakeHost()
    let blocker = BlockingDelegate()
    add(RequestingDelegate(handoff: ColdPressHostStart(hooks: host.hooks())))
    add(blocker)
    added.append(host.emitter)

    let response = makeResponse(requestId: requestId)
    let delivered = expectation(description: "delivery returned")
    DispatchQueue.global().async {
      deliver(response)
      delivered.fulfill()
    }
    XCTAssertEqual(blocker.entered.wait(timeout: .now() + 3), .success)

    pump(seconds: 0.3)
    XCTAssertEqual(host.starts, 0, "the host must wait while the press is not queued")

    blocker.release.signal()
    waitForStart(host)
    wait(for: [delivered], timeout: 3)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: requestId), 1)
  }

  /// A press while the host runs: the emitter is in the copied list and takes
  /// the press in the loop, and no second start happens.
  func testRunningHostTakesThePressWithoutAStart() {
    let requestId = "warm-press"
    let host = FakeHost()
    host.start()
    added.append(host.emitter)
    add(RequestingDelegate(handoff: ColdPressHostStart(hooks: host.hooks())))

    deliver(makeResponse(requestId: requestId))
    pump(seconds: 0.2)

    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: requestId), 1)
    XCTAssertFalse(isQueuedInNotificationCenter(requestId: requestId, actionId: "approve"))
  }

  /// Two presses before the host starts: one start, and the emitter receives
  /// each press once.
  func testTwoPressesStartOneHost() {
    let host = FakeHost()
    add(RequestingDelegate(handoff: ColdPressHostStart(hooks: host.hooks())))
    added.append(host.emitter)

    deliver(makeResponse(requestId: "first-press"))
    deliver(makeResponse(requestId: "second-press", actionId: "reject"))

    waitForStart(host)
    pump(seconds: 0.2)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: "first-press"), 1)
    XCTAssertEqual(host.emitter.count(requestId: "second-press"), 1)
  }

  /// Two overlapping presses. The first press is queued and requests a start.
  /// Before that check runs, the second press copies the delegate list on
  /// another thread and is held between the copy and the queue append. The
  /// first press alone would permit the start. The host waits for the second
  /// press, starts once, and the emitter receives each press once.
  func testTwoOverlappingPressesStartOneHostAndDeliverBoth() {
    let first = "overlap-first-press"
    let second = "overlap-second-press"
    let host = FakeHost()
    let blocker = BlockingDelegate(requestId: second)
    add(RequestingDelegate(handoff: ColdPressHostStart(hooks: host.hooks())))
    add(blocker)
    added.append(host.emitter)

    // The first press finishes its delegate loop and is queued. Its check is
    // scheduled on the main queue and has not run yet.
    deliver(makeResponse(requestId: first))
    XCTAssertTrue(isQueuedInNotificationCenter(requestId: first, actionId: "approve"))

    // The second press copies the list, which lacks the emitter, and stops
    // in the blocker, after the requesting delegate and before the queue.
    let response = makeResponse(requestId: second, actionId: "reject")
    let delivered = expectation(description: "second delivery returned")
    DispatchQueue.global().async {
      deliver(response)
      delivered.fulfill()
    }
    XCTAssertEqual(blocker.entered.wait(timeout: .now() + 3), .success)
    XCTAssertFalse(isQueuedInNotificationCenter(requestId: second, actionId: "reject"))

    pump(seconds: 0.3)
    XCTAssertEqual(host.starts, 0, "the host must wait for the press still in its delegate loop")

    blocker.release.signal()
    waitForStart(host)
    wait(for: [delivered], timeout: 3)
    pump(seconds: 0.2)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: first), 1)
    XCTAssertEqual(host.emitter.count(requestId: second), 1)
    XCTAssertFalse(isQueuedInNotificationCenter(requestId: second, actionId: "reject"))
  }

  /// Control for the overlap: a host that starts once the first press is
  /// queued, while the second press is held between the copy and the queue
  /// append, misses the second press on both paths. The second press stays
  /// queued after the emitter registered.
  func testHostStartedDuringAnOverlappingPressMissesIt() {
    let first = "overlap-control-first"
    let second = "overlap-control-second"
    let host = FakeHost()
    let blocker = BlockingDelegate(requestId: second)
    add(blocker)
    added.append(host.emitter)

    deliver(makeResponse(requestId: first))
    let response = makeResponse(requestId: second, actionId: "reject")
    let delivered = expectation(description: "second delivery returned")
    DispatchQueue.global().async {
      deliver(response)
      delivered.fulfill()
    }
    XCTAssertEqual(blocker.entered.wait(timeout: .now() + 3), .success)

    // What a start keyed to the first press alone does.
    host.start()
    XCTAssertEqual(host.emitter.count(requestId: first), 1)

    blocker.release.signal()
    wait(for: [delivered], timeout: 3)
    XCTAssertEqual(host.emitter.count(requestId: second), 0)
    XCTAssertTrue(isQueuedInNotificationCenter(requestId: second, actionId: "reject"))
  }

  /// The probe leaves the queue as it was.
  func testProbeKeepsTheQueue() {
    let requestId = "probe-press"
    deliver(makeResponse(requestId: requestId))

    XCTAssertTrue(isQueuedInNotificationCenter(requestId: requestId, actionId: "approve"))
    XCTAssertTrue(isQueuedInNotificationCenter(requestId: requestId, actionId: "approve"))
    XCTAssertFalse(isQueuedInNotificationCenter(requestId: requestId, actionId: "reject"))
  }

  /// A press that never reaches the queue still starts the host after the
  /// bounded wait.
  func testHostStartsAfterTheBoundedWait() {
    let host = FakeHost()
    let handoff = ColdPressHostStart(hooks: host.hooks(isQueued: { _, _ in false }))
    added.append(host.emitter)

    handoff.request(requestId: "never-queued", actionId: "approve")
    pump(seconds: 0.2)
    XCTAssertEqual(host.starts, 0)

    waitForStart(host, timeout: Double(ColdPressHostStart.attempts) * ColdPressHostStart.retryDelay + 3)
    XCTAssertEqual(host.starts, 1)
  }
}


/// The same capture operation as the shipping delegate, on the same actor
/// as subscribe/read/accept. Window hooks avoid UIKit in this macOS package.
@MainActor
final class ReplayFixture {
  var windows: [String: ReplayWindow] = [:]
  var pinned = Set<String>()
  var overflow = 0
  var begins = 0
  lazy var buffer = PendingActionResponses(hooks: .init(
    pin: { [unowned self] in self.pinned.insert($0) },
    unpin: { [unowned self] in self.pinned.remove($0) },
    window: { [unowned self] in self.windows[$0] },
    overflow: { [unowned self] in self.overflow += 1 }
  ))

  func capture(_ response: UNNotificationResponse) {
    guard let minimal = PendingActionResponse(response), !buffer.isAccepted(minimal) else { return }
    let id = minimal.key
    if windows[id] == nil { begins += 1; windows[id] = ReplayWindow(id: id, state: "running") }
    buffer.capture(minimal, windowId: id)
  }
  func requests(_ batch: [String: Any]) -> [String] {
    (batch["responses"] as! [[String: Any]]).map {
      let response = $0["response"] as! [String: Any]
      let notification = response["notification"] as! [String: Any]
      return (notification["request"] as! [String: Any])["identifier"] as! String
    }
  }
  func sequences(_ batch: [String: Any]) -> [String] {
    (batch["responses"] as! [[String: Any]]).map { $0["sequence"] as! String }
  }
}

final class CapturingDelegate: NotificationDelegate, @unchecked Sendable {
  let fixture: ReplayFixture
  let handoff: ColdPressHostStart
  init(_ fixture: ReplayFixture, handoff: ColdPressHostStart) { self.fixture = fixture; self.handoff = handoff }
  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    // Test-only control disables capture to reproduce the 3b02148 transport,
    // while keeping the same two-answer assertion (never a missing API).
    if ProcessInfo.processInfo.environment["ACTION_REPLAY_BASELINE"] != "1" {
      if Thread.isMainThread { MainActor.assumeIsolated { fixture.capture(response) } }
      else { DispatchQueue.main.sync { MainActor.assumeIsolated { fixture.capture(response) } } }
    }
    handoff.request(requestId: response.notification.request.identifier, actionId: response.actionIdentifier)
    return false
  }
}

@MainActor
final class PendingActionResponsesTests: XCTestCase {
  func testMinimalCaptureAcceptsOnlySevenPairsAndValidDecisionData() throws {
    for (category, actions) in answerActions {
      for action in actions {
        let captured = PendingActionResponse(makeResponse(requestId: "valid", actionId: action, categoryId: category,
          data: ["kind": "decision.created", "decisionId": "d_1", "token": "sensitive-fixture", "body": "private-text"]))
        XCTAssertNotNil(captured)
        let json = String(data: try JSONSerialization.data(withJSONObject: captured!.asRecord), encoding: .utf8)!
        XCTAssertFalse(json.contains("sensitive-fixture"))
        XCTAssertFalse(json.contains("private-text"))
      }
    }
    for invalid in ["", "not an id", "é", "d_1\n", String(repeating: "a", count: 129)] {
      XCTAssertNil(PendingActionResponse(makeResponse(requestId: "invalid", data: ["kind": "decision.created", "decisionId": invalid])))
    }
    XCTAssertNil(PendingActionResponse(makeResponse(requestId: "")))
    XCTAssertNil(PendingActionResponse(makeResponse(requestId: "default", actionId: UNNotificationDefaultActionIdentifier)))
    XCTAssertNil(PendingActionResponse(makeResponse(requestId: "mismatch", actionId: "option-3", categoryId: "decision-choice-2")))
    XCTAssertNil(PendingActionResponse(makeResponse(requestId: "receipt", data: ["kind": "agent.stale", "decisionId": "d_1"])))
  }

  func testDuplicateBookkeepingIsBoundedToSixtyFourAcceptedKeys() {
    let f = ReplayFixture()
    for i in 0..<65 {
      f.capture(makeResponse(requestId: "history-\(i)"))
      let batch = f.buffer.subscribe(owner: "one", available: { _ in })
      f.buffer.accept(generation: batch["generation"] as! String, sequences: f.sequences(batch))
    }
    XCTAssertFalse(f.buffer.isAccepted(PendingActionResponse(makeResponse(requestId: "history-0"))!))
    XCTAssertTrue(f.buffer.isAccepted(PendingActionResponse(makeResponse(requestId: "history-1"))!))
  }

  func testBoundedFIFOCoalescesPinsAndRejectsStaleAcknowledgments() {
    let f = ReplayFixture()
    for i in 0..<33 { f.capture(makeResponse(requestId: "bound-\(i)")) }
    XCTAssertEqual(f.overflow, 1)
    let first = f.buffer.subscribe(owner: "old", available: { _ in })
    XCTAssertEqual(f.requests(first), (0..<32).map { "bound-\($0)" })
    XCTAssertEqual(f.pinned.count, 32)
    f.capture(makeResponse(requestId: "bound-0"))
    let current = f.buffer.subscribe(owner: "new", available: { _ in })
    f.buffer.accept(generation: first["generation"] as! String, sequences: f.sequences(first))
    f.buffer.detach(owner: "old")
    let generation = current["generation"] as! String
    XCTAssertEqual(f.requests(f.buffer.read(generation: generation)!).count, 32)
    f.buffer.accept(generation: generation, sequences: f.sequences(current))
    XCTAssertTrue(f.requests(f.buffer.read(generation: generation)!).isEmpty)
    XCTAssertTrue(f.pinned.isEmpty)
  }

  func testExpiredStateSurvivesUnacceptedReplayAndFinishedCopiesAreDiscarded() {
    let f = ReplayFixture()
    f.capture(makeResponse(requestId: "expired-copy"))
    f.capture(makeResponse(requestId: "finished-copy"))
    for (id, _) in f.windows {
      f.windows[id] = ReplayWindow(id: id, state: id.hasPrefix("expired") ? "expired" : "finished")
    }
    let batch = f.buffer.subscribe(owner: "one", available: { _ in })
    XCTAssertEqual(f.requests(batch), ["expired-copy"])
    let item = (batch["responses"] as! [[String: Any]])[0]
    XCTAssertEqual((item["window"] as! [String: Any])["state"] as? String, "expired")
    XCTAssertEqual(f.pinned.count, 1)
    XCTAssertEqual(f.begins, 2)
  }

  func testAcceptedDuplicateDoesNotBeginAnOrphanWindowAfterWindowPruning() {
    let f = ReplayFixture()
    for i in 0..<40 {
      f.capture(makeResponse(requestId: "completed-\(i)"))
      let batch = f.buffer.subscribe(owner: "one", available: { _ in })
      f.buffer.accept(generation: batch["generation"] as! String, sequences: f.sequences(batch))
    }
    f.windows.removeAll() // Terminal windows pruned; accepted keys still fit in 64.
    f.capture(makeResponse(requestId: "completed-0"))
    XCTAssertEqual(f.begins, 40, "an accepted duplicate must not create an unowned task")
  }

  func testSubscriptionWakeupsAndDetachKeepUnacceptedRecordsForReload() {
    let f = ReplayFixture()
    var wakes: [String] = []
    let batch = f.buffer.subscribe(owner: "old", available: { wakes.append($0) })
    f.capture(makeResponse(requestId: "late-arrival"))
    XCTAssertEqual(wakes, [batch["generation"] as! String])
    f.buffer.detach(generation: batch["generation"] as! String)
    f.capture(makeResponse(requestId: "after-detach"))
    XCTAssertEqual(wakes.count, 1)
    let reload = f.buffer.subscribe(owner: "new", available: { _ in })
    XCTAssertEqual(f.requests(reload), ["late-arrival", "after-detach"])
  }
}

extension ColdPressHostStartTests {
  func testLateRecordedBQueuesAfterEmitterRegistrationAndBothAnswersSurvive() {
    let first = "late-a"
    let second = "late-b"
    let host = FakeHost()
    let fixture = ReplayFixture()
    let beforeRequest = BlockingDelegate(requestId: second)
    add(beforeRequest)
    add(CapturingDelegate(fixture, handoff: ColdPressHostStart(hooks: host.hooks())))
    added.append(host.emitter)
    let delivered = expectation(description: "B queued after registration")
    host.beforeStart = {
      // A's real check has decided to start, but the emitter does not exist.
      DispatchQueue.global().async {
        deliver(makeResponse(requestId: second, actionId: "reject"))
        delivered.fulfill()
      }
      XCTAssertEqual(beforeRequest.entered.wait(timeout: .now() + 3), .success)
    }
    host.onStart = { beforeRequest.release.signal() }
    deliver(makeResponse(requestId: first))
    wait(for: [delivered], timeout: 3)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: first), 1)
    XCTAssertEqual(host.emitter.count(requestId: second), 0)
    XCTAssertTrue(isQueuedInNotificationCenter(requestId: second, actionId: "reject"))
    let replay = fixture.buffer.subscribe(owner: "js", available: { _ in })
    let owned = Set(fixture.requests(replay) + [host.emitter.lastRequestId!])
    XCTAssertEqual(owned, Set([first, second]), "both keys must reach the same JS handler")
  }

  func testNestedBThenAOverwriteLastResponseButBothAnswersSurvive() {
    let first = "nested-a"
    let second = "nested-b"
    let host = FakeHost()
    let fixture = ReplayFixture()
    // Synchronous nested B is queued before the outer A callback completes.
    final class NestingDelegate: NotificationDelegate {
      let a: String; let b: String
      init(_ a: String, _ b: String) { self.a = a; self.b = b }
      func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
        if response.notification.request.identifier == a { deliver(makeResponse(requestId: b, actionId: "reject")) }
        return false
      }
    }
    add(NestingDelegate(first, second))
    add(CapturingDelegate(fixture, handoff: ColdPressHostStart(hooks: host.hooks())))
    added.append(host.emitter)
    deliver(makeResponse(requestId: first))
    waitForStart(host)
    XCTAssertEqual(host.starts, 1)
    XCTAssertEqual(host.emitter.count(requestId: first), 1)
    XCTAssertEqual(host.emitter.count(requestId: second), 1)
    XCTAssertEqual(host.emitter.lastRequestId, first, "B was overwritten before JS subscribed")
    let replay = fixture.buffer.subscribe(owner: "js", available: { _ in })
    let owned = Set(fixture.requests(replay) + [host.emitter.lastRequestId!])
    XCTAssertEqual(owned, Set([first, second]), "lastResponse alone loses B")
  }
}
