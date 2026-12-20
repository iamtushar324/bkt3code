// T3-CUSTOM(expbkt3): durable client outbox shared by web, desktop, and mobile.
import { normalizeQueuedCodexEffort, withImplicitFastModeDefault } from "@t3tools/shared/model";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "../state/attachments.ts";
import type { EnvironmentShellStatus } from "../state/shell.ts";
import type { ThreadFamilyRead } from "../state/threadFamilies.ts";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  PlanId,
  ModelSelection,
  OrchestrationMessageContext,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  RunId,
  OrchestrationV2CreationSource,
  SourceControlProfileId,
  SnapShotSource,
  PastedTextAttachmentSource,
  ThreadId,
  ThreadTurnStartBootstrap,
  type EnvironmentId as EnvironmentIdType,
  type MessageId as MessageIdType,
  type ModelSelection as ModelSelectionType,
  type OrchestrationMessageContext as OrchestrationMessageContextType,
  type ProjectId as ProjectIdType,
  type ProviderInteractionMode as ProviderInteractionModeType,
  type RuntimeMode as RuntimeModeType,
  type SourceControlProfileId as SourceControlProfileIdType,
  type ThreadId as ThreadIdType,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const THREAD_OUTBOX_SCHEMA_VERSION = 7;
const THREAD_OUTBOX_MAX_RETRY_DELAY_MS = 16_000;
export const ANONYMOUS_OUTBOX_IDENTITY = "anonymous";

export class ThreadOutboxPersistenceError extends Schema.TaggedError<ThreadOutboxPersistenceError>()(
  "ThreadOutboxPersistenceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Message could not be saved locally, so it was not sent.";
  }
}

type ClientTurnStartCommand = import("../operations/commands.ts").StartThreadTurnInput;

// Mirrors the client launch bootstrap: a worktree send may omit its base branch while
// Git status is pending, and may name a plain folder's base or tracked repositories.
const QueuedThreadBootstrapSchema = Schema.Struct({
  ...ThreadTurnStartBootstrap.fields,
  existingThread: Schema.optional(Schema.Struct({ projectId: ProjectId, title: Schema.String })),
  prepareWorktree: Schema.optional(
    Schema.Struct({
      requireWorktree: Schema.optional(Schema.Boolean),
      projectCwd: Schema.String,
      baseBranch: Schema.optional(Schema.String),
      plainProjectBaseBranch: Schema.optional(Schema.String),
      branch: Schema.optional(Schema.String),
      startFromOrigin: Schema.optional(Schema.Boolean),
      repositories: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String }))),
    }),
  ),
});

const QueuedThreadCreationSchema = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  workspaceMode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  sourceControlProfileId: Schema.optional(SourceControlProfileId),
  pullRequestReference: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(Schema.String)),
  startsFromRepositoryDefaults: Schema.optional(Schema.Boolean),
});

export const QueuedThreadImageAttachmentSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("image"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(SnapShotSource),
  // T3-CUSTOM(expbkt3): BEGIN — upstream (#8048) uploads images before send, so a
  // queued attachment may carry only the uploaded asset id. The inline data url
  // (and the preview derived from it) stays optional for locally-held images and
  // for queue entries written by older clients.
  previewUri: Schema.optional(Schema.String),
  dataUrl: Schema.optional(Schema.String),
  fileUri: Schema.optional(Schema.String),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
  // T3-CUSTOM(expbkt3): END
});

export const QueuedThreadFileAttachmentSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("file"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(PastedTextAttachmentSource),
  dataUrl: Schema.optional(Schema.String),
  fileUri: Schema.optional(Schema.String),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
});

// T3-CUSTOM(expbkt3): retain newer uploaded attachment types across durable replay.
export const QueuedThreadUnknownAttachmentSchema = Schema.Struct({
  ...QueuedThreadImageAttachmentSchema.fields,
  type: Schema.String.check(Schema.isPattern(/^(?!(?:image|file)$)/)),
});

export const QueuedThreadAttachmentSchema = Schema.Union([
  QueuedThreadImageAttachmentSchema,
  QueuedThreadFileAttachmentSchema,
  QueuedThreadUnknownAttachmentSchema,
]);

