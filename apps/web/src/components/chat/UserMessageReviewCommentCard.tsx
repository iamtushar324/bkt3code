import { use } from "react";
// T3-CUSTOM(expbkt3): useGT for the plan review comment byline.
import { useGT, useMessages } from "gt-react";
import { FileDiff } from "@pierre/diffs/react";
import {
  isUserAuthoredReviewComment,
  resolveReviewCommentSectionTitle,
} from "@t3tools/shared/reviewCommentFormat";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import {
  DIFF_SURFACE_THEME_UNSAFE_CSS,
  getRenderablePatch,
  useDiffThemeName,
  resolveFileDiffPath,
} from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import ChatMarkdown from "../ChatMarkdown";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
import { reviewCommentRangeText, reviewCommentSectionText } from "~/lib/composerContextRecords";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  type ReviewCommentContext,
} from "../../reviewCommentContext";
import { TimelineRowCtx } from "./timelineRowContext";
// T3-CUSTOM(expbkt3): plan review comments render as prose cards.
import { isPlanReviewSectionId, planReviewCommentTitle } from "@t3tools/shared/planReview";

const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };

// T3-CUSTOM(expbkt3): prose feedback preserves its plan title and quote.
function UserMessagePlanReviewCommentCard({ comment }: { comment: ReviewCommentContext }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const quotedText = comment.diff.trim();
  // "quoted text" is the format's placeholder for an anchor it could not resolve
  // to a line range; there is nothing to tell the reader in that case.
  const hasLineRange = comment.startIndex !== null && comment.endIndex !== null;

  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3">
      <div className="space-y-1">
        <div className="text-foreground text-xs font-medium">
          {planReviewCommentTitle(comment.filePath)}
        </div>
        <div className="text-muted-foreground text-xs">
          {comment.sectionTitle}
          {hasLineRange ? ` · ${comment.rangeLabel}` : null}
        </div>
      </div>
      {quotedText.length > 0 && (
        <blockquote className="border-primary/40 border-l-2 pl-2 text-muted-foreground text-xs italic whitespace-pre-wrap wrap-break-word">
          {quotedText}
        </blockquote>
      )}
      {comment.text.length > 0 && (
        <div className="wrap-break-word text-sm">
          <ChatMarkdown
            text={comment.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={ctx.skills}
            parseRawHtml={false}
            lineBreaks
          />
        </div>
      )}
      {comment.author ? (
        <div className="text-muted-foreground text-xs">
          {gt({ context: "byline of a plan review comment" })`by ${{ author: comment.author }}`}
        </div>
      ) : null}
    </div>
  );
}

export default function UserMessageReviewCommentCard({
  comment,
}: {
  comment: ReviewCommentContext;
}) {
  const m = useMessages();
  const renderedAppearance = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(renderedAppearance);
  const ctx = use(TimelineRowCtx);
  // T3-CUSTOM(expbkt3): plan comments contain prose rather than a code patch.
  if (isPlanReviewSectionId(comment.sectionId)) {
    return <UserMessagePlanReviewCommentCard comment={comment} />;
  }
  const patch = buildReviewCommentRenderablePatch(comment);
  const renderablePatch = getRenderablePatch(patch, `review-comment:${comment.id}`, undefined, m);
  const sectionTitle = resolveReviewCommentSectionTitle(comment);

  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3">
      <div className="space-y-1">
        <div className="text-xs font-medium text-foreground">
          {formatWorkspaceRelativePath(comment.filePath, ctx.workspaceRoot)}
        </div>
        <div className="text-2xs text-muted-foreground">
          {reviewCommentSectionText(sectionTitle, m)} ·{" "}
          {reviewCommentRangeText(comment.rangeLabel, m)}
        </div>
      </div>
      {comment.text.length > 0 && (
        <div className="wrap-break-word text-sm">
          <ChatMarkdown
            text={comment.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={ctx.skills}
            parseRawHtml={false}
            lineBreaks
            extensions={isUserAuthoredReviewComment(comment) ? USER_MESSAGE_MARKDOWN : undefined}
          />
        </div>
      )}
      {patch.length === 0 && comment.diff.trim().length > 0 && (
        <ChatMarkdown
          text={formatReviewCommentFence(comment.fenceLanguage ?? "diff", comment.diff)}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          className="text-foreground"
        />
      )}
      {renderablePatch?.kind === "files" && (
        <DiffWorkerPoolProvider>
          {renderablePatch.files.map((fileDiff) => (
            <FileDiff
              key={resolveFileDiffPath(fileDiff)}
              fileDiff={fileDiff}
              options={{
                collapsed: false,
                diffStyle: "unified",
                theme: diffThemeName,
                themeType: renderedAppearance,
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
                unsafeCSS: DIFF_SURFACE_THEME_UNSAFE_CSS,
              }}
            />
          ))}
        </DiffWorkerPoolProvider>
      )}
      {renderablePatch?.kind === "raw" && (
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">
          {renderablePatch.text}
        </pre>
      )}
    </div>
  );
}
