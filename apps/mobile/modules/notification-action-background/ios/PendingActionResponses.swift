import Foundation
import UserNotifications

/// The seven button pairs, shared by the window and replay allowlists.
let answerActions: [String: Set<String>] = [
  "decision-approve-reject": ["approve", "reject"],
  "decision-choice-2": ["option-1", "option-2"],
  "decision-choice-3": ["option-1", "option-2", "option-3"],
]

func isAnswerAction(categoryId: String, actionId: String) -> Bool {
  answerActions[categoryId]?.contains(actionId) == true
}

/// Minimal immutable copy, never notification text, tokens or userInfo.
/// Match expo-notifications 57 NotificationRecords' remote/local data choice
/// and parseActionResponse (component-mobile-app Notifications, AC-4.1).
struct PendingActionResponse: Sendable {
  let requestId: String
  let actionId: String
  let categoryId: String
  let decisionId: String

  init?(_ response: UNNotificationResponse) {
    let request = response.notification.request
    let category = request.content.categoryIdentifier
    let action = response.actionIdentifier
    guard !request.identifier.isEmpty, isAnswerAction(categoryId: category, actionId: action) else { return nil }
    let data: [AnyHashable: Any]?
    if request.trigger is UNPushNotificationTrigger {
      data = request.content.userInfo["body"] as? [String: Any]
    } else {
      data = request.content.userInfo
    }
    guard let data, data["kind"] as? String == "decision.created",
      let id = data["decisionId"] as? String, (1...128).contains(id.utf8.count),
      id.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45 })
    else { return nil }
    requestId = request.identifier
    actionId = action
    categoryId = category
    decisionId = id
  }

  var key: String { "\(requestId)\u{0}\(actionId)" }
  var asRecord: [String: Any] {
    ["actionIdentifier": actionId, "notification": ["request": [
      "identifier": requestId,
      "content": ["categoryIdentifier": categoryId, "data": ["kind": "decision.created", "decisionId": decisionId]],
    ]]]
  }
}

struct ReplayWindow: Sendable {
  let id: String
  let state: String
  var asRecord: [String: Any] { ["id": id, "state": state] }
}

/// Process-memory mirror only. MainActor serializes capture, subscription,
/// reads and acknowledgments. Expo's queue is neither consumed nor replayed.
/// An availability event carries a generation, never a response payload.
@MainActor
final class PendingActionResponses {
  struct Hooks {
    var pin: (String) -> Void
    var unpin: (String) -> Void
    var window: (String) -> ReplayWindow?
    var overflow: () -> Void
  }
  private struct Entry {
    let sequence: String
    let response: PendingActionResponse
    let windowId: String
  }
  private let hooks: Hooks
  private var entries: [Entry] = []
  private var accepted: [String] = []
  private var counter = 0
  private var generationCounter = 0
  private var subscription: (owner: String, generation: String)?
  private var available: ((String) -> Void)?
  static let limit = 32

  init(hooks: Hooks) { self.hooks = hooks }

  func isAccepted(_ response: PendingActionResponse) -> Bool { accepted.contains(response.key) }

  func capture(_ response: PendingActionResponse, windowId: String) {
    guard !accepted.contains(response.key), !entries.contains(where: { $0.response.key == response.key }) else { return }
    // Discard copies already completed through Expo, without evicting live work.
    discardFinished()
    guard entries.count < Self.limit else { hooks.overflow(); return }
    counter += 1
    entries.append(Entry(sequence: String(counter), response: response, windowId: windowId))
    hooks.pin(windowId)
    if let subscription { available?(subscription.generation) }
  }

  func subscribe(owner: String, available: @escaping (String) -> Void) -> [String: Any] {
    generationCounter += 1
    subscription = (owner, String(generationCounter))
    self.available = available
    return batch()
  }

  func read(generation: String) -> [String: Any]? {
    guard subscription?.generation == generation else { return nil }
    return batch()
  }

  func accept(generation: String, sequences: [String]) {
    guard subscription?.generation == generation else { return }
    let ids = Set(sequences)
    remove(where: { ids.contains($0.sequence) })
  }

  func detach(generation: String) {
    guard subscription?.generation == generation else { return }
    subscription = nil
    available = nil
  }

  func detach(owner: String) {
    guard subscription?.owner == owner else { return }
    subscription = nil
    available = nil
  }

  private func batch() -> [String: Any] {
    discardFinished()
    return ["generation": subscription?.generation ?? "", "responses": entries.map { entry in
      // A missing original window is conservatively expired, never recreated.
      let window = hooks.window(entry.windowId) ?? ReplayWindow(id: entry.windowId, state: "expired")
      return ["sequence": entry.sequence, "response": entry.response.asRecord, "window": window.asRecord] as [String: Any]
    }]
  }

  private func discardFinished() {
    remove(where: { hooks.window($0.windowId)?.state == "finished" })
  }

  private func remove(where predicate: (Entry) -> Bool) {
    let removed = entries.filter(predicate)
    entries.removeAll(where: predicate)
    for entry in removed {
      hooks.unpin(entry.windowId)
      accepted.append(entry.response.key)
    }
    if accepted.count > 64 { accepted.removeFirst(accepted.count - 64) }
  }
}