export const QueuedThreadMessageSchema = Schema.Struct({
  schemaVersion: Schema.Literals([1, 2, 3, 4, 5, 6, THREAD_OUTBOX_SCHEMA_VERSION]),
  environmentId: EnvironmentId,
  identityKey: Schema.optional(Schema.String),
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  restoreToDraft: Schema.optional(Schema.Boolean),
  context: Schema.optional(OrchestrationMessageContext),
  manualContinuationOfRunId: Schema.optional(RunId),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  attachments: Schema.Array(QueuedThreadAttachmentSchema),
  modelSelection: Schema.optional(ModelSelection),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart", "start"])),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  freshContext: Schema.optional(Schema.Boolean),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  bootstrap: Schema.optional(QueuedThreadBootstrapSchema),
  sourceProposedPlan: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
  titleSeed: Schema.optional(Schema.String),
  creation: Schema.optional(QueuedThreadCreationSchema),
  deliveryState: Schema.optional(Schema.Literals(["pending", "failed"])),
  failureDetail: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
});

const decodeStoredQueuedThreadMessage = Schema.decodeUnknownSync(QueuedThreadMessageSchema);
const encodeStoredQueuedThreadMessage = Schema.encodeUnknownSync(QueuedThreadMessageSchema);

export interface QueuedThreadCreation {
  readonly projectId: ProjectIdType;
  readonly projectTitle?: string | undefined;
  readonly projectCwd?: string | undefined;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean | undefined;
  readonly sourceControlProfileId?: SourceControlProfileIdType | undefined;
  readonly pullRequestReference?: string | undefined;
  /** Tracked repositories the new worktree takes, by path; absent leaves the choice to the server. */
  readonly repositories?: ReadonlyArray<string> | undefined;
  /** The project folder is no Git repository, so a new worktree needs no base branch. */
  readonly startsFromRepositoryDefaults?: boolean | undefined;
}

// T3-CUSTOM(expbkt3): mirrors QueuedThreadImageAttachmentSchema. Deliberately not
// extending UploadChatImageAttachment: since upstream #8048 an attachment can be
// uploaded ahead of the send, in which case only its asset id is queued.
export interface QueuedThreadImageAttachment {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly source?: typeof SnapShotSource.Type | undefined;
  readonly dataUrl?: string | undefined;
  readonly previewUri?: string | undefined;
  readonly fileUri?: string | undefined;
  readonly uploadedAttachmentId?: string | undefined;
  readonly uploadEnvironmentId?: EnvironmentIdType | undefined;
}

export type QueuedThreadFileAttachment = typeof QueuedThreadFileAttachmentSchema.Type;
export type QueuedThreadAttachment =
  | QueuedThreadImageAttachment
  | QueuedThreadFileAttachment
  | typeof QueuedThreadUnknownAttachmentSchema.Type;

export interface QueuedThreadMessage {
  readonly environmentId: EnvironmentIdType;
  /** Authenticated account id. Legacy/local-only entries omit it and use an isolated fallback. */
  readonly identityKey?: string | undefined;
  readonly threadId: ThreadIdType;
  readonly messageId: MessageIdType;
  readonly commandId: CommandId;
  readonly text: string;
  readonly restoreToDraft?: boolean | undefined;
  readonly context?: OrchestrationMessageContextType | undefined;
  readonly manualContinuationOfRunId?:
    | ClientTurnStartCommand["manualContinuationOfRunId"]
    | undefined;
  readonly creationSource?: ClientTurnStartCommand["creationSource"] | undefined;
  readonly attachments: ReadonlyArray<QueuedThreadAttachment>;
  readonly modelSelection?: ModelSelectionType | undefined;
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart" | "start" | undefined;
  /** Sends "When you return"'s `/compact` ahead of the message, which queues behind it. */
  readonly compactBeforeSend?: boolean | undefined;
  /** Starts a new provider session (`/clear`). */
  readonly freshContext?: boolean | undefined;
  readonly runtimeMode?: RuntimeModeType | undefined;
  readonly interactionMode?: ProviderInteractionModeType | undefined;
  readonly bootstrap?: ClientTurnStartCommand["bootstrap"] | undefined;
  readonly sourceProposedPlan?: ClientTurnStartCommand["sourceProposedPlan"] | undefined;
  readonly titleSeed?: string | undefined;
  readonly creation?: QueuedThreadCreation | undefined;
  readonly deliveryState?: "pending" | "failed" | undefined;
  readonly failureDetail?: string | undefined;
  readonly createdAt: string;
}

