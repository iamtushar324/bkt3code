// T3-CUSTOM(expbkt3): one durable outbox format across all clients.
import {
  decodeQueuedThreadMessage as decodeSharedQueuedThreadMessage,
  resolveThreadOutboxDispatchStep as resolveSharedThreadOutboxDispatchStep,
  type QueuedThreadMessage as SharedQueuedThreadMessage,
  type QueuedThreadCreation as SharedQueuedThreadCreation,
} from "@t3tools/client-runtime/outbox";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { M } from "gt-react-native";
import type { DraftComposerAttachment } from "../lib/composerImages";
export * from "@t3tools/client-runtime/outbox";
export type QueuedThreadCreation = SharedQueuedThreadCreation;
export interface QueuedThreadMessage extends Omit<SharedQueuedThreadMessage, "attachments"> {
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly dispatchMode?: ComposerDispatchMode;
}
// T3-CUSTOM(expbkt3): upstream's delivery resolves a restore reason later, with the app's messages.
export function resolveThreadOutboxDispatchStep(
  input: Omit<Parameters<typeof resolveSharedThreadOutboxDispatchStep>[0], "resolve">,
) {
  const step = resolveSharedThreadOutboxDispatchStep(input);
  if (step.step !== "restore") return step;
  const reason = (m: M): string => {
    const localized = resolveSharedThreadOutboxDispatchStep({ ...input, resolve: m });
    return localized.step === "restore" ? localized.reason : step.reason;
  };
  return { step: "restore" as const, reason };
}

// T3-CUSTOM(expbkt3): recover native draft metadata from the shared durable schema.
export function decodeQueuedThreadMessage(value: unknown): QueuedThreadMessage {
  const message = decodeSharedQueuedThreadMessage(value);
  return {
    ...message,
    // Legacy drafts used "start" for the native automatic dispatch mode.
    dispatchMode: message.dispatchMode === "start" ? "auto" : message.dispatchMode,
    attachments: message.attachments.map((attachment): DraftComposerAttachment => {
      if (attachment.type === "file") {
        const { source, ...file } = attachment;
        return {
          ...file,
          type: "file",
          fileUri: attachment.fileUri ?? "",
          ...(source !== undefined && "_tag" in source ? { source } : {}),
        };
      }
      if (attachment.type !== "image") {
        throw new Error(`Unsupported queued attachment type: ${attachment.type}`);
      }
      return {
        ...attachment,
        type: "image",
        previewUri:
          ("previewUri" in attachment ? attachment.previewUri : undefined) ??
          ("dataUrl" in attachment ? attachment.dataUrl : undefined) ??
          "",
      };
    }),
  };
}

// T3-CUSTOM(expbkt3): upstream's delivery receipt type, over the shared outbox message.
export type AcknowledgedThreadMessage = QueuedThreadMessage & {
  /** The server sequence that committed the message; older servers do not report it. */
  readonly sequence?: number;
};
