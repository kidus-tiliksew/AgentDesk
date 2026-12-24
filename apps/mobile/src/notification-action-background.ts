import type {
  NativeWindow,
  NotificationActionBackgroundModule,
  ReplayBatch,
} from "../modules/notification-action-background";
import type { ActionRequest, ActionWindow } from "./notification-actions";

// component-mobile-app §Notifications: the iOS background window for one
// action button press. The native delegate in
// modules/notification-action-background begins a UIApplication background
// task while the response is delivered, before expo-notifications completes
// it. JavaScript adopts that task here and ends it once processing settles;
// iOS ends it on expiry. iOS grants about 30 seconds and guarantees no
// duration, so an expired window can end processing silently if iOS suspends
// the app first.

// A window that protects nothing: Android, a build without the native module,
// a task iOS refused to grant, or a window an earlier JavaScript context
// already finished.
const UNPROTECTED: ActionWindow = {
  expired: () => false,
  onExpire: () => undefined,
  finish: async () => undefined,
};

function describe(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

// Returns the function that adopts a press's window. `native` is null on
// Android, so Android never loads or requires the iOS module.
export function createActionWindows(
  native: NotificationActionBackgroundModule | null,
  warn: (message: string) => void,
): ((request: ActionRequest) => Promise<ActionWindow>) & { dispose(): void } {
  if (native === null) {
    return Object.assign(async () => UNPROTECTED, { dispose() {} });
  }
  const expired = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const expirySubscription = native.addListener("onExpire", ({ id }) => {
    expired.add(id);
    // History only covers events before adoption; active closures retain
    // their own terminal flag even if this bounded history rolls over.
    if (expired.size > 64) expired.delete(expired.values().next().value as string);
    const waiting = listeners.get(id);
    listeners.delete(id);
    for (const listener of waiting ?? []) {
      listener();
    }
  });

  const adopt = async (request: ActionRequest): Promise<ActionWindow> => {
    let adopted: Awaited<ReturnType<NotificationActionBackgroundModule["begin"]>>;
    try {
      adopted =
        request.replayWindow !== undefined
          ? ((await native.adoptReplayWindow?.(request.replayWindow.id)) ?? {
              id: request.replayWindow.id,
              state: "expired",
            })
          : await native.begin(request.requestId, request.actionId, request.categoryId);
    } catch (error) {
      warn(`Could not adopt the notification action background task (${describe(error)})`);
      // Losing replay adoption must never create an unprotected send.
      const replayId = request.replayWindow?.id;
      return replayId !== undefined
        ? { ...UNPROTECTED, expired: () => true, finish: () => native.finish(replayId) }
        : UNPROTECTED;
    }
    if (adopted === null || adopted.state === "finished") {
      return request.replayWindow !== undefined
        ? { ...UNPROTECTED, finished: () => true }
        : UNPROTECTED;
    }
    if (adopted.state === "unavailable") {
      warn("iOS granted no background time for the notification action");
      return UNPROTECTED;
    }
    const { id } = adopted;
    let didExpire =
      request.replayWindow?.state === "expired" || adopted.state === "expired" || expired.has(id);
    const callbacks = new Set<() => void>();
    const markExpired = () => {
      didExpire = true;
      for (const callback of callbacks) callback();
    };
    const active = listeners.get(id) ?? new Set<() => void>();
    active.add(markExpired);
    listeners.set(id, active);
    let finished: Promise<void> | null = null;
    return {
      expired: () => didExpire,
      onExpire: (listener) => {
        if (!didExpire) callbacks.add(listener);
      },
      finish: () => {
        callbacks.clear();
        active.delete(markExpired);
        if (active.size === 0) listeners.delete(id);
        finished ??= native.finish(id);
        return finished;
      },
    };
  };
  return Object.assign(adopt, {
    dispose: () => {
      expirySubscription.remove();
      listeners.clear();
      expired.clear();
    },
  });
}

// One serial drain, independent of React and network completion. Availability
// is only a wakeup; subscribe/read are the sole source of replay batches.
export function startActionResponseReplay(
  native: NotificationActionBackgroundModule | null,
  handle: (response: unknown, window?: NativeWindow) => Promise<void>,
  warn: (message: string) => void,
): () => void {
  if (
    !native?.subscribeResponses ||
    !native.readResponses ||
    !native.acceptResponses ||
    !native.detachResponses ||
    !native.adoptReplayWindow
  )
    return () => {};
  const subscribe = native.subscribeResponses.bind(native);
  const read = native.readResponses.bind(native);
  const accept = native.acceptResponses.bind(native);
  const detach = native.detachResponses.bind(native);
  let generation: string | null = null;
  let stopped = false;
  let running = true; // Includes the outstanding subscribe call.
  let dirty = false;
  // Old module typings expose only onExpire; new native builds support both
  // event names. Feature detection above keeps older builds on Expo alone.
  const addAvailable = native.addListener.bind(native) as unknown as (
    name: "onResponsesAvailable",
    listener: (event: { generation: string }) => void,
  ) => { remove(): void };
  let listener: { remove(): void };
  try {
    listener = addAvailable("onResponsesAvailable", (event) => {
      if (stopped || (generation !== null && event.generation !== generation)) return;
      dirty = true;
      if (!running && generation !== null) {
        running = true;
        void drain();
      }
    });
  } catch {
    warn("Could not listen for notification action replay; Expo delivery remains active");
    return () => {};
  }
  const stop = () => {
    if (stopped) return;
    stopped = true;
    listener.remove();
    if (generation !== null) void detach(generation).catch(() => undefined);
  };
  async function drain(initial?: ReplayBatch) {
    try {
      let batch: ReplayBatch | null;
      if (initial !== undefined) batch = initial;
      else {
        dirty = false;
        batch = await read(generation as string);
      }
      while (!stopped) {
        if (batch === null || batch.generation !== generation) {
          stop();
          return;
        }
        const accepted: string[] = [];
        for (const item of batch.responses) {
          if (stopped) return;
          if (item.window.state !== "finished") {
            // handle reserves registry ownership synchronously. Do not await
            // authentication or a different press's network result before ack.
            void handle(item.response, item.window).catch(() =>
              warn("Replay action handling failed"),
            );
          }
          accepted.push(item.sequence);
        }
        if (accepted.length > 0) await accept(generation as string, accepted);
        if (stopped) return;
        if (dirty || accepted.length > 0) {
          dirty = false; // Before the read, never after its await.
          batch = await read(generation as string);
          continue;
        }
        // No await between checking dirty and relinquishing ownership.
        running = false;
        return;
      }
    } catch {
      warn("Could not replay notification actions; Expo delivery remains active");
      stop(); // No retry loop on a broken bridge. Unaccepted records survive.
    } finally {
      running = false;
    }
  }
  void (async () => {
    try {
      const batch = await subscribe();
      if (stopped) {
        void detach(batch.generation).catch(() => undefined);
        return;
      }
      generation = batch.generation;
      await drain(batch);
    } catch {
      warn("Could not subscribe to notification action replay; Expo delivery remains active");
      stop();
      running = false;
    }
  })();
  return stop;
}