export interface ThreadSettingsSnapshot {
  readonly modelSelection: ModelSelectionType;
  readonly runtimeMode: RuntimeModeType;
  readonly interactionMode: ProviderInteractionModeType;
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
function withImplicitFastModeSelection(
  selection: ModelSelectionType,
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }>,
): ModelSelectionType {
  const capabilities = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options || options === undefined
    ? selection
    : { ...selection, options };
}

export function resolveQueuedThreadSettings(
  message: QueuedThreadMessage,
  thread: ThreadSettingsSnapshot,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "showInteractionModeToggle"> & {
      readonly driver?: ServerProvider["driver"];
      readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
    }
  > = [],
): ThreadSettingsSnapshot {
  const selection = message.modelSelection ?? thread.modelSelection;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return {
    // Upstream #55144: a queued Codex turn keeps Persistent like other reasoning efforts.
    modelSelection:
      provider?.driver === "codex"
        ? normalizeQueuedCodexEffort(
            selection,
            provider.models.find((model) => model.slug === selection.model)?.capabilities,
          )
        : withImplicitFastModeSelection(selection, providers),
    runtimeMode: message.runtimeMode ?? thread.runtimeMode,
    interactionMode:
      provider?.showInteractionModeToggle === false
        ? DEFAULT_PROVIDER_INTERACTION_MODE
        : (message.interactionMode ?? thread.interactionMode),
  };
}

export function modelSelectionsEqual(left: ModelSelectionType, right: ModelSelectionType): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null)
  );
}

export function encodeQueuedThreadMessage(message: QueuedThreadMessage): unknown {
  return encodeStoredQueuedThreadMessage({
    schemaVersion: THREAD_OUTBOX_SCHEMA_VERSION,
    ...message,
  });
}

export function decodeQueuedThreadMessage(value: unknown): QueuedThreadMessage {
  const { schemaVersion: _, ...message } = decodeStoredQueuedThreadMessage(value);
  return message;
}

export function outboxIdentityNamespace(
  message: Pick<QueuedThreadMessage, "environmentId" | "identityKey">,
): string {
  return `${message.environmentId}:${encodeURIComponent(message.identityKey ?? ANONYMOUS_OUTBOX_IDENTITY)}`;
}

/** A user-requested retry is distinct from transport replay of the same command. */
export function retryQueuedThreadMessage<Message extends QueuedThreadMessage>(
  message: Message,
  commandId: CommandId,
): Omit<Message, "deliveryState" | "failureDetail"> & { readonly deliveryState: "pending" } {
  const { failureDetail: _failureDetail, deliveryState: _deliveryState, ...pending } = message;
  return { ...pending, commandId, deliveryState: "pending" };
}

export function scopedOutboxThreadKey(
  environmentId: EnvironmentIdType,
  threadId: ThreadIdType,
): string {
  return `${environmentId}:${threadId}`;
}

export function groupQueuedThreadMessages<Message extends QueuedThreadMessage>(
  messages: ReadonlyArray<Message>,
): Record<string, ReadonlyArray<Message>> {
  const deduplicated = new Map<MessageIdType, Message>();
  for (const message of messages) deduplicated.set(message.messageId, message);

  const grouped: Record<string, Array<Message>> = {};
  for (const message of deduplicated.values()) {
    const threadKey = scopedOutboxThreadKey(message.environmentId, message.threadId);
    (grouped[threadKey] ??= []).push(message);
  }
  for (const queue of Object.values(grouped)) {
    queue.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  return grouped;
}

export function flattenQueuedThreadMessages<Message extends QueuedThreadMessage>(
  queues: Record<string, ReadonlyArray<Message>>,
): ReadonlyArray<Message> {
  return Object.values(queues).flat();
}

export function threadOutboxRetryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), THREAD_OUTBOX_MAX_RETRY_DELAY_MS);
}

export type ThreadOutboxDeliveryAction = "wait" | "remove" | "send";

export function resolveThreadOutboxDeliveryAction(input: {
  readonly isCreation: boolean;
  readonly threadExists: boolean;
  readonly shellStatus: EnvironmentShellStatus;
  readonly environmentConnected: boolean;
  /**
   * Set when the shell can leave idle subagent children out: absence alone is not deletion there,
   * only a settled family read without the row is.
   */
  readonly familyRead?: ThreadFamilyRead;
}): ThreadOutboxDeliveryAction {
  if (input.isCreation) {
    if (input.threadExists) return "remove";
    return input.environmentConnected && input.shellStatus === "live" ? "send" : "wait";
  }
  if (!input.threadExists) {
    return input.shellStatus === "live" &&
      (input.familyRead === undefined || input.familyRead === "settled")
      ? "remove"
      : "wait";
  }
  // Relocated from apps/mobile thread-outbox-model.ts; follows upstream #6543 (steer
  // active turns by default), so a busy thread does not gate sends.
  return input.environmentConnected ? "send" : "wait";
}

