import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
// T3-CUSTOM(expbkt3): compatibility for fork service test layers.
import * as Layer from "effect/Layer";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
// T3-CUSTOM(expbkt3): reconcileV2PreviewMigration.ts is removed: BK never shipped upstream's
// V2 previews at ids 53/54, so its frozen ledger is never rewritten.

// T3-CUSTOM(expbkt3): migration ids. 1-32 match upstream; 33-45 are frozen (applied in prod and
// keyed on `${id}_${name}`, so renumbering reruns them); 46-999 are reserved. Every new migration,
// fork or upstream, takes the next id above the current maximum (1000+): Migrator.make runs only
// ids above the highest applied one. Upstream files keep their filename.

// T3-CUSTOM(expbkt3): upstream migration 63 (`063_DropUnusedV1Projections.ts`) is NOT registered:
// it irreversibly drops V1 projections and checkpoint diff blobs that fork history still reads
// (ForkLegacyHistory.expbkt3.ts, legacyProjection.expbkt3.ts). Register it at the next free
// 1000+ id only once no fork code reads those tables.
const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  // T3-CUSTOM(expbkt3): legacy fork block (frozen indices 33-42, already applied in
  // production); these fork-owned migration files replaced what upstream originally
  // shipped at 33-41 before the 1000+ lane existed.
  [
    33,
    "ProjectionOwnershipMembership",
    () => import("./Migrations/033_ProjectionOwnershipMembership.ts"),
  ],
  [
    34,
    "ProjectionThreadMessageSender",
    () => import("./Migrations/034_ProjectionThreadMessageSender.ts"),
  ],
  [
    35,
    "BackfillProjectionThreadLatestTurn",
    () => import("./Migrations/035_BackfillProjectionThreadLatestTurn.ts"),
  ],
  [
    36,
    "BackfillLatestTurnSkipPendingRows",
    () => import("./Migrations/036_BackfillLatestTurnSkipPendingRows.ts"),
  ],
  [37, "ThreadExecutions", () => import("./Migrations/037_ThreadExecutions.ts")],
  [38, "CatchupSummaries", () => import("./Migrations/038_CatchupSummaries.ts")],
  [39, "CatchupSummaryStatus", () => import("./Migrations/039_CatchupSummaryStatus.ts")],
  [40, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [41, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  // T3-CUSTOM(expbkt3): Per-user MCP profiles and personal access tokens.
  [42, "UserMcpProfiles", () => import("./Migrations/042_UserMcpProfiles.ts")],
  // T3-CUSTOM(expbkt3): upstream ships this as migration 35; legacy fork indices 33-42
  // make 35 unavailable.
  [
    43,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [
    44,
    "ProjectionThreadSourceControlProfile",
    () => import("./Migrations/044_ProjectionThreadSourceControlProfile.ts"),
  ],
  [45, "EnvironmentUsers", () => import("./Migrations/045_EnvironmentUsers.ts")],
  // T3-CUSTOM(expbkt3): 46-999 stay empty once the 1000+ lane has started.
  [
    1000,
    "ProjectionThreadsPriority",
    () => import("./Migrations/1000_ProjectionThreadsPriority.ts"),
  ],
  [1001, "SessionRecoveryState", () => import("./Migrations/1001_SessionRecoveryState.ts")],
  [
    1002,
    "ThreadBootstrapAndCreationDefaults",
    () => import("./Migrations/1002_ThreadBootstrapAndCreationDefaults.ts"),
  ],
  // T3-CUSTOM(expbkt3): exact durable work items and guarded recovery audit.
  [1003, "DurableExecutionIntents", () => import("./Migrations/1003_DurableExecutionIntents.ts")],
  // T3-CUSTOM(expbkt3): durable manual Linear issue tags.
  [
    1004,
    "ProjectionThreadsLinearIssue",
    () => import("./Migrations/1004_ProjectionThreadsLinearIssue.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream migration 36 arrived after fork migration 1004
  // had shipped, so the monotonic migrator requires the next free applied ID.
  [1005, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  // T3-CUSTOM(expbkt3): connected-client build identity for stale-bundle diagnosis.
  [1006, "AuthSessionClientVersion", () => import("./Migrations/1006_AuthSessionClientVersion.ts")],
  // T3-CUSTOM(expbkt3): event-type index plus one-time maintenance markers so the
  // ownership backfill stops re-scanning the event log on every boot.
  [
    1007,
    "OwnershipBackfillFastPath",
    () => import("./Migrations/1007_OwnershipBackfillFastPath.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream ships this as migration 37, which the legacy fork
  // block already occupies (ThreadExecutions); the file keeps its upstream name.
  [
    1008,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  // T3-CUSTOM(expbkt3): native plan review documents, versions and discussions.
  [1009, "PlanReviewDocuments", () => import("./Migrations/1009_PlanReviewDocuments.ts")],
  // T3-CUSTOM(expbkt3): session lineage.
  [
    1010,
    "ProjectionThreadsParentThread",
    () => import("./Migrations/1010_ProjectionThreadsParentThread.ts"),
  ],
  [1011, "PlanDocumentFormat", () => import("./Migrations/1011_PlanDocumentFormat.ts")],
  // T3-CUSTOM(expbkt3): BEGIN — bulk session manager work summaries.
  [
    1012,
    "ProjectionThreadsWorkSummary",
    () => import("./Migrations/1012_ProjectionThreadsWorkSummary.ts"),
  ],
  // T3-CUSTOM(expbkt3): END
  // T3-CUSTOM(expbkt3): manual-title ownership.
  [
    1013,
    "ProjectionThreadsTitleManual",
    () => import("./Migrations/1013_ProjectionThreadsTitleManual.ts"),
  ],
  // T3-CUSTOM(expbkt3): proof-of-possession requirement on pairing links.
  [
    1014,
    "AuthPairingRequiresProofOfPossession",
    () => import("./Migrations/1014_AuthPairingRequiresProofOfPossession.ts"),
  ],
  // T3-CUSTOM(expbkt3): member self-service pairing links.
  [1015, "AuthPairingSelfIssued", () => import("./Migrations/1015_AuthPairingSelfIssued.ts")],
  // T3-CUSTOM(expbkt3): upstream migrations 38-40, remapped into the 1000+ lane
  // because the legacy fork block occupies 33-42.
  [
    1016,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    1017,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    1018,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream migrations 41-43, remapped into the 1000+ lane
  // because the legacy fork block occupies 33-42 (and 43 is a legacy remap).
  [
    1019,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    1020,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    1021,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  // T3-CUSTOM(expbkt3): agent-rendered UI surfaces in chat.
  [1022, "AgentUiRenders", () => import("./Migrations/1022_AgentUiRenders.ts")],
  // T3-CUSTOM(expbkt3): durable Mattermost conversation link on a thread.
  [
    1023,
    "ProjectionThreadsMattermostLink",
    () => import("./Migrations/1023_ProjectionThreadsMattermostLink.ts"),
  ],
  // T3-CUSTOM(expbkt3): cross-environment session lineage.
  [
    1024,
    "ProjectionThreadsParentEnvironment",
    () => import("./Migrations/1024_ProjectionThreadsParentEnvironment.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream 44–47 remapped above the shipped 1024 migration.
  [
    1025,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    1026,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    1027,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [1028, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    1029,
    "ProjectionThreadsAsyncQuestions",
    () => import("./Migrations/1029_ProjectionThreadsAsyncQuestions.ts"),
  ],
  // T3-CUSTOM(expbkt3): activity-kind lookup index for execution snapshots.
  [1030, "ActivityThreadKindIndex", () => import("./Migrations/1030_ActivityThreadKindIndex.ts")],
  // T3-CUSTOM(expbkt3): upstream 48-51 remapped above the shipped 1030 migration.
  [
    1031,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    1032,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    1033,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    1034,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  // T3-CUSTOM(expbkt3): shared child worktrees, one per (parent, repository).
  [1035, "ThreadWorkspaceGroups", () => import("./Migrations/1035_ThreadWorkspaceGroups.ts")],
  // T3-CUSTOM(expbkt3): upstream 52-54 remapped above the shipped 1035 migration.
  [
    1036,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [1037, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    1038,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  // T3-CUSTOM(expbkt3): per-thread custom sidebar group.
  [
    1039,
    "ProjectionThreadsCustomGroup",
    () => import("./Migrations/1039_ProjectionThreadsCustomGroup.ts"),
  ],
  // T3-CUSTOM(expbkt3): review comments on assistant messages in chat.
  [1040, "ThreadComments", () => import("./Migrations/1040_ThreadComments.ts")],
  // T3-CUSTOM(expbkt3): Claude account profiles per thread.
  [1041, "ThreadClaudeAccount", () => import("./Migrations/1041_ThreadClaudeAccount.ts")],
  // T3-CUSTOM(expbkt3): Claude account access per user.
  [
    1042,
    "ClaudeAccountProfileAccess",
    () => import("./Migrations/1042_ClaudeAccountProfileAccess.ts"),
  ],
  // T3-CUSTOM(expbkt3): preserve every applied ID and allocate V2 monotonically.
  [1043, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    1044,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  // T3-CUSTOM(expbkt3): durable session callback delivery.
  [1045, "SessionWebhooks", () => import("./Migrations/1045_SessionWebhooks.ts")],
  // T3-CUSTOM(expbkt3): upstream 57-58 remapped above the shipped 1045 migration.
  [1046, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [1047, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  // T3-CUSTOM(expbkt3): review comment send-once mark.
  [1048, "ThreadCommentLastSent", () => import("./Migrations/1048_ThreadCommentLastSent.ts")],
  // T3-CUSTOM(expbkt3): upstream 59-60 remapped above the shipped 1048 migration.
  [1049, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    1050,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  // T3-CUSTOM(expbkt3): BK sidebar custom group for scheduled task threads.
  [
    1051,
    "ScheduledTaskCustomGroups",
    () => import("./Migrations/1051_ScheduledTaskCustomGroups.ts"),
  ],
  // T3-CUSTOM(expbkt3): owner, tags, loudness and run-once of scheduled tasks.
  [1052, "ScheduledTaskForkOptions", () => import("./Migrations/1052_ScheduledTaskForkOptions.ts")],
  // T3-CUSTOM(expbkt3): durable revive queue for Claude account placement.
  [1053, "ThreadClaudeAccountWait", () => import("./Migrations/1053_ThreadClaudeAccountWait.ts")],
  // T3-CUSTOM(expbkt3): upstream 61, 62 and 64 remapped above the shipped 1053
  // migration. Upstream 63 (DropUnusedV1Projections) stays unregistered; see the
  // import block above.
  [1054, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [1055, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [
    1056,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream 65-66 remapped above the shipped 1056 migration.
  [
    1057,
    "CodexUsageNativeTurnIndex",
    () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts"),
  ],
  [
    1058,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream 67 remapped above the shipped 1058 migration.
  [1059, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  // T3-CUSTOM(expbkt3): upstream 68-78 remapped above the shipped 1059 migration.
  [1060, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [1061, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [1062, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [1063, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [1064, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [1065, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    1066,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [1067, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    1068,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [
    1069,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  [
    1070,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream 79-111 remapped above the shipped 1070 migration.
  [1071, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  [1072, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [
    1073,
    "ProjectionMessageSearchText",
    () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
  ],
  [
    1074,
    "TurnItemConversationIndex",
    () => import("./Migrations/082_TurnItemConversationIndex.ts"),
  ],
  [1075, "CommandReadIndexes", () => import("./Migrations/083_CommandReadIndexes.ts")],
  [1076, "LastExecutedRunIndex", () => import("./Migrations/084_LastExecutedRunIndex.ts")],
  [1077, "TurnItemCounts", () => import("./Migrations/085_TurnItemCounts.ts")],
  [1078, "QueuedTurnInputIndex", () => import("./Migrations/086_QueuedTurnInputIndex.ts")],
  [
    1079,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
  ],
  [1080, "TurnItemTypeStatusIndex", () => import("./Migrations/088_TurnItemTypeStatusIndex.ts")],
  [1081, "ShellThreadReadIndexes", () => import("./Migrations/089_ShellThreadReadIndexes.ts")],
  [1082, "AuthConnectDevices", () => import("./Migrations/090_AuthConnectDevices.ts")],
  [
    1083,
    "AuthConnectDeniedRequests",
    () => import("./Migrations/091_AuthConnectDeniedRequests.ts"),
  ],
  [
    1084,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [1085, "ProviderTurnAttemptIndex", () => import("./Migrations/093_ProviderTurnAttemptIndex.ts")],
  [
    1086,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
  ],
  [1087, "TurnItemInlineWorkOutput", () => import("./Migrations/095_TurnItemInlineWorkOutput.ts")],
  [
    1088,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
  ],
  [1089, "IssueTrackerBindings", () => import("./Migrations/097_IssueTrackerBindings.ts")],
  [1090, "ActiveShellIndexIndexes", () => import("./Migrations/098_ActiveShellIndexIndexes.ts")],
  [
    1091,
    "BackgroundRecoveryIndexes",
    () => import("./Migrations/099_BackgroundRecoveryIndexes.ts"),
  ],
  [1092, "TurnStartReadIndexes", () => import("./Migrations/100_TurnStartReadIndexes.ts")],
  [1093, "DelegatedTaskReadIndexes", () => import("./Migrations/101_DelegatedTaskReadIndexes.ts")],
  [1094, "ThreadItemCounts", () => import("./Migrations/102_ThreadItemCounts.ts")],
  [
    1095,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    1096,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
  ],
  [1097, "TaskFolders", () => import("./Migrations/105_TaskFolders.ts")],
  [1098, "WorktreePathKeyIndex", () => import("./Migrations/106_WorktreePathKeyIndex.ts")],
  [
    1099,
    "DeferredSlashCommandIndex",
    () => import("./Migrations/107_DeferredSlashCommandIndex.ts"),
  ],
  [1100, "AgentFeedback", () => import("./Migrations/108_AgentFeedback.ts")],
  [1101, "IssueTrackerAccounts", () => import("./Migrations/109_IssueTrackerAccounts.ts")],
  [1102, "Workflows", () => import("./Migrations/110_Workflows.ts")],
  [
    1103,
    "SupersededRunAttemptIndex",
    () => import("./Migrations/111_SupersededRunAttemptIndex.ts"),
  ],
  // T3-CUSTOM(expbkt3): upstream 112-168 remapped above the shipped 1103 migration
  // (fork id = upstream id + 992); the files keep upstream names.
  [1104, "LayoutCommandApprovals", () => import("./Migrations/112_LayoutCommandApprovals.ts")],
  [1105, "WorkflowSkippedRuns", () => import("./Migrations/113_WorkflowSkippedRuns.ts")],
  [1106, "WorkflowRunIndexes", () => import("./Migrations/114_WorkflowRunIndexes.ts")],
  [1107, "WorkflowRunTags", () => import("./Migrations/115_WorkflowRunTags.ts")],
  [1108, "ForkHistoryMembership", () => import("./Migrations/116_ForkHistoryMembership.ts")],
  [1109, "WorkflowMailSender", () => import("./Migrations/117_WorkflowMailSender.ts")],
  [1110, "WorkflowPools", () => import("./Migrations/118_WorkflowPools.ts")],
  [1111, "WorkflowRunSubject", () => import("./Migrations/119_WorkflowRunSubject.ts")],
  [
    1112,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/120_PeerLinkReachabilityErrors.ts"),
  ],
  [1113, "AgentFeedbackErrorCode", () => import("./Migrations/121_AgentFeedbackErrorCode.ts")],
  [
    1114,
    "WorkflowOpenedRunReceipts",
    () => import("./Migrations/122_WorkflowOpenedRunReceipts.ts"),
  ],
  [1115, "WorkflowRunTagIndex", () => import("./Migrations/123_WorkflowRunTagIndex.ts")],
  [1116, "PullRequestThreadIndex", () => import("./Migrations/124_PullRequestThreadIndex.ts")],
  [
    1117,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/125_WorkflowRunReferenceLookup.ts"),
  ],
  [
    1118,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/126_ScheduledTaskPendingOutcome.ts"),
  ],
  [1119, "ScheduledRunPromptIndex", () => import("./Migrations/127_ScheduledRunPromptIndex.ts")],
  [
    1120,
    "RunRestartContinuationIndex",
    () => import("./Migrations/128_RunRestartContinuationIndex.ts"),
  ],
  [1121, "PendingSettleScripts", () => import("./Migrations/129_PendingSettleScripts.ts")],
  [1122, "CleanMessageSearchIndex", () => import("./Migrations/130_CleanMessageSearchIndex.ts")],
  [
    1123,
    "WorkflowRunResultPreviews",
    () => import("./Migrations/131_WorkflowRunResultPreviews.ts"),
  ],
  [
    1124,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/132_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    1125,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/133_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    1126,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/134_RefreshLinkLabelSearchText.ts"),
  ],
  [1127, "ScheduledTaskGateScript", () => import("./Migrations/135_ScheduledTaskGateScript.ts")],
  [
    1128,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/136_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [1129, "EffectClaimIndex", () => import("./Migrations/137_EffectClaimIndex.ts")],
  [
    1130,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/138_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    1131,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/139_TurnItemFoldPlanningIndexes.ts"),
  ],
  [1132, "LimitRecoveryWakeIndex", () => import("./Migrations/140_LimitRecoveryWakeIndex.ts")],
  [1133, "PendingHandoffIndex", () => import("./Migrations/141_PendingHandoffIndex.ts")],
  [
    1134,
    "ThreadWorktreeLookupIndex",
    () => import("./Migrations/142_ThreadWorktreeLookupIndex.ts"),
  ],
  [1135, "IssueThreadIndex", () => import("./Migrations/143_IssueThreadIndex.ts")],
  [1136, "ScheduledTaskSendMode", () => import("./Migrations/144_ScheduledTaskSendMode.ts")],
  [
    1137,
    "SubagentResultTransferIndex",
    () => import("./Migrations/145_SubagentResultTransferIndex.ts"),
  ],
  [1138, "EffectOutboxPruneIndex", () => import("./Migrations/146_EffectOutboxPruneIndex.ts")],
  [1139, "WorkflowStepThreadIndex", () => import("./Migrations/147_WorkflowStepThreadIndex.ts")],
  [1140, "HomeWidgets", () => import("./Migrations/148_HomeWidgets.ts")],
  [
    1141,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/149_HomeWidgetInlineWorkOutput.ts"),
  ],
  [1142, "ActiveThreadGroupIndex", () => import("./Migrations/150_ActiveThreadGroupIndex.ts")],
  [1143, "WebhookTaskDueIndex", () => import("./Migrations/151_WebhookTaskDueIndex.ts")],
  [1144, "GuestShareLookupIndex", () => import("./Migrations/152_GuestShareLookupIndex.ts")],
  [1145, "RunUpdatedEventIndex", () => import("./Migrations/153_RunUpdatedEventIndex.ts")],
  [
    1146,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/154_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [1147, "WorkflowExpiryIndexes", () => import("./Migrations/155_WorkflowExpiryIndexes.ts")],
  [1148, "WorkflowRunningStepIndex", () => import("./Migrations/156_WorkflowRunningStepIndex.ts")],
  [1149, "FreshContextRunIndex", () => import("./Migrations/157_FreshContextRunIndex.ts")],
  [
    1150,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/158_WorkflowRunsParentWaitIndex.ts"),
  ],
  [1151, "LiveRunForkIndex", () => import("./Migrations/159_LiveRunForkIndex.ts")],
  [
    1152,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/160_ProjectSettledThreadsIndex.ts"),
  ],
  [
    1153,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/161_TimelineHistoryReadIndexes.ts"),
  ],
  [
    1154,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/162_LegacyCommandReceiptsIndex.ts"),
  ],
  [1155, "ThreadMessageCjkSearch", () => import("./Migrations/163_ThreadMessageCjkSearch.ts")],
  [
    1156,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/164_ProviderThreadNativeIdIndex.ts"),
  ],
  [1157, "ProviderTurnUsageIndex", () => import("./Migrations/165_ProviderTurnUsageIndex.ts")],
  [
    1158,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/166_PendingMergeBackTransferIndex.ts"),
  ],
  [1159, "RemoteDelegatedTaskIndex", () => import("./Migrations/167_RemoteDelegatedTaskIndex.ts")],
  [1160, "TurnPlanningIndexes", () => import("./Migrations/168_TurnPlanningIndexes.ts")],
  // T3-CUSTOM(expbkt3): existing bound scheduled tasks keep steering after send_mode (1136).
  [
    1161,
    "ScheduledTaskBoundIfBusySteer",
    () => import("./Migrations/1161_ScheduledTaskBoundIfBusySteer.ts"),
  ],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
// T3-CUSTOM(expbkt3): upstream ids 60-168 mapped to their fork ids.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  1050, 1055, 1056, 1058, 1060, 1061, 1064, 1065, 1073, 1074, 1077, 1078, 1080, 1084, 1086, 1087,
  1091, 1122, 1125, 1126, 1131, 1141, 1145, 1153, 1155, 1157, 1160,
]);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    // Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor((available() * 0.75) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

// T3-CUSTOM(expbkt3): V2 is fork id 1043 (upstream 55). Fork 1000-1042 are pre-V2
// and stay unguarded, like upstream's ids below 55.
const FIRST_V2_MIGRATION_ID = 1043;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // T3-CUSTOM(expbkt3): the fork ledger has no V2 preview ids to move.
  const history = recorded;
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  // T3-CUSTOM(expbkt3): no V2 preview reconciliation in the fork.
  return { history, latest, preview: false };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  // T3-CUSTOM(expbkt3): fork V1 ids are frozen; upstream preview ledger rewrites do not apply.
  const executedMigrations: Array<readonly [id: number, name: string]> = [];
  yield* Effect.gen(function* () {
    // T3-CUSTOM(expbkt3): upstream 139, 149 and 153 are fork ids 1131, 1141 and 1145.
    const prefetch =
      latestRecordedId > 0 && pending.some(([id]) => id === 1131 || id === 1141 || id === 1145)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});

// T3-CUSTOM(expbkt3): fork layers still compose migration startup explicitly.
export const MigrationsLive = Layer.effectDiscard(runMigrations());
