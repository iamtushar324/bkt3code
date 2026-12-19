// T3-CUSTOM(expbkt3): retained BK behavior at the native V2 boundary.
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { migrationManifest, runMigrations } from "./Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("fork migration ledger", (it) => {
  it.effect("runs the new V2 migrations after frozen applied fork identities", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 1042 });
      const sql = yield* SqlClient.SqlClient;
      const before = yield* sql<{
        migration_id: number;
        name: string;
      }>`SELECT migration_id,name FROM effect_sql_migrations ORDER BY migration_id`;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [1043, "OrchestrationV2"],
        [1044, "RemoveRedundantProjectionIndexes"],
        [1045, "SessionWebhooks"],
        [1046, "ScheduledTaskWebhooks"],
        [1047, "WebhookRelayDeliveries"],
        [1048, "ThreadCommentLastSent"],
        // Upstream 59-60, remapped into the 1000+ lane.
        [1049, "McpAppModelContext"],
        [1050, "ThreadSnapshotWindowIndexes"],
        // BK sidebar custom group for scheduled task threads.
        [1051, "ScheduledTaskCustomGroups"],
        [1052, "ScheduledTaskForkOptions"],
        // Durable revive queue for Claude account placement.
        [1053, "ThreadClaudeAccountWait"],
        // Upstream 61, 62 and 64, remapped into the 1000+ lane (63 stays unregistered).
        [1054, "PullRequestReviewGuides"],
        [1055, "ThreadFailureLookupIndex"],
        [1056, "CanonicalizeThreadPullRequestLinks"],
        // Upstream 65-66, remapped into the 1000+ lane.
        [1057, "CodexUsageNativeTurnIndex"],
        [1058, "RepairClientSettlementTimestamps"],
        // Upstream 67, remapped into the 1000+ lane.
        [1059, "WebhookDedupe"],
        // Upstream 68-78, remapped into the 1000+ lane.
        [1060, "ShellStopRequestIndex"],
        [1061, "ThreadMessageSearch"],
        [1062, "PeerLinks"],
        [1063, "PeerLinkFence"],
        [1064, "WaitingLinkRequestIndex"],
        [1065, "ActiveTurnItemIndexes"],
        [1066, "ExcludeAttachmentPlaceholdersFromSearch"],
        [1067, "SubagentDeliveryState"],
        [1068, "ProjectionProjectsPinArchive"],
        [1069, "RepairBooleanSettledOverride"],
        [1070, "DropOrchestrationEventCorrelationIndex"],
        // Upstream 79-111, remapped into the 1000+ lane.
        [1071, "DelegatedRecoveryIndexes"],
        [1072, "ScheduledTaskThreadMode"],
        [1073, "ProjectionMessageSearchText"],
        [1074, "TurnItemConversationIndex"],
        [1075, "CommandReadIndexes"],
        [1076, "LastExecutedRunIndex"],
        [1077, "TurnItemCounts"],
        [1078, "QueuedTurnInputIndex"],
        [1079, "ProjectionProjectsCustomTitle"],
        [1080, "TurnItemTypeStatusIndex"],
        [1081, "ShellThreadReadIndexes"],
        [1082, "AuthConnectDevices"],
        [1083, "AuthConnectDeniedRequests"],
        [1084, "QueuedTurnInputIndexJsonValid"],
        [1085, "ProviderTurnAttemptIndex"],
        [1086, "TurnItemMessageOrdinalIndex"],
        [1087, "TurnItemInlineWorkOutput"],
        [1088, "RepairStaleTitleRegeneration"],
        [1089, "IssueTrackerBindings"],
        [1090, "ActiveShellIndexIndexes"],
        [1091, "BackgroundRecoveryIndexes"],
        [1092, "TurnStartReadIndexes"],
        [1093, "DelegatedTaskReadIndexes"],
        [1094, "ThreadItemCounts"],
        [1095, "IssueTrackerAdditionalScopes"],
        [1096, "ProjectionProjectsTrackedFolders"],
        [1097, "TaskFolders"],
        [1098, "WorktreePathKeyIndex"],
        [1099, "DeferredSlashCommandIndex"],
        [1100, "AgentFeedback"],
        [1101, "IssueTrackerAccounts"],
        [1102, "Workflows"],
        [1103, "SupersededRunAttemptIndex"],
        // Upstream 112-168, remapped into the 1000+ lane (fork id = upstream id + 992).
        [1104, "LayoutCommandApprovals"],
        [1105, "WorkflowSkippedRuns"],
        [1106, "WorkflowRunIndexes"],
        [1107, "WorkflowRunTags"],
        [1108, "ForkHistoryMembership"],
        [1109, "WorkflowMailSender"],
        [1110, "WorkflowPools"],
        [1111, "WorkflowRunSubject"],
        [1112, "PeerLinkReachabilityErrors"],
        [1113, "AgentFeedbackErrorCode"],
        [1114, "WorkflowOpenedRunReceipts"],
        [1115, "WorkflowRunTagIndex"],
        [1116, "PullRequestThreadIndex"],
        [1117, "WorkflowRunReferenceLookup"],
        [1118, "ScheduledTaskPendingOutcome"],
        [1119, "ScheduledRunPromptIndex"],
        [1120, "RunRestartContinuationIndex"],
        [1121, "PendingSettleScripts"],
        [1122, "CleanMessageSearchIndex"],
        [1123, "WorkflowRunResultPreviews"],
        [1124, "DropCommandReceiptSequenceIndex"],
        [1125, "StripStoredToolOutputImageBytes"],
        [1126, "RefreshLinkLabelSearchText"],
        [1127, "ScheduledTaskGateScript"],
        [1128, "DropUnusedNodeAndTurnItemIndexes"],
        [1129, "EffectClaimIndex"],
        [1130, "ActiveShellIndexDelegatedFrom"],
        [1131, "TurnItemFoldPlanningIndexes"],
        [1132, "LimitRecoveryWakeIndex"],
        [1133, "PendingHandoffIndex"],
        [1134, "ThreadWorktreeLookupIndex"],
        [1135, "IssueThreadIndex"],
        [1136, "ScheduledTaskSendMode"],
        [1137, "SubagentResultTransferIndex"],
        [1138, "EffectOutboxPruneIndex"],
        [1139, "WorkflowStepThreadIndex"],
        [1140, "HomeWidgets"],
        [1141, "HomeWidgetInlineWorkOutput"],
        [1142, "ActiveThreadGroupIndex"],
        [1143, "WebhookTaskDueIndex"],
        [1144, "GuestShareLookupIndex"],
        [1145, "RunUpdatedEventIndex"],
        [1146, "WorkflowRunsByWorkflowIndex"],
        [1147, "WorkflowExpiryIndexes"],
        [1148, "WorkflowRunningStepIndex"],
        [1149, "FreshContextRunIndex"],
        [1150, "WorkflowRunsParentWaitIndex"],
        [1151, "LiveRunForkIndex"],
        [1152, "ProjectSettledThreadsIndex"],
        [1153, "TimelineHistoryReadIndexes"],
        [1154, "LegacyCommandReceiptsIndex"],
        [1155, "ThreadMessageCjkSearch"],
        [1156, "ProviderThreadNativeIdIndex"],
        [1157, "ProviderTurnUsageIndex"],
        [1158, "PendingMergeBackTransferIndex"],
        [1159, "RemoteDelegatedTaskIndex"],
        [1160, "TurnPlanningIndexes"],
        // Existing bound scheduled tasks keep steering after send_mode (1136).
        [1161, "ScheduledTaskBoundIfBusySteer"],
      ]);
      const after = yield* sql<{
        migration_id: number;
        name: string;
      }>`SELECT migration_id,name FROM effect_sql_migrations WHERE migration_id<=1042 ORDER BY migration_id`;
      assert.deepStrictEqual(after, before);
      assert.deepStrictEqual(
        migrationManifest.filter(
          ([id]) => id === 33 || id === 34 || id === 1040 || id === 1041 || id === 1042,
        ),
        [
          [33, "ProjectionOwnershipMembership"],
          [34, "ProjectionThreadMessageSender"],
          [1040, "ThreadComments"],
          [1041, "ThreadClaudeAccount"],
          [1042, "ClaudeAccountProfileAccess"],
        ],
      );
      assert.deepStrictEqual(yield* runMigrations(), []);
    }),
  );
});
