/**
 * T3-CUSTOM(expbkt3): Tool definitions for the experimental T3 MCP control
 * plane. Kept separate from upstream MCP toolkits for clean merges.
 */
import {
  ModelSelection,
  OrchestratorMcpFailure,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  ProjectScript,
  RuntimeMode,
  ServerSettingsPatch,
  ThreadId,
  ThreadPriority,
  THREAD_CUSTOM_GROUP_MAX_LENGTH,
  // T3-CUSTOM(expbkt3): the shared custom-group registry and its colours.
  THREAD_CUSTOM_GROUP_COLOR_IDS,
  // T3-CUSTOM(expbkt3): Linear tags on a session.
  THREAD_LINEAR_LINKS_MAX,
  // T3-CUSTOM(expbkt3): review comments on assistant messages in chat.
  THREAD_COMMENT_MAX_BODY_LENGTH,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// T3-CUSTOM(expbkt3): the fork's thread-only tools hide from outside clients.
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { ClerkDirectory } from "../../../auth/ClerkDirectory.ts";
import { ServerConfig } from "../../../config.ts";
import { GitWorkflowService } from "../../../git/GitWorkflowService.ts";
import { TurnStartBootstrap } from "../../../orchestration-v2/turnStartBootstrap.expbkt3.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestrationAccessControl } from "../../../orchestration-v2/Services/AccessControl.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration-v2/Services/ProjectionSnapshotQuery.ts";
// T3-CUSTOM(expbkt3): agent-rendered UI surfaces in chat.
import { AgentUiService } from "../../../agentui/AgentUiService.ts";
// T3-CUSTOM(expbkt3): review comments on assistant messages in chat.
import { ThreadCommentsService } from "../../../threadcomments/ThreadCommentsService.ts";
// T3-CUSTOM(expbkt3): user presence for agents deciding how to reach the human.
import { UserPresenceService } from "../../../presence/UserPresenceService.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { JsonToolResult } from "../../jsonToolResult.expbkt3.ts";

export class T3ControlToolError extends Schema.TaggedError<T3ControlToolError>()(
  "T3ControlToolError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/**
 * Every control tool declares who may call it through McpToolAccess, whose
 * refusals are OrchestratorMcpFailure and whose caller checks read threads.
 */
const T3ControlFailure = Schema.Union([T3ControlToolError, OrchestratorMcpFailure]);

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectionSnapshotQuery,
  TurnStartBootstrap,
  OrchestrationAccessControl,
  SecureRandom.SecureRandom,
];
const agentUiDependencies = [...dependencies, AgentUiService];
const threadCommentsDependencies = [...dependencies, ThreadCommentsService];
const userPresenceDependencies = [...dependencies, UserPresenceService];
const configurationDependencies = [...dependencies, ProviderRegistry, ServerSettingsService];
const ownershipDependencies = [ClerkDirectory, ServerConfig];
// T3-CUSTOM(expbkt3): t3_create_project and t3_update_project write the
// project's settings override entry.
const projectDependencies = [
  ...dependencies,
  ...ownershipDependencies,
  Path.Path,
  WorkspacePaths.WorkspacePaths,
  ServerSettingsService,
];
const updateProjectDependencies = [...dependencies, ServerSettingsService];
// T3-CUSTOM(expbkt3): the custom-group tools read and write the registry in
// server settings.
const groupRegistryDependencies = [...dependencies, ServerSettingsService];
const sessionDependencies = [...dependencies, ...ownershipDependencies];
const sessionCreationDependencies = [
  ...sessionDependencies,
  GitWorkflowService,
  ServerSettingsService,
];

// Base of a new worktree: the repository's checked-out branch, or a named one,
// read locally or from origin.
const WorktreeBaseRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("repository-default"),
    source: Schema.optional(Schema.Literals(["local", "origin"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("branch"),
    source: Schema.optional(Schema.Literals(["local", "origin"])),
    branch: Schema.String,
  }),
]);

const described = <S extends Schema.Top>(schema: S, description: string): S =>
  schema.annotate({ description }) as S;

const optionalSessionId = {
  sessionId: Schema.optional(ThreadId).pipe(
    Schema.annotateKey({
      description:
        "T3 session/thread ID. User-bound agents may target any accessible session or omit this for their current session.",
    }),
  ),
};

// Every control tool acts inside this T3 server, so none is open-world. MCP
// reads a missing destructiveHint as true, so changes that lose nothing say so.
const readonlyTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false) as T;

/** Changes something without losing anything: a message, a tag, a setting of one session. */
const mutatingTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

/** Can delete or replace something a person cannot get back. */
const destructiveTool = <T extends Tool.Any>(tool: T): T =>
  mutatingTool(tool).annotate(Tool.Destructive, true) as T;

