import { trimOptionalString } from "@t3tools/source-control-core/server/pullRequestUtils";
import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface NormalizedGitHubPullRequestRecord {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headSha?: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft?: boolean;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt: Option.Option<DateTime.Utc>;
  // T3-CUSTOM(expbkt3): BEGIN PR merge-readiness metadata fields.
  readonly mergeability?: "mergeable" | "conflicting" | "unknown";
  readonly mergeStateStatus?: string;
  readonly reviewDecision?: "approved" | "changes-requested" | "review-required" | "unknown";
  readonly checksStatus?: "pass" | "fail" | "pending" | "unknown";
  readonly autoMergeEnabled?: boolean;
  // T3-CUSTOM(expbkt3): END
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

interface GitHubPullRequestInput {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRefOid?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly isDraft?: boolean | undefined;
  readonly closedAt?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly updatedAt?: Option.Option<DateTime.Utc> | undefined;
  // T3-CUSTOM(expbkt3): BEGIN PR merge-readiness metadata raw fields.
  readonly mergeable?: string | null | undefined;
  readonly mergeStateStatus?: string | null | undefined;
  readonly reviewDecision?: string | null | undefined;
  readonly statusCheckRollup?: ReadonlyArray<unknown> | null | undefined;
  readonly autoMergeRequest?: unknown;
  // T3-CUSTOM(expbkt3): END
  readonly isCrossRepository?: boolean | undefined;
  // gh < 2.47 omits headRepository.nameWithOwner.
  readonly headRepository?:
    | {
        readonly nameWithOwner?: string | null | undefined;
        readonly name?: string | null | undefined;
      }
    | null
    | undefined;
  readonly headRepositoryOwner?:
    | {
        readonly login?: string | null | undefined;
      }
    | null
    | undefined;
}

// T3-CUSTOM(expbkt3): BEGIN PR merge-readiness metadata normalizers — mergeability,
// review decision, and CI checks status derived from the `gh pr list` JSON fields.
function normalizeMergeability(value: string | null | undefined) {
  const normalized = value?.trim().toUpperCase();
  return normalized === "MERGEABLE"
    ? ("mergeable" as const)
    : normalized === "CONFLICTING"
      ? ("conflicting" as const)
      : ("unknown" as const);
}

function normalizeReviewDecision(value: string | null | undefined) {
  switch (value?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved" as const;
    case "CHANGES_REQUESTED":
      return "changes-requested" as const;
    case "REVIEW_REQUIRED":
      return "review-required" as const;
    default:
      return "unknown" as const;
  }
}

function normalizeChecksStatus(rollup: ReadonlyArray<unknown> | null | undefined) {
  if (!rollup) return "unknown" as const;
  if (rollup.length === 0) return "pass" as const;
  let pending = false;
  for (const entry of rollup) {
    if (!entry || typeof entry !== "object") return "unknown" as const;
    const item = entry as Record<string, unknown>;
    const value = String(item.conclusion ?? item.state ?? item.status ?? "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"].includes(value)) {
      return "fail" as const;
    }
    if (["PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING"].includes(value)) {
      pending = true;
    }
  }
  return pending ? ("pending" as const) : ("pass" as const);
}
// T3-CUSTOM(expbkt3): END

function normalizeGitHubPullRequestState(input: {
  state?: string | null | undefined;
  mergedAt?: string | null | undefined;
}): "open" | "closed" | "merged" {
  const normalizedState = input.state?.trim().toUpperCase();
  if (
    (typeof input.mergedAt === "string" && input.mergedAt.trim().length > 0) ||
    normalizedState === "MERGED"
  ) {
    return "merged";
  }
  if (normalizedState === "CLOSED") {
    return "closed";
  }
  return "open";
}

export function normalizeGitHubPullRequestRecord(
  raw: GitHubPullRequestInput,
): NormalizedGitHubPullRequestRecord {
  const explicitNameWithOwner = trimOptionalString(raw.headRepository?.nameWithOwner);
  const headRepositoryName = trimOptionalString(raw.headRepository?.name);
  const headRepositoryOwnerLogin =
    trimOptionalString(raw.headRepositoryOwner?.login) ??
    (explicitNameWithOwner?.includes("/") ? (explicitNameWithOwner.split("/")[0] ?? null) : null);
  const headRepositoryNameWithOwner =
    explicitNameWithOwner ??
    (headRepositoryOwnerLogin && headRepositoryName
      ? `${headRepositoryOwnerLogin}/${headRepositoryName}`
      : null);
  const headSha = trimOptionalString(raw.headRefOid);

  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    baseRefName: raw.baseRefName,
    headRefName: raw.headRefName,
    ...(headSha ? { headSha } : {}),
    state: normalizeGitHubPullRequestState(raw),
    closedAt: raw.closedAt ?? null,
    mergedAt: raw.mergedAt ?? null,
    updatedAt: raw.updatedAt ?? Option.none(),
    // T3-CUSTOM(expbkt3): BEGIN PR merge-readiness metadata — mergeability, review
    // decision, CI checks status, and auto-merge, surfaced to the UI and the Linear bridge.
    ...(typeof raw.isDraft === "boolean" ? { isDraft: raw.isDraft } : {}),
    ...(raw.mergeable !== undefined ? { mergeability: normalizeMergeability(raw.mergeable) } : {}),
    ...(trimOptionalString(raw.mergeStateStatus)
      ? { mergeStateStatus: trimOptionalString(raw.mergeStateStatus)! }
      : {}),
    ...(raw.reviewDecision !== undefined
      ? { reviewDecision: normalizeReviewDecision(raw.reviewDecision) }
      : {}),
    ...(raw.statusCheckRollup !== undefined
      ? { checksStatus: normalizeChecksStatus(raw.statusCheckRollup) }
      : {}),
    ...(raw.autoMergeRequest !== undefined
      ? { autoMergeEnabled: raw.autoMergeRequest !== null }
      : {}),
    // T3-CUSTOM(expbkt3): END
    ...(typeof raw.isCrossRepository === "boolean"
      ? { isCrossRepository: raw.isCrossRepository }
      : {}),
    ...(headRepositoryNameWithOwner ? { headRepositoryNameWithOwner } : {}),
    ...(headRepositoryOwnerLogin ? { headRepositoryOwnerLogin } : {}),
  };
}
