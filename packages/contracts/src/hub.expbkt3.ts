// T3-CUSTOM(expbkt3): the wire types of the hub: a server that lists runners (other T3
// servers it links to), saves copies of their sessions and can continue a stopped
// runner's session elsewhere. Runners run the same build. See docs/operations/hub.md.
import * as Schema from "effect/Schema";

import { AuthEnvironmentScope } from "./auth.ts";
import { EnvironmentId, ProjectId, ThreadId, UserId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestratorMcpImportedMessage } from "./orchestratorMcp.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { HostResourcesSnapshot } from "./resourceTelemetry.ts";

/** Served by every runner to the hub that links to it. */
export const HUB_RUNNER_ROUTE = "/api/hub/runner";
/** Served by the hub to signed-in clients. */
export const HUB_ROUTE = "/api/hub";

export const HubProject = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  /** Matches a project across servers; null for a folder with no remote. */
  repositoryKey: Schema.NullOr(Schema.String),
});
export type HubProject = typeof HubProject.Type;

export const HubRunnerStatus = Schema.Struct({
  platform: Schema.String,
  arch: Schema.String,
  version: Schema.String,
  /** Whether a client must sign in as a person, which members of the hub need. */
  identityRequired: Schema.Boolean,
  resources: HostResourcesSnapshot,
  activeSessions: Schema.Number,
  projects: Schema.Array(HubProject),
});
export type HubRunnerStatus = typeof HubRunnerStatus.Type;

export const HubChanges = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
  nextAfter: Schema.Number,
  /** The runner's log is shorter than the cursor: its database was replaced. */
  reset: Schema.Boolean,
  more: Schema.Boolean,
});
export type HubChanges = typeof HubChanges.Type;

export const HubThreadExport = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  /** Null for a folder with no remote, and while its clone is still running. */
  repositoryKey: Schema.NullOr(Schema.String),
  ownerUserId: Schema.NullOr(UserId),
  memberUserIds: Schema.Array(UserId),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  updatedAt: Schema.String,
  working: Schema.Boolean,
  /** Names the last finished turn, so unchanged code is not packed twice. */
  codeVersion: Schema.NullOr(Schema.String),
  messages: Schema.Array(OrchestratorMcpImportedMessage),
  /** Whether older or longer messages did not fit the copy. */
  truncated: Schema.Boolean,
  /** Set while the runner moves the session itself, or after it did. */
  handoff: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      threadId: Schema.NullOr(ThreadId),
    }),
  ),
});
export type HubThreadExport = typeof HubThreadExport.Type;

const HandoffId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{8,64}$/));

export const HubBundle = Schema.Struct({
  /** Names the refs inside the bundle; a restore needs the same one. */
  packId: HandoffId,
  branch: Schema.NullOr(Schema.String),
  tip: Schema.String,
  snapshot: Schema.String,
});
export type HubBundle = typeof HubBundle.Type;

export const HubAdoptInput = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  handoffId: HandoffId,
  thread: HubThreadExport,
  bundle: Schema.NullOr(HubBundle),
});
export type HubAdoptInput = typeof HubAdoptInput.Type;

export const HubAdoptResult = Schema.Struct({ threadId: ThreadId });
export type HubAdoptResult = typeof HubAdoptResult.Type;

/**
 * A session its first runner must not continue. It is sent before the target answers, with
 * the id the target gives it; `returned` frees the session when the target refused it.
 */
export const HubMovedThread = Schema.Struct({
  threadId: ThreadId,
  handoffId: Schema.String,
  targetEnvironmentId: EnvironmentId,
  targetLabel: Schema.String,
  targetThreadId: ThreadId,
  returned: Schema.Boolean,
});
export type HubMovedThread = typeof HubMovedThread.Type;

export const HubMovedThreads = Schema.Struct({ moved: Schema.Array(HubMovedThread) });
export type HubMovedThreads = typeof HubMovedThreads.Type;

/** Where a runner asks which of its sessions moved while it was down. */
export const HubEnrollment = Schema.Struct({ hubUrl: Schema.String, token: Schema.String });
export type HubEnrollment = typeof HubEnrollment.Type;

export const HubGrantInput = Schema.Struct({
  userId: UserId,
  repositoryKeys: Schema.Array(Schema.String),
});
export type HubGrantInput = typeof HubGrantInput.Type;

/** A person the hub already signed in, for a client that has no Clerk token to show a runner. */
export const HubSignInInput = Schema.Struct({
  userId: UserId,
  scopes: Schema.Array(AuthEnvironmentScope),
});
export type HubSignInInput = typeof HubSignInInput.Type;
export const HubSignInResult = Schema.Struct({ credential: Schema.String });
export type HubSignInResult = typeof HubSignInResult.Type;

export const HubRunner = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** The hub itself, which can run sessions too. */
  isHub: Schema.Boolean,
  online: Schema.Boolean,
  lastSeenAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** Off keeps Auto away from it; its sessions go on. */
  takesSessions: Schema.Boolean,
  platform: Schema.NullOr(Schema.String),
  arch: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  resources: Schema.NullOr(HostResourcesSnapshot),
  activeSessions: Schema.Number,
});
export type HubRunner = typeof HubRunner.Type;

export const HubSavedThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  projectTitle: Schema.String,
  /** When the session last changed on its runner. */
  updatedAt: Schema.String,
  savedAt: Schema.String,
  /** When the files were saved; null when only the chat is. */
  codeSavedAt: Schema.NullOr(Schema.String),
  /** Why the files are not saved. */
  codeNote: Schema.NullOr(Schema.String),
  /** A move the hub began whose target did not answer yet. It can be tried again. */
  moveUnfinished: Schema.Boolean,
  movedTo: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      threadId: Schema.NullOr(ThreadId),
    }),
  ),
});
export type HubSavedThread = typeof HubSavedThread.Type;

export const HubOverview = Schema.Struct({
  enabled: Schema.Boolean,
  /** Whom the server answered, so a browser never reuses another person's access. */
  userId: Schema.NullOr(UserId),
  /** Whether this person may change which runners take sessions. */
  canManage: Schema.Boolean,
  runners: Schema.Array(HubRunner),
});
export type HubOverview = typeof HubOverview.Type;

/** The newest saved sessions of one person. */
export const HubSavedThreads = Schema.Struct({
  threads: Schema.Array(HubSavedThread),
  /** Whether older ones did not fit the asked number. */
  more: Schema.Boolean,
});
export type HubSavedThreads = typeof HubSavedThreads.Type;

export const HubTranscript = Schema.Struct({
  thread: HubSavedThread,
  messages: Schema.Array(OrchestratorMcpImportedMessage),
  truncated: Schema.Boolean,
});
export type HubTranscript = typeof HubTranscript.Type;

export const HubMoveInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  targetEnvironmentId: EnvironmentId,
});
export type HubMoveInput = typeof HubMoveInput.Type;

export const HubMoveResult = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type HubMoveResult = typeof HubMoveResult.Type;

export const HubRunnerUpdateInput = Schema.Struct({
  environmentId: EnvironmentId,
  takesSessions: Schema.Boolean,
});
export type HubRunnerUpdateInput = typeof HubRunnerUpdateInput.Type;

export const HubPairInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** The client has no Clerk token, so the hub names the person to the runner. */
  hubNamesPerson: Schema.optionalKey(Schema.Boolean),
});
export type HubPairInput = typeof HubPairInput.Type;

/** A one-time credential for a client to connect to a runner as its own user. */
export const HubPairResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});
export type HubPairResult = typeof HubPairResult.Type;
