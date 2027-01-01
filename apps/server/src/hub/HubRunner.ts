// T3-CUSTOM(expbkt3): what a server does for the hub that links to it: report its load, hand
// out copies of its sessions, and continue a session of another runner. Every server has
// it; the hub calls its own instance directly and the others over `runnerHttp.ts`.
import {
  CommandId,
  isProviderNativeSubagentThread,
  repositoryGroupingKeyOf,
  ThreadId,
  type HubAdoptInput,
  type HubAdoptResult,
  type HubBundle,
  type HubChanges,
  type HubGrantInput,
  type HubMovedThread,
  type HubRunnerStatus,
  type HubThreadExport,
  type OrchestratorMcpImportedMessage,
  type Project,
  type UserId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import { isEnvironmentIdentityRequired } from "../auth/mcpApprovalPolicy.expbkt3.ts";
import * as ServerConfig from "../config.ts";
import { isOwnerOrMember } from "../orchestration-v2/accessRules.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { HubError, hubFailure } from "./HubError.ts";
import { importedThreadId, markMovedThreads, stopMovedThread } from "./movedThreads.ts";
import { applyFiles, packFiles } from "./sessionFiles.ts";

/** Events read for one page of changes; the sequence key bounds the scan. */
const CHANGE_WINDOW = 5_000;
const FIRST_COPY_DAYS = 30;
/** The limits of a thread import, which a move of the copy must fit. */
const MAX_MESSAGES = 2_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 200_000;

export interface HubRunnerApi {
  readonly status: Effect.Effect<HubRunnerStatus, HubError>;
  /** Sessions changed after `after`. Zero lists the last 30 days. */
  readonly changes: (after: number) => Effect.Effect<HubChanges, HubError>;
  /** Null when the session is gone, or is a subagent's that its parent reports. */
  readonly exportThread: (threadId: ThreadId) => Effect.Effect<HubThreadExport | null, HubError>;
  /** Writes the session's branch and uncommitted files as a git bundle to `outPath`. */
  readonly bundle: (threadId: ThreadId, outPath: string) => Effect.Effect<HubBundle, HubError>;
  readonly adopt: (
    input: HubAdoptInput,
    bundlePath: string | null,
  ) => Effect.Effect<HubAdoptResult, HubError>;
  /** Stops these sessions here: they continue on another runner. */
  readonly fence: (moved: ReadonlyArray<HubMovedThread>) => Effect.Effect<void, HubError>;
  /** Shows this runner's projects to a person who has the same projects on the hub. */
  readonly grant: (input: HubGrantInput) => Effect.Effect<void, HubError>;
}

export class HubRunner extends Context.Service<
  HubRunner,
  HubRunnerApi & {
    /** The repositories of the projects a person owns or is a member of here. */
    readonly repositoryKeysOf: (userId: UserId) => Effect.Effect<ReadonlyArray<string>, HubError>;
  }
>()("t3/hub/HubRunner") {}

const repositoryKeyOf = (project: Pick<Project, "repositoryIdentity"> | undefined) =>
  project?.repositoryIdentity ? repositoryGroupingKeyOf(project.repositoryIdentity) : null;

/** The newest messages that fit an import, oldest first, and whether any did not. */
export const importableMessages = (
  messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly streaming: boolean;
    readonly createdAt: DateTime.Utc;
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
  }>,
): {
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
  readonly truncated: boolean;
} => {
  const kept: Array<OrchestratorMcpImportedMessage> = [];
  let bytes = 0;
  let truncated = messages.length >= MAX_MESSAGES;
  for (const message of messages.toReversed()) {
    if (
      message.streaming ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.text.trim() === ""
    )
      continue;
    const copy: OrchestratorMcpImportedMessage = {
      role: message.role === "user" ? "user" : "assistant",
      text: message.text.slice(0, MAX_MESSAGE_LENGTH),
      createdAt: DateTime.formatIso(message.createdAt),
    };
    bytes += Buffer.byteLength(JSON.stringify(copy)) + 1;
    if (bytes > MAX_MESSAGE_BYTES || kept.length === MAX_MESSAGES) {
      truncated = true;
      break;
    }
    truncated ||= message.text.length > MAX_MESSAGE_LENGTH;
    kept.push(copy);
  }
  return { messages: kept.reverse(), truncated };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resources = yield* HostResources.HostResources;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const imports = yield* ThreadImportService.ThreadImportService;
  const git = yield* HandoffGit.HandoffGit;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const home = yield* HostProcess.HomeDirectory;

  // Resolving an identity can start git, so one answer serves a minute of polls.
  const [listProjects, forgetProjects] = yield* Effect.cachedInvalidateWithTTL(
    projects.listPage({ cursor: 0, limit: 1_000 }).pipe(
      Effect.map((page) => page.projects.filter((project) => project.deletedAt === null)),
      Effect.mapError(hubFailure("The projects could not be read.")),
    ),
    Duration.minutes(1),
  );

  const status: HubRunnerApi["status"] = Effect.gen(function* () {
    const live = providerSessions.listLive === undefined ? [] : yield* providerSessions.listLive();
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(hubFailure("The settings could not be read.")),
    );
    return {
      platform,
      arch,
      version: packageJson.version,
      identityRequired: isEnvironmentIdentityRequired(current.environmentUserIdentityMode),
      resources: yield* resources.read,
      activeSessions: live.length,
      projects: (yield* listProjects).map((project) => ({
        projectId: project.id,
        title: project.title,
        repositoryKey: repositoryKeyOf(project),
      })),
    };
  }).pipe(Effect.withSpan("HubRunner.status"));

  const changes: HubRunnerApi["changes"] = Effect.fn("HubRunner.changes")(
    function* (after) {
      const [head] = yield* sql<{ readonly sequence: number | null }>`
        SELECT MAX(sequence) AS sequence FROM orchestration_events
      `;
      const headSequence = head?.sequence ?? 0;
      if (after > headSequence) return { threadIds: [], nextAfter: 0, reset: true, more: true };
      if (after === 0) {
        const since = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { days: FIRST_COPY_DAYS }),
        );
        // Joining from the project ids seeks (project_id, updated_at) instead of scanning rows.
        const rows = yield* sql<{ readonly threadId: string }>`
          SELECT thread.thread_id AS "threadId"
          FROM (SELECT DISTINCT project_id FROM orchestration_v2_projection_threads) AS project
          CROSS JOIN orchestration_v2_projection_threads AS thread
          WHERE thread.project_id = project.project_id AND thread.updated_at > ${since}
        `;
        return {
          threadIds: rows.map((row) => ThreadId.make(row.threadId)),
          nextAfter: headSequence,
          reset: false,
          more: false,
        };
      }
      const rows = yield* sql<{
        readonly kind: string;
        readonly streamId: string;
        readonly sequence: number;
      }>`
        SELECT aggregate_kind AS kind, stream_id AS "streamId", sequence
        FROM orchestration_events
        WHERE sequence > ${after}
        ORDER BY sequence
        LIMIT ${CHANGE_WINDOW}
      `;
      return {
        threadIds: [
          ...new Set(rows.flatMap((row) => (row.kind === "thread" ? [row.streamId] : []))),
        ].map((id) => ThreadId.make(id)),
        nextAfter: rows.at(-1)?.sequence ?? after,
        reset: false,
        more: rows.length === CHANGE_WINDOW,
      };
    },
    Effect.mapError(hubFailure("The changed sessions could not be read.")),
  );

  /** Reads the list again when it misses: the project can be newer than the kept list. */
  const findProject = Effect.fn("HubRunner.findProject")(function* (
    matches: (project: Project) => boolean,
  ) {
    const known = (yield* listProjects).find(matches);
    if (known !== undefined) return known;
    yield* forgetProjects;
    return (yield* listProjects).find(matches);
  });
  const projectOf = (projectId: Project["id"]) =>
    findProject((project) => project.id === projectId);

  const exportThread: HubRunnerApi["exportThread"] = Effect.fn("HubRunner.exportThread")(
    function* (threadId) {
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(hubFailure("The session could not be read.")));
      if (shell === null || shell.deletedAt !== null || isProviderNativeSubagentThread(shell)) {
        return null;
      }
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: MAX_MESSAGES,
        })
        .pipe(Effect.mapError(hubFailure("The chat could not be read.")));
      const project = yield* projectOf(shell.projectId);
      const completedAt = shell.latestRunCompletedAt;
      const handoff = shell.handoff?.state === "failed" ? null : (shell.handoff ?? null);
      return {
        threadId,
        title: shell.title,
        projectId: shell.projectId,
        projectTitle: project?.title ?? "",
        repositoryKey: repositoryKeyOf(project),
        ownerUserId: shell.ownerUserId ?? null,
        memberUserIds: shell.memberUserIds ?? [],
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        updatedAt: DateTime.formatIso(shell.updatedAt),
        working: shell.activeRunId !== null,
        codeVersion: completedAt == null ? null : DateTime.formatIso(completedAt),
        ...importableMessages(messages),
        handoff:
          handoff === null
            ? null
            : {
                environmentId: handoff.environmentId,
                label: handoff.label,
                threadId: handoff.state === "departed" ? handoff.threadId : null,
              },
      };
    },
  );

  const bundle: HubRunnerApi["bundle"] = Effect.fn("HubRunner.bundle")(
    function* (threadId, outPath) {
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(hubFailure("The session could not be read.")));
      if (shell === null) {
        return yield* new HubError({ reason: "not_found", message: "The session is gone." });
      }
      const cwd = shell.worktreePath ?? (yield* projectOf(shell.projectId))?.workspaceRoot;
      if (cwd === undefined) {
        return yield* new HubError({ reason: "code", message: "The session has no folder." });
      }
      return yield* packFiles(cwd, outPath).pipe(
        Effect.provideService(HandoffGit.HandoffGit, git),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
    },
  );

  const unpack = Effect.fn("HubRunner.unpack")(function* (
    project: Project,
    handoffId: string,
    code: HubBundle,
    bundlePath: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(hubFailure("The settings could not be read.")),
    );
    const parent = resolveWorktreesDirectory(
      current.worktreesDirectory,
      config.worktreesDir,
      path,
      home,
    );
    if (parent === null) {
      return yield* new HubError({
        reason: "code",
        message: "The worktree folder of this runner is not usable.",
      });
    }
    const worktreePath = path.join(
      parent,
      path.basename(project.workspaceRoot),
      `moved-${handoffId.slice(0, 8)}`,
    );
    const applied = yield* applyFiles(code, {
      repoRoot: project.workspaceRoot,
      worktreePath,
      bundlePath,
      submodules: resolveProjectSettings(current, project.id).settings.worktreeSubmodules,
    }).pipe(Effect.provideService(HandoffGit.HandoffGit, git));
    return { worktreePath, branch: applied.branch, undo: applied.undo };
  });

  const adopt: HubRunnerApi["adopt"] = Effect.fn("HubRunner.adopt")(function* (input, bundlePath) {
    const { thread, handoffId } = input;
    const source = {
      environmentId: input.sourceEnvironmentId,
      threadId: thread.threadId,
      handoffId,
    };
    // Looked up first: a refusal below then proves that an earlier try left nothing here.
    const existing = yield* importedThreadId(source).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.flatMap(threads.getThreadShell),
      Effect.mapError(hubFailure("The moved session could not be read.")),
    );
    const project = yield* findProject((candidate) =>
      existing === null
        ? thread.repositoryKey !== null && repositoryKeyOf(candidate) === thread.repositoryKey
        : candidate.id === existing.projectId,
    );
    const projectId = existing?.projectId ?? project?.id;
    if (projectId === undefined) {
      return yield* new HubError({
        reason: "no_project",
        message: `That runner has no project for the repository of "${thread.projectTitle}". Add it there, then move the session again.`,
      });
    }
    const code = input.bundle;
    const imported = yield* imports
      .importThread({
        source,
        projectId,
        title: thread.title.trim() || "Moved session",
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        messages: [...thread.messages],
        linkOrigin: undefined,
        ...(code === null || bundlePath === null || project === undefined
          ? {}
          : { workspace: () => unpack(project, handoffId, code, bundlePath) }),
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "HubError" ? error : hubFailure(error.message)(error),
        ),
      );
    const { threadId } = imported;
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(hubFailure("The moved session could not be read.")));
    const members = new Set(shell?.memberUserIds ?? []);
    const share = (command: Parameters<typeof orchestrator.dispatch>[0]) =>
      orchestrator
        .dispatch(command)
        .pipe(Effect.mapError(hubFailure("The moved session could not be given to its owner.")));
    if (thread.ownerUserId !== null && shell?.ownerUserId !== thread.ownerUserId) {
      yield* share({
        type: "thread.owner.transfer",
        commandId: CommandId.make(`command:hub-move:${threadId}:owner`),
        threadId,
        userId: thread.ownerUserId,
      });
      members.add(thread.ownerUserId);
    }
    for (const userId of thread.memberUserIds) {
      if (members.has(userId)) continue;
      yield* share({
        type: "thread.member.add",
        commandId: CommandId.make(`command:hub-move:${threadId}:member:${userId}`),
        threadId,
        userId,
      });
    }
    return { threadId };
  });

  const grant: HubRunnerApi["grant"] = Effect.fn("HubRunner.grant")(function* (input) {
    const keys = new Set(input.repositoryKeys);
    for (const project of yield* listProjects) {
      const key = repositoryKeyOf(project);
      if (key === null || !keys.has(key) || isOwnerOrMember(project, input.userId)) continue;
      yield* projects
        .dispatch({
          type: "project.member.add",
          commandId: CommandId.make(`command:hub-grant:${project.id}:${input.userId}`),
          projectId: project.id,
          userId: input.userId,
        })
        .pipe(Effect.mapError(hubFailure("The project could not be shared.")));
    }
  });

  const repositoryKeysOf: HubRunner["Service"]["repositoryKeysOf"] = Effect.fn(
    "HubRunner.repositoryKeysOf",
  )(function* (userId) {
    const all = yield* listProjects;
    return [
      ...new Set(
        all.flatMap((project) => {
          const key = isOwnerOrMember(project, userId) ? repositoryKeyOf(project) : null;
          return key === null ? [] : [key];
        }),
      ),
    ];
  });

  const fence: HubRunner["Service"]["fence"] = Effect.fn("HubRunner.fence")(
    function* (moved) {
      yield* markMovedThreads(orchestrator, moved);
      for (const move of moved) {
        if (!move.returned) yield* stopMovedThread(orchestrator, move);
      }
    },
    Effect.mapError(hubFailure("A moved session could not be stopped.")),
  );

  return HubRunner.of({
    status,
    changes,
    exportThread,
    bundle,
    adopt,
    grant,
    repositoryKeysOf,
    fence,
  });
});

export const layer = Layer.effect(HubRunner, make);