export const T3ListSessionsTool = readonlyTool(
  Tool.make("t3_list_sessions", {
    description:
      "List T3 Code sessions with project, model, mode, provider session status, human-attention reasons, and latest turn summary, newest change first. A result with more sessions than limit returns nextCursor; pass it as cursor for the next page. User-bound agents see every session accessible to that user; external operators see all sessions. To see what waits on a person, prefer t3_inbox; to find a session by title, ticket or pull request, prefer t3_find_sessions.",
    parameters: Schema.Struct({
      includeArchived: Schema.optional(
        described(
          Schema.Boolean,
          "Include archived sessions accessible to the caller. External operators may access every archived session.",
        ),
      ),
      attentionOnly: Schema.optional(
        described(
          Schema.Boolean,
          "When true, return only sessions currently requiring human attention: an open question or approval, or a plan or failure in a session that is not snoozed or settled. Prefer t3_inbox, which also returns each question's options and the call that answers it.",
        ),
      ),
      limit: Schema.optional(
        described(Schema.Int, "Maximum sessions to return, from 0 through 500. Defaults to 100."),
      ),
      // T3-CUSTOM(expbkt3): custom sidebar group facet.
      customGroup: Schema.optional(
        described(
          Schema.String,
          "Return only sessions filed in this custom group (the shared label shown in the sidebar's Custom view). Matched exactly but case-insensitively; sessions with no group never match.",
        ),
      ),
      // T3-CUSTOM(expbkt3): paging and compact output (TEC-1818).
      cursor: Schema.optional(
        described(
          Schema.String,
          "The nextCursor of a previous result, to read the next page in the same order (newest change first). Pass the same filters again.",
        ),
      ),
      detail: Schema.optional(
        described(
          Schema.Literals(["compact", "full"]),
          "compact (the default) replaces each session's linearLinks list with linearLinkCount; full returns the linearLinks list.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "List T3 sessions"),
);

export const T3GetSessionTool = readonlyTool(
  Tool.make("t3_get_session", {
    description:
      "Inspect an accessible T3 Code session deeply: metadata, provider session status, recent messages, activities, proposed plans, and checkpoints. Omit sessionId for the caller's current session. For where a session stands, prefer the shorter t3_session_brief. The result stays under about 60,000 characters: long messages, plan text and tool payloads are cut, only the newest plan keeps its text, and `omitted` lists what was cut. Read full history with t3_thread_read.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      messageLimit: Schema.optional(
        described(Schema.Int, "Maximum recent messages to include, capped at 200. Defaults to 30."),
      ),
      activityLimit: Schema.optional(
        described(
          Schema.Int,
          "Maximum recent activity records to include, capped at 300. Defaults to 50.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect T3 session"),
);

export const T3ListProjectsTool = readonlyTool(
  Tool.make("t3_list_projects", {
    description:
      "List T3 Code projects/workspaces, including IDs, roots, repository identity, default model, scripts, and active session counts. Use a projectId when creating a session.",
    parameters: Schema.Struct({
      includeArchived: Schema.optional(
        described(
          Schema.Boolean,
          "Include projects that currently appear only in archived sessions and are accessible to the caller.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "List T3 projects"),
);

export const T3SendPromptTool = mutatingTool(
  Tool.make("t3_send_prompt", {
    description:
      "Send or steer a prompt in a T3 Code session through the same durable orchestration path as the UI. Optionally change the model, sandbox/runtime mode, or plan/default interaction mode for this turn. Prefer t3_send_message, which will not lose a question or approval the session has open.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      prompt: described(
        Schema.String,
        "The user message to send. State the desired outcome and any constraints clearly.",
      ),
      modelSelection: Schema.optional(ModelSelection).pipe(
        Schema.annotateKey({
          description:
            "Optional provider instance, model slug, and model options for this turn. Discover valid values with t3_get_configuration.",
        }),
      ),
      runtimeMode: Schema.optional(
        described(
          RuntimeMode,
          "Optional execution/sandbox mode for this turn, including full-access where supported.",
        ),
      ),
      interactionMode: Schema.optional(
        described(
          ProviderInteractionMode,
          "Optional interaction mode for this turn: plan for planning only, or default for implementation.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Send T3 prompt"),
);

export const T3UpdateSessionTool = mutatingTool(
  Tool.make("t3_update_session", {
    description:
      "Update T3 session metadata and defaults. Supports title, Linear issue tag, custom group, priority, model selection, runtime/sandbox mode, interaction mode (plan/default), and branch. Only supplied fields change. Use it to name the session once you know what the work is and to file it in a custom sidebar group; tag Linear items with t3_link_linear and pull requests with link_pull_request.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      title: Schema.optional(
        described(
          Schema.String,
          "New concise session title. Keep it aligned with the session's current objective.",
        ),
      ),
      modelSelection: Schema.optional(ModelSelection).pipe(
        Schema.annotateKey({
          description:
            "New default provider instance, model slug, and model options. Discover valid values with t3_get_configuration.",
        }),
      ),
      runtimeMode: Schema.optional(
        described(RuntimeMode, "New default execution/sandbox mode for future turns."),
      ),
      interactionMode: Schema.optional(
        described(
          ProviderInteractionMode,
          "New default interaction mode: plan for planning only, or default for implementation.",
        ),
      ),
      branch: Schema.optional(
        described(
          Schema.NullOr(Schema.String),
          "New source-control branch metadata, or null to clear it.",
        ),
      ),
      // T3-CUSTOM(expbkt3): session priority.
      priority: Schema.optional(
        described(
          Schema.NullOr(ThreadPriority),
          "New session priority: 0 (P0, highest) through 4 (P4, lowest), or null to clear it.",
        ),
      ),
      // T3-CUSTOM(expbkt3): the Linear ticket this session answers to.
      linearIssueUrl: Schema.optional(
        described(
          Schema.NullOr(Schema.String),
          "Linear issue URL to make this session's main issue tag (it moves to the front of the session's Linear tags, added if missing), for example https://linear.app/acme/issue/ENG-42, or null to remove every Linear tag. Prefer t3_link_linear, which takes several issues and projects at once, and t3_unlink_linear to remove one tag. Only linear.app issue URLs are accepted.",
        ),
      ),
      // T3-CUSTOM(expbkt3): custom sidebar group.
      customGroup: Schema.optional(
        described(
          Schema.NullOr(Schema.String),
          `Custom group to file this session under, or null to remove it from its group. A custom group is a shared label that groups sessions in the sidebar's Custom view and in the Group filter; every client and agent sees the same placement. Labels are matched case-insensitively, so reuse an existing label (see t3_list_sessions) to join a group. 1 to ${THREAD_CUSTOM_GROUP_MAX_LENGTH} characters.`,
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Update T3 session"),
);

export const T3SessionActionTool = destructiveTool(
  Tool.make("t3_session_action", {
    description:
      "Perform a lifecycle action on a T3 session: interrupt the active turn, stop/restart its provider, archive/unarchive, settle/activate, snooze/unsnooze, or delete. Archive and unarchive are idempotent: a session already in that state returns success with changed: false.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      action: described(
        Schema.Literals([
          "interrupt",
          "stop",
          "restart",
          "archive",
          "unarchive",
          "settle",
          "activate",
          "snooze",
          "unsnooze",
          "delete",
        ]),
        "Lifecycle action to perform. delete is irreversible; snooze additionally requires snoozedUntil.",
      ),
      snoozedUntil: Schema.optional(
        described(
          Schema.String,
          "ISO-8601 wake time required for the snooze action, for example 2026-07-27T09:00:00.000Z.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    // TEC-1819: archive/unarchive record no-op outcomes as command receipts.
    dependencies: [...dependencies, CommandReceiptStore.CommandReceiptStoreV2],
  }).annotate(Tool.Title, "Control T3 session lifecycle"),
);

export const T3RespondApprovalTool = destructiveTool(
  Tool.make("t3_respond_approval", {
    description:
      "Resolve a pending provider approval in a T3 session. Obtain requestId and allowed decisions from t3_get_session before responding. Prefer t3_answer, which reads the open request itself.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      requestId: described(
        Schema.String,
        "Pending approval request ID obtained from t3_get_session.",
      ),
      decision: described(
        ProviderApprovalDecision,
        "One of the exact decisions allowed by the pending approval request.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Respond to T3 approval"),
);

export const T3RespondUserInputTool = mutatingTool(
  Tool.make("t3_respond_user_input", {
    description:
      "Answer a pending structured user-input request in a T3 session. Obtain requestId and question IDs/options from t3_get_session. Prefer t3_answer, which takes an option number or label and reads the open request itself.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      requestId: described(
        Schema.String,
        "Pending user-input request ID obtained from t3_get_session.",
      ),
      answers: described(
        ProviderUserInputAnswers,
        "Answers keyed by the exact question IDs returned by t3_get_session.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Answer T3 user input"),
);

export const T3CreateProjectTool = mutatingTool(
  Tool.make("t3_create_project", {
    description:
      "Register a workspace as a T3 Code project so an external operator can bootstrap a fresh server before creating sessions. The workspace must already be a directory unless createWorkspaceRootIfMissing is explicitly enabled. Reusing an active workspace returns that project instead of creating a duplicate.",
    parameters: Schema.Struct({
      workspaceRoot: described(
        Schema.String,
        "Absolute workspace directory or a path supported by this T3 host, such as ~/repos/example.",
      ),
      title: Schema.optional(
        described(
          Schema.String,
          "Concise project title. Defaults to the normalized workspace directory name.",
        ),
      ),
      createWorkspaceRootIfMissing: Schema.optional(
        described(
          Schema.Boolean,
          "Create the directory recursively when it does not exist. Defaults to false.",
        ),
      ),
      defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)).pipe(
        Schema.annotateKey({
          description:
            "Optional project default provider/model selection, or null to inherit the server default. Discover valid values with t3_get_configuration.",
        }),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: projectDependencies,
  })
    .annotate(Tool.Title, "Create T3 project")
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const T3UpdateProjectTool = destructiveTool(
  Tool.make("t3_update_project", {
    description:
      "Update an existing T3 project, including its default agent model and project actions. External operators only; omitted fields remain unchanged.",
    parameters: Schema.Struct({
      projectId: described(Schema.String, "Target project ID obtained from t3_list_projects."),
      title: Schema.optional(described(Schema.String, "Optional replacement project title.")),
      defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)).pipe(
        Schema.annotateKey({
          description:
            "Optional project agent model/options override, written to the project's settings overrides; null removes it so new sessions inherit the host default.",
        }),
      ),
      scripts: Schema.optional(Schema.Array(ProjectScript)).pipe(
        Schema.annotateKey({
          description:
            "Optional complete project-action list. At most one action should enable runOnWorktreeCreate.",
        }),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: updateProjectDependencies,
  }).annotate(Tool.Title, "Update T3 project"),
);

export const T3CreateSessionTool = mutatingTool(
  Tool.make("t3_create_session", {
    description:
      "Create a user-owned T3 Code session in an accessible project and optionally start its first prompt. Available to user-bound provider sessions, personal external users, and external operators. The new session is tagged with your session's audience — its owner and everyone tagged on it — so delegated work stays visible to the people who asked for it; override with tagUserIds or inheritParentTags. An omitted model, runtimeMode or interactionMode follows the project's saved new-thread defaults, then the host's — including the host's starting mode, which may be plan; pass interactionMode: \"default\" to force build mode. For a one-call start with a project name and a model alias, prefer t3_start_session.",
    parameters: Schema.Struct({
      projectId: described(Schema.String, "Target project ID obtained from t3_list_projects."),
      title: Schema.optional(
        described(Schema.String, "Concise initial session title. Inferred from prompt if omitted."),
      ),
      prompt: Schema.optional(
        described(
          Schema.String,
          "Optional first user message. When present, starts the first turn.",
        ),
      ),
      modelSelection: Schema.optional(ModelSelection).pipe(
        Schema.annotateKey({
          description:
            "Initial provider instance, model slug, and model options. Defaults to the project's saved default model and options, then the host's. Discover valid values with t3_get_configuration.",
        }),
      ),
      runtimeMode: Schema.optional(
        described(
          RuntimeMode,
          "Initial execution/sandbox mode. Defaults to the project's saved permissions default, then the host's.",
        ),
      ),
      interactionMode: Schema.optional(
        described(
          ProviderInteractionMode,
          "Initial plan or default (build) interaction mode. Defaults to the project's saved starting mode, then the host's, which may be plan.",
        ),
      ),
      branch: Schema.optional(
        described(Schema.NullOr(Schema.String), "Optional source-control branch metadata."),
      ),
      worktreePath: Schema.optional(
        described(
          Schema.NullOr(Schema.String),
          "Optional existing worktree path. Omit to inherit the calling session's workspace; see workspace.",
        ),
      ),
      workspace: Schema.optional(
        described(
          Schema.Union([
            Schema.Struct({ mode: Schema.Literal("local") }),
            Schema.Struct({
              mode: Schema.Literal("existing-worktree"),
              path: Schema.String,
              branch: Schema.optional(Schema.String),
            }),
            Schema.Struct({
              mode: Schema.Literal("new-worktree"),
              baseRef: Schema.optional(WorktreeBaseRef),
              newBranch: Schema.optional(Schema.String),
            }),
          ]),
          // T3-CUSTOM(expbkt3): the default is now inherited from the calling
          // session, so this description is the only place a calling model
          // learns how to ask for an isolated tree.
          "Optional workspace override. Omit and the new session works where yours does: your own worktree when it targets your repository, otherwise one worktree shared by every session you create in that repository. Pass {mode: 'new-worktree'} when this session needs a tree of its own — for example when several children will edit the same repository in parallel.",
        ),
      ),
      // T3-CUSTOM(expbkt3): session priority.
      priority: Schema.optional(
        described(
          ThreadPriority,
          "Optional session priority: 0 (P0, highest) through 4 (P4, lowest). Omit to leave the session unprioritised.",
        ),
      ),
      // T3-CUSTOM(expbkt3): custom sidebar group at creation time.
      customGroup: Schema.optional(
        described(
          Schema.String,
          `Optional custom group to file the new session under: a shared label that groups sessions in the sidebar's Custom view. Agents may file the sessions they create, for example under the feature or ticket they are fanning out. Matched case-insensitively against existing labels; 1 to ${THREAD_CUSTOM_GROUP_MAX_LENGTH} characters. Omit to file it under its parent session's group, or, for a top-level session, under the host's default group for new sessions (ungrouped when none is set).`,
        ),
      ),
      // T3-CUSTOM(expbkt3): BEGIN — session lineage. The description is
      // load-bearing: it is the only guidance the calling model receives about
      // when nesting is the wrong choice.
      createAsChild: Schema.optional(
        described(
          Schema.Boolean,
          "Whether this session is filed under yours in the sidebar. Defaults to true, so work you fan out stays visible as your subtree. Pass false when the new session is independent work that should stand on its own at the top level.",
        ),
      ),
      parentSessionId: Schema.optional(
        described(
          Schema.String,
          "Optional explicit parent session ID, for building a tree you are not the root of. Defaults to the calling session. Cannot be combined with createAsChild: false.",
        ),
      ),
      // T3-CUSTOM(expbkt3): END
      // T3-CUSTOM(expbkt3): BEGIN — inherited tagging. The default is
      // inheritance, so these two only exist for the cases where the new
      // session's audience genuinely differs from the calling session's.
      tagUserIds: Schema.optional(
        described(
          Schema.Array(Schema.String),
          "Users to tag on the new session, as T3 user IDs or email addresses. Replaces the tags inherited from your session unless you also pass inheritParentTags: true. Tagged users see the session in their own sidebar.",
        ),
      ),
      inheritParentTags: Schema.optional(
        described(
          Schema.Boolean,
          "Whether the new session inherits your session's audience — its owner plus everyone tagged on it. Defaults to true so delegated work stays visible to the people who asked for it. Pass false to keep the session to yourself, or combine with tagUserIds to add people on top of the inherited set.",
        ),
      ),
      // T3-CUSTOM(expbkt3): END
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: sessionCreationDependencies,
  }).annotate(Tool.Title, "Create T3 session"),
);

export const T3DispatchCommandTool = destructiveTool(
  Tool.make("t3_dispatch_command", {
    description:
      "External-operator escape hatch for advanced T3 automation. Dispatch any validated OrchestrationCommand through T3's durable command gate. Not available to an in-session agent; prefer the focused tools whenever possible. To archive, unarchive, delete, stop, restart, interrupt, settle, snooze or unsnooze a session, use t3_session_action instead: it builds the command and is safe to retry. For a web app action's exact input schema, use t3_ui_get_tool. A wrong command returns its required fields and an example.",
    parameters: Schema.Struct({
      // Schema.Unknown drops a schema-level description in the generated JSON
      // schema, so annotate the key instead — the agent needs to be told what
      // to pass here.
      command: Schema.Unknown.pipe(
        Schema.annotateKey({
          description:
            'A complete OrchestrationCommand object, for example {"type":"thread.archive","commandId":"mcp:<unique-id>","threadId":"<session id>"}. commandId is a new unique string you choose.',
        }),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Dispatch advanced T3 command"),
);

export const T3SubmitPlanTool = mutatingTool(
  Tool.make("t3_submit_plan", {
    description:
      "Submit a Markdown or HTML plan to an accessible T3 Code session. The plan becomes the session's actionable proposed plan and opens in T3's built-in plan review, where it can be commented on, approved, or implemented through T3's normal durable turn path.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      format: described(
        Schema.Literals(["md", "html"]),
        "Plan document type: md for Markdown or html for a self-contained HTML plan.",
      ),
      content: described(
        Schema.String,
        "Complete plan document, stored as the session's proposed plan.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: [...dependencies, ServerSettingsService],
  }).annotate(Tool.Title, "Submit plan for review"),
);

export const T3GetConfigurationTool = readonlyTool(
  Tool.make("t3_get_configuration", {
    description:
      "Discover T3 Code's redacted server configuration and live provider catalog, including enabled provider instances, installed/auth status, model slugs, model capabilities/options, and the current text-generation default. Secrets and the external MCP API key are never returned.",
    parameters: Schema.Struct({
      refreshProviders: Schema.optional(
        described(
          Schema.Boolean,
          "Refresh provider install/auth/model status before returning. Defaults to false for a fast cached response.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: configurationDependencies,
  }).annotate(Tool.Title, "Get T3 configuration and model catalog"),
);

export const T3UpdateServerSettingsTool = destructiveTool(
  Tool.make("t3_update_server_settings", {
    description:
      "External-operator-only settings control. Apply a validated server settings patch through the same persistence service as the UI. Use t3_get_configuration first. The result is redacted, and rotating or disabling external MCP access can immediately invalidate this credential.",
    parameters: Schema.Struct({
      patch: described(
        ServerSettingsPatch,
        "Validated partial ServerSettings update. Only included fields change.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: configurationDependencies,
  }).annotate(Tool.Title, "Update T3 server settings"),
);

// T3-CUSTOM(expbkt3): BEGIN — session lineage as an explicit pair of verbs.
// One tri-state field would be terser, but an agent reorganising a workspace
// has to be able to reach "detach" without emitting a literal null, and a tool
// named for what it does is far likelier to be picked correctly.
export const T3LinkSessionTool = mutatingTool(
  Tool.make("t3_link_session", {
    description:
      "File one T3 session under another, so it renders nested beneath its parent in the sidebar. Use this to organise related work — for example, grouping sessions you fanned out across repositories under the session coordinating them, including sessions running on other machines. The session's own children move with it. Lineage must stay a tree: a session cannot be filed under itself or under any of its own descendants.",
    parameters: Schema.Struct({
      sessionId: described(Schema.String, "Session to move."),
      parentSessionId: described(
        Schema.String,
        "Session it should be filed under. Must not be the session itself or one of its descendants.",
      ),
      parentEnvironmentId: Schema.optional(
        described(
          Schema.String,
          "Environment the parent session lives on. Omit when it is on this one, which is the usual case; pass it to file a session under work running on another machine.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Link T3 session to a parent"),
);

export const T3UnlinkSessionTool = mutatingTool(
  Tool.make("t3_unlink_session", {
    description:
      "Detach a T3 session from its parent so it returns to the top level of the sidebar. Its own child sessions stay attached to it and move with it. Safe to call on a session that already has no parent.",
    parameters: Schema.Struct({
      sessionId: described(Schema.String, "Session to detach from its parent."),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Unlink T3 session from its parent"),
);
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — Linear tags on a session, a pair of verbs like
// link_pull_request / unlink_pull_request. A session carries several tags.
const linearUrls = (description: string) =>
  described(
    Schema.Array(Schema.String).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(THREAD_LINEAR_LINKS_MAX),
    ),
    description,
  );

export const T3LinkLinearTool = mutatingTool(
  Tool.make("t3_link_linear", {
    description: `Tag a T3 session with one or more Linear items: a project, issues, sub-issues. Tag every Linear item the session works on — the project it belongs to, the main issue, and every sub-issue — as soon as you know it, the same way you link pull requests with link_pull_request. Each tag shows beside the session in the sidebar with its live status. Tags are added to the ones already there, and linking an item twice is safe. A session holds at most ${THREAD_LINEAR_LINKS_MAX} tags; the result lists what was added, what was already linked, and anything left out because the list is full. Omit sessionId for your own session.`,
    parameters: Schema.Struct({
      ...optionalSessionId,
      urls: linearUrls(
        "Linear URLs to tag the session with, for example https://linear.app/acme/issue/ENG-42 or https://linear.app/acme/project/checkout-revamp-0a1b2c3d4e5f. Only linear.app issue and project URLs are accepted.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Tag T3 session with Linear items"),
);

export const T3UnlinkLinearTool = mutatingTool(
  Tool.make("t3_unlink_linear", {
    description:
      "Remove Linear tags (projects, issues, sub-issues) from a T3 session, for example a ticket that turned out to belong to other work. Other tags stay. Removing a tag the session does not have is safe. Omit sessionId for your own session.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      urls: linearUrls("Linear issue or project URLs to remove from the session's tags."),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies,
  }).annotate(Tool.Title, "Remove Linear tags from T3 session"),
);
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — agent-rendered UI surfaces in chat.
//
// Named to stay clear of the provider adapters' substring classifier: anything
// containing "create", "file", "agent" or "command" would be tagged as a file
// change or subagent row instead of an MCP tool call.
export const T3ShowUiTool = readonlyTool(
  Tool.make("t3_show_ui", {
    description:
      "Render a small view inside the chat transcript: a sandboxed box the user sees inline, right where the tool call happened. Pass a self-contained HTML document in `html` (inline <style> and <script> both run, no network access as the app) or an absolute https URL in `url` to embed a page. Use it for one small, display-only picture: a status picture, a short visual summary, or a preview. Not for tables of data, reports, dashboards, diagrams, or forms a person must act on: show those with html_render or artifact_render, built with the workspace's own UI components or skills when it has them. Each call renders one new box; call it again to show an updated view. Scripts run in a sandbox with an opaque origin, so the document cannot reach T3 Code, its cookies, or the network as the user.",
    parameters: Schema.Struct({
      title: described(
        Schema.String,
        "Short label shown on the box, e.g. 'Latency by endpoint' or 'Migration plan'.",
      ),
      html: Schema.optional(
        described(
          Schema.String,
          "A self-contained HTML document or fragment. Inline CSS and JS are allowed and run sandboxed; external assets are not fetched. Mutually exclusive with `url`.",
        ),
      ),
      url: Schema.optional(
        described(
          Schema.String,
          "Absolute https:// URL to embed instead of inline HTML. Mutually exclusive with `html`.",
        ),
      ),
      height: Schema.optional(
        described(Schema.Int, "Box height in pixels, from 120 through 900. Defaults to 360."),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: agentUiDependencies,
  })
    .annotate(Tool.Title, "Show a view in chat")
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — review comments on assistant messages in chat.
//
// Both tools act on the caller's own session only. Names avoid "create",
// "file", "agent" and "command" for the same classifier reason as t3_show_ui.
export const T3ListCommentsTool = readonlyTool(
  Tool.make("t3_list_comments", {
    description:
      "List the review comments the user left on your earlier messages in this session. A comment quotes a passage of one of your messages and carries either free text or a reaction: good (keep this as it is), okay (acceptable, no change needed) or remove (drop this / do not do this). Status `open` means the comment is an active instruction for you until you mark it addressed with t3_reply_comment; each comment reaches you once, and again only when the user changes it, replies to it or sends the open comments again; `addressed` means you reported it done and the user has not closed it yet; `resolved` means the user closed it. Defaults to open comments only.",
    parameters: Schema.Struct({
      status: Schema.optional(
        described(
          Schema.Literals(["open", "addressed", "resolved", "all"]),
          "Which comments to return. Defaults to `open`, the ones still waiting on you.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: threadCommentsDependencies,
  })
    .annotate(Tool.Title, "List review comments on this session")
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const T3ReplyCommentTool = mutatingTool(
  Tool.make("t3_reply_comment", {
    description:
      "Reply to one of the user's review comments on this session, and/or mark it addressed. Call it once per comment you have handled: pass `addressed: true` when the request in the comment is done, with a short `body` saying what you did (or, for a reaction, that you took note). Use a `body` without `addressed` to ask a question or explain why you are not doing it; the comment then stays open, and the user's reply sends it back to you. Only the user can resolve a comment; an addressed comment waits for them, and a user reply reopens it. Pass at least one of `body` or `addressed`.",
    parameters: Schema.Struct({
      commentId: described(
        Schema.String,
        "The comment's id, as shown in the `id` attribute of the chat_comment block in your input or by t3_list_comments.",
      ),
      body: Schema.optional(
        described(
          Schema.String.check(Schema.isMaxLength(THREAD_COMMENT_MAX_BODY_LENGTH)),
          `Your reply, shown to the user under the comment. Keep it to a sentence or two (at most ${THREAD_COMMENT_MAX_BODY_LENGTH} characters).`,
        ),
      ),
      addressed: Schema.optional(
        described(
          Schema.Boolean,
          "Set to true once you have done what the comment asks; the comment then waits for the user to resolve it. Omit or pass false to reply without closing it.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: threadCommentsDependencies,
  })
    .annotate(Tool.Title, "Reply to a review comment")
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — user presence. Named without "create", "file",
// "agent" or "command" for the same classifier reason as t3_show_ui.
export const T3UserPresenceTool = readonlyTool(
  Tool.make("t3_user_presence", {
    description:
      "Find out who is at the keyboard for a session. It only tells you who is there; it never makes a Mattermost message allowed. Whatever it reports, ask your question in the session chat and keep the session open: people read T3 on their phones. Post to Mattermost only when your agent instructions allow it (for example, the human asked for a Mattermost message), never because someone is away. It reports, for every person linked to the session (owner, tagged members, the last sender, anyone viewing it), one `state`: `viewing-this-session` (this session is open in a focused client), `active-elsewhere` (working in another session), `idle` (T3 open, no input for a while), `background` (connected, app hidden or backgrounded), `away` (no live client; see `lastSeenAt` and `lastMessageInSessionAt`), `unknown` (never observed). `recommendation.action` is one of three, and each means ask in the session chat: `ask-in-chat` (someone has this session open now and sees the question); `ask-in-chat-and-wait` (nobody is reading it now; keep the session open and let them answer when they come back); `wait-for-reply` (they were here moments ago or the server just restarted; keep the session open). Do not poll: `suggestedFollowUpSeconds` is information only. `attended` is true when someone relevant is live now. Read `caveats` before trusting an `away`: presence is tracked in memory since `trackingSince`, clients report every 25 s, and a mobile app stops reporting when backgrounded. Omit sessionId for your own session.",
    parameters: Schema.Struct({
      ...optionalSessionId,
      userId: Schema.optional(
        described(
          Schema.String,
          "Only report this environment user id (from BK_* variables or t3_get_session).",
        ),
      ),
      email: Schema.optional(
        described(
          Schema.String,
          "Only report the person with this email, matched case-insensitively.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: userPresenceDependencies,
  }).annotate(Tool.Title, "Is the human here?"),
);
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — the shared custom-group registry (XFN-59).
//
// A custom group files sessions under a section of the sidebar's Custom view.
// Sessions join one through t3_update_session / t3_create_session customGroup;
// these tools manage the groups themselves: saved (possibly empty) groups and
// their colours live in the host's server settings, shared by every user and
// agent. Names avoid "create", "file", "agent" and "command" for the same
// classifier reason as t3_show_ui.
const groupColorIds = THREAD_CUSTOM_GROUP_COLOR_IDS.join(", ");

const groupLabel = (description: string) => described(Schema.String, description);

export const T3GroupListTool = readonlyTool(
  Tool.make("t3_group_list", {
    description: `List the custom groups that organise sessions in the sidebar's Custom view: every saved group (shared by all users and agents of this host, with its colour) and every group label carried by a session you can see. Each group reports its label, colorId (null for the default look), notifications (which of its sessions alert people: all, parents for top-level sessions only, or off), registered (true when it is saved, so it stays even with no sessions in it) and sessionCount (your visible, non-archived sessions in it). defaultGroup is the group a new top-level session joins when its creator names none (null keeps it ungrouped); a child session joins its parent's group. ungroupedNotifications is the same mode for sessions in no group. The result also lists the colour ids t3_group_save accepts: ${groupColorIds}. Call this before filing a session so you reuse an existing group's exact name.`,
    parameters: Schema.Struct({
      // An empty struct serializes as `anyOf [object, array]`, which some
      // providers reject, so the list takes one optional filter.
      label: Schema.optional(
        groupLabel(
          "Return only the group with this label, matched case-insensitively. Omit to list every group.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: groupRegistryDependencies,
  }).annotate(Tool.Title, "List custom session groups"),
);

export const T3GroupSaveTool = mutatingTool(
  Tool.make("t3_group_save", {
    description:
      "Save a custom group in the sidebar's Custom view, or change its colour. Use it to make an empty group before any session is in it, or to give a group a colour; every user and agent of this host sees the same groups and colours. Saving a group that already exists keeps its colour and notification mode unless you pass color or notifications, and adopts your spelling of its name. This does not move any session: to put a session in a group, call t3_update_session with customGroup (or pass customGroup to t3_create_session). Saved groups are host settings, so this needs a full-access caller, as t3_update_server_settings does. The name Ungrouped is reserved for the built-in section.",
    parameters: Schema.Struct({
      label: groupLabel(
        `Name of the group, 1 to ${THREAD_CUSTOM_GROUP_MAX_LENGTH} characters. Matched case-insensitively against existing groups, so "Sprint 42" and "sprint 42" are the same group.`,
      ),
      color: Schema.optional(
        described(
          Schema.NullOr(Schema.String),
          `Colour id for the group, one of: ${groupColorIds}. Pass null to clear the colour and use the default look; omit to keep the current colour.`,
        ),
      ),
      // T3-CUSTOM(expbkt3): per-group notification mode.
      notifications: Schema.optional(
        described(
          Schema.Literals(["all", "parents", "off"]),
          "Which of the group's sessions alert people on web and desktop: all (the default), parents (top-level sessions only, not child sessions) or off. Omit to keep the current mode.",
        ),
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: groupRegistryDependencies,
  })
    .annotate(Tool.Title, "Save custom session group")
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const T3GroupRenameTool = mutatingTool(
  Tool.make("t3_group_rename", {
    description:
      "Rename a custom group: every non-archived session you can see in it moves to the new name, and a saved group keeps its colour under the new name. Use it instead of re-filing sessions one at a time. A group that only exists through session labels stays unsaved; call t3_group_save afterwards to save it. The new name must not already be another group: to merge two groups, move the sessions with t3_update_session and then call t3_group_remove. Sessions you cannot see keep the old name; a session whose update fails keeps it too and is listed under skipped with the reason. Needs a full-access caller, as t3_update_server_settings does.",
    parameters: Schema.Struct({
      label: groupLabel(
        "Current name of the group, matched case-insensitively, as shown by t3_group_list.",
      ),
      newLabel: groupLabel(
        `New name for the group, 1 to ${THREAD_CUSTOM_GROUP_MAX_LENGTH} characters. A different spelling of the current name (for example a capital letter) only changes how it is written.`,
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: groupRegistryDependencies,
  }).annotate(Tool.Title, "Rename custom session group"),
);

export const T3GroupRemoveTool = destructiveTool(
  Tool.make("t3_group_remove", {
    description:
      "Remove a custom group, like Delete group in the sidebar: the saved group and its colour are deleted, and every non-archived session you can see in it leaves the group. The sessions themselves stay, ungrouped. Removing a group that does not exist is safe. Sessions you cannot see keep the label; a session whose update fails keeps it too and is listed under skipped with the reason. Pass Ungrouped to clear that label from sessions that got it another way. Needs a full-access caller, as t3_update_server_settings does.",
    parameters: Schema.Struct({
      label: groupLabel(
        "Name of the group to remove, matched case-insensitively, as shown by t3_group_list.",
      ),
    }),
    success: JsonToolResult,
    failure: T3ControlFailure,
    dependencies: groupRegistryDependencies,
  }).annotate(Tool.Title, "Remove custom session group"),
);
// T3-CUSTOM(expbkt3): END

export const T3ControlToolkit = Toolkit.make(
  T3ListSessionsTool,
  T3GetSessionTool,
  T3ListProjectsTool,
  T3GetConfigurationTool,
  T3SendPromptTool,
  T3UpdateSessionTool,
  T3UpdateServerSettingsTool,
  T3SessionActionTool,
  T3RespondApprovalTool,
  T3RespondUserInputTool,
  T3CreateProjectTool,
  T3UpdateProjectTool,
  T3CreateSessionTool,
  // T3-CUSTOM(expbkt3): session lineage.
  T3LinkSessionTool,
  T3UnlinkSessionTool,
  // T3-CUSTOM(expbkt3): Linear tags on a session.
  T3LinkLinearTool,
  T3UnlinkLinearTool,
  T3SubmitPlanTool,
  T3DispatchCommandTool,
  // T3-CUSTOM(expbkt3): agent-rendered UI surfaces in chat.
  T3ShowUiTool,
  // T3-CUSTOM(expbkt3): review comments on assistant messages in chat.
  T3ListCommentsTool,
  T3ReplyCommentTool,
  // T3-CUSTOM(expbkt3): user presence.
  T3UserPresenceTool,
  // T3-CUSTOM(expbkt3): the shared custom-group registry.
  T3GroupListTool,
  T3GroupSaveTool,
  T3GroupRenameTool,
  T3GroupRemoveTool,
);
