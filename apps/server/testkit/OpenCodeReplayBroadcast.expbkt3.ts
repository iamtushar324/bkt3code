import * as Schema from "effect/Schema";
import type { OpenCodeReplayController } from "../src/orchestration-v2/Adapters/OpenCodeAdapter.testkit.ts";

interface Broadcast {
  readonly subscribers: Set<ReadableStreamDefaultController<Uint8Array>>;
  running: boolean;
  wake: (() => void) | undefined;
}
const broadcasts = new WeakMap<OpenCodeReplayController, Broadcast>();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A real OpenCode server sends each event to every SSE connection, including independent app runtimes. */
export function openCodeReplayEventStream(
  controller: OpenCodeReplayController,
  beforeEmit?: (label: string | undefined) => Promise<void>,
): ReadableStream<Uint8Array> {
  let broadcast = broadcasts.get(controller);
  if (broadcast === undefined) {
    broadcast = { subscribers: new Set(), running: false, wake: undefined };
    broadcasts.set(controller, broadcast);
  }
  const current = broadcast;
  let subscriber: ReadableStreamDefaultController<Uint8Array> | undefined;
  const wake = () => {
    const resolve = current.wake;
    current.wake = undefined;
    resolve?.();
  };
  // The controller advances its cursor as it yields, and requests wait on that cursor, so an event
  // counts as delivered once it leaves here. Pull only when every reader has drained its last event,
  // as a single pull-based stream does, so a request never overtakes an event the adapter has not read.
  const hasDemand = () =>
    current.subscribers.size > 0 &&
    [...current.subscribers].every((stream) => (stream.desiredSize ?? 0) > 0);
  const pump = async () => {
    const encoder = new TextEncoder();
    const frames = controller.events(undefined, beforeEmit)[Symbol.asyncIterator]();
    try {
      while (true) {
        while (!hasDemand()) {
          await new Promise<void>((resolve) => {
            current.wake = resolve;
          });
        }
        const next = await frames.next();
        if (next.done === true) break;
        const data = encoder.encode(`data: ${encodeJson(next.value)}\n\n`);
        for (const stream of current.subscribers) stream.enqueue(data);
      }
      for (const stream of current.subscribers) stream.close();
    } catch (cause) {
      for (const stream of current.subscribers) stream.error(cause);
    } finally {
      current.subscribers.clear();
      current.running = false;
    }
  };
  return new ReadableStream({
    start(stream) {
      subscriber = stream;
      current.subscribers.add(stream);
      if (!current.running) {
        current.running = true;
        void pump();
      }
    },
    pull() {
      wake();
    },
    cancel() {
      if (subscriber !== undefined) current.subscribers.delete(subscriber);
      wake();
    },
  });
}