export type ThreadOutboxDispatchStep =
  | { readonly step: "wait" }
  | { readonly step: "remove" }
  | { readonly step: "retry" }
  | { readonly step: "restore"; readonly reason: string }
  | { readonly step: "send" };

/**
 * Wait for provider and file capabilities before sending. Cleanup does not
 * need config: a creation whose thread exists, or a message whose thread is
 * gone, can still be removed while config loads.
 */
export function resolveThreadOutboxDispatchStep(input: {
  readonly deliveryAction: ThreadOutboxDeliveryAction;
  readonly fileAttachments: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
  /** Null while the environment's server config has not synced yet. */
  readonly serverConfig: { readonly maxFileUploadBytes: number | undefined } | null;
  /** Resolves the restore reason in the client's language. */
  readonly resolve?: M;
}): ThreadOutboxDispatchStep {
  const resolve = input.resolve ?? mSource;
  if (input.deliveryAction !== "send") {
    return { step: input.deliveryAction };
  }
  if (input.serverConfig === null) {
    return { step: "retry" };
  }
  if (input.fileAttachments.length === 0) {
    return { step: "send" };
  }
  const maxBytes = input.serverConfig.maxFileUploadBytes;
  if (maxBytes === undefined) {
    return {
      step: "restore",
      reason: resolve(msg("This server does not support file attachments.")),
    };
  }
  const effectiveMaxBytes = clampFileAttachmentUploadBytes(maxBytes);
  const oversized = input.fileAttachments.find(
    (attachment) => attachment.sizeBytes > effectiveMaxBytes,
  );
  return oversized
    ? {
        step: "restore",
        reason: fileAttachmentTooLargeMessage(oversized.name, effectiveMaxBytes, resolve),
      }
    : { step: "send" };
}

export function isQueuedThreadCreationSendable(message: QueuedThreadMessage): boolean {
  if (!message.creation) return false;
  const hasContent = message.text.trim().length > 0 || message.attachments.length > 0;
  if (!hasContent || message.modelSelection === undefined) return false;
  return (
    message.creation.workspaceMode !== "worktree" ||
    Boolean(message.creation.branch) ||
    message.creation.startsFromRepositoryDefaults === true
  );
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : null;
  }
  return typeof error === "string" ? error : null;
}

/**
 * Only a failure the server actually decided (`OrchestrationDispatchCommandError`,
 * or an authorization rejection) means the payload itself is bad. The other
 * typed failures a queued send can hit are transport-shaped: a socket that
 * dropped mid-request (`RpcClientError` wrapping a Socket read/write/close
 * reason), or an environment that is not connected or not registered. Those
 * are matched by tag, not by message text, because a `SocketReadError` message
 * is just "An error occurred during Read". A wrong answer here restores the
 * pending task into a draft and it disappears from the list.
 */
export function shouldRetryThreadOutboxDelivery(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    switch (error._tag) {
      case "OrchestrationDispatchCommandError":
      case "EnvironmentAuthorizationError":
        return false;
      case "ConnectionTransientError":
      case "RpcClientError":
      case "EnvironmentRpcUnavailableError":
      case "EnvironmentNotRegisteredError":
        return true;
      // A shared upload's failure decides by what made the upload fail.
      case "AttachmentUploadError":
        return "cause" in error && shouldRetryThreadOutboxDelivery(error.cause);
      default:
        break;
    }
  }
  return isTransportConnectionErrorMessage(errorMessage(error));
}

export type ThreadOutboxCommandStage = "settings-sync" | "start-turn";
export type ThreadOutboxFailureAction = "retry" | "fail";

export function resolveThreadOutboxFailureAction(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
}): ThreadOutboxFailureAction {
  // A rejected command ID is answered from its stored receipt, so only transport failures can heal.
  return input.interrupted || shouldRetryThreadOutboxDelivery(input.error) ? "retry" : "fail";
}
