import Foundation
import ExpoModulesCore

/// The JavaScript side of the action windows. `begin` adopts the window the
/// delegate began for a response, or begins one when the delegate saw none,
/// and returns `{ id, state }`; a pair that is not an AgentDesk answer action
/// returns null. `finish` ends a window by id. `onExpire` reports a window
/// that iOS expired.
public final class NotificationActionBackgroundModule: Module {
  private let replayOwner = UUID().uuidString
  public func definition() -> ModuleDefinition {
    let owner = replayOwner
    Name("NotificationActionBackground")

    Events("onExpire", "onResponsesAvailable")

    // The newest module, for example after a reload, installs the expiry
    // handler. It holds the module weakly.
    OnCreate { [weak self] in
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          guard let self else { return }
          ActionWindows.shared.onExpire = { [weak self] id in
            self?.sendEvent("onExpire", ["id": id])
          }
        }
      }
    }

    OnDestroy {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { pendingActionResponses.detach(owner: owner) }
      }
    }

    AsyncFunction("subscribeResponses") { [weak self] () -> [String: Any] in
      MainActor.assumeIsolated {
        guard let self else { return ["generation": "", "responses": []] }
        return pendingActionResponses.subscribe(owner: owner) { [weak self] generation in
          self?.sendEvent("onResponsesAvailable", ["generation": generation])
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("readResponses") { (generation: String) -> [String: Any]? in
      MainActor.assumeIsolated { pendingActionResponses.read(generation: generation) }
    }.runOnQueue(.main)

    AsyncFunction("acceptResponses") { (generation: String, sequences: [String]) in
      MainActor.assumeIsolated { pendingActionResponses.accept(generation: generation, sequences: sequences) }
    }.runOnQueue(.main)

    AsyncFunction("detachResponses") { (generation: String) in
      MainActor.assumeIsolated { pendingActionResponses.detach(generation: generation) }
    }.runOnQueue(.main)

    AsyncFunction("adoptReplayWindow") { (id: String) -> [String: Any] in
      MainActor.assumeIsolated {
        ActionWindows.shared.existing(id: id)?.asRecord ?? ["id": id, "state": "expired"]
      }
    }.runOnQueue(.main)

    AsyncFunction("begin") { (requestId: String, actionId: String, categoryId: String) -> [String: Any]? in
      guard isAnswerAction(categoryId: categoryId, actionId: actionId) else {
        return nil
      }
      let window = MainActor.assumeIsolated {
        ActionWindows.shared.begin(requestId: requestId, actionId: actionId)
      }
      return window.asRecord
    }.runOnQueue(.main)

    AsyncFunction("finish") { (id: String) in
      MainActor.assumeIsolated {
        ActionWindows.shared.finish(id: id)
      }
    }.runOnQueue(.main)
  }
}
