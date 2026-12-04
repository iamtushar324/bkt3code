/**
 * T3-CUSTOM(expbkt3): an MCP app card's place in the chat: in the column, widened across
 * the chat, or a marker while the card is open in the side panel.
 */
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { T, Var } from "gt-react";

import { useChatCanvas } from "~/components/chat/ChatCanvasContext";
import type { TimelineRow } from "~/components/chat/timelineRowContext";
import { Button } from "~/components/ui/button";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

import {
  hasMcpAppSurface,
  mcpAppCardTitle,
  mcpAppSurface,
  mcpAppSurfaceId,
} from "./mcpAppCard.logic";
import type { McpAppCardControls } from "./McpAppCardToolbar";
import { useMcpAppCardWidthStore } from "./mcpAppCardWidthStore";

type McpAppRow = Extract<TimelineRow, { kind: "mcp-app" }>;

export function useMcpAppCard(input: {
  readonly row: McpAppRow;
  readonly threadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly conversationThreadId: ThreadId;
}) {
  const { row, threadRef } = input;
  const attachmentId = row.mcpApp.attachmentId;
  // A side chat's panel actions land in its host's panel, so look there.
  const inPanel = useRightPanelStore(
    (state) =>
      threadRef !== null &&
      hasMcpAppSurface(
        selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(threadRef)).surfaces,
        attachmentId,
      ),
  );
  const wideSelected = useMcpAppCardWidthStore((state) => state.wideRowIds[row.id] === true);
  const toggleWide = useMcpAppCardWidthStore((state) => state.toggle);
  const canvas = useChatCanvas();
  const canWiden = canvas !== null && canvas.layout.htmlPreview.width > canvas.layout.chat.width;
  const wide = wideSelected && canWiden;
  const controls: McpAppCardControls = {
    wide,
    ...(canWiden ? { onToggleWide: () => toggleWide(row.id) } : {}),
    ...(threadRef === null
      ? {}
      : {
          onOpenInPanel: () =>
            useRightPanelStore.getState().openMcpApp(
              threadRef,
              mcpAppSurface({
                environmentId: input.environmentId,
                threadId: row.sourceThreadId,
                conversationThreadId: input.conversationThreadId,
                itemId: row.itemId,
                revision: row.revision,
                app: row.mcpApp,
              }),
            ),
        }),
  };
  const bringBack = () => {
    if (threadRef === null) return;
    useRightPanelStore.getState().closeSurface(threadRef, mcpAppSurfaceId(attachmentId));
  };
  return { inPanel, wide, controls, bringBack };
}

export function McpAppInPanelMarker(props: {
  readonly row: McpAppRow;
  readonly onBringBack: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border border-dashed px-3 py-2 text-muted-foreground text-xs">
      <span className="min-w-0 truncate">
        <T>
          <Var>{mcpAppCardTitle(props.row.mcpApp)}</Var> — shown in side panel
        </T>
      </span>
      <Button size="xs" variant="ghost" onClick={props.onBringBack}>
        <T>Bring back</T>
      </Button>
    </div>
  );
}
