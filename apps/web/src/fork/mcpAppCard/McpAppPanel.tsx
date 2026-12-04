/**
 * T3-CUSTOM(expbkt3): an MCP app card moved into the side panel, filling the panel.
 */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AppWindowIcon } from "lucide-react";

import { McpAppFrame } from "~/components/chat/McpAppFrame";

import type { McpAppSurface } from "./mcpAppCard.logic";
import type { McpAppCardControls } from "./McpAppCardToolbar";

// In the panel the card keeps only its full-screen button.
const PANEL_CONTROLS: McpAppCardControls = {};

export function McpAppPanel(props: {
  readonly surface: McpAppSurface;
  readonly threadRef: ScopedThreadRef;
  readonly onSendMessage: (text: string) => Promise<void>;
  readonly awaitingUser: boolean;
}) {
  const { surface } = props;
  // The panel sends to the thread beside it, so a side chat's app gets no messages here.
  const ownConversation =
    surface.environmentId === props.threadRef.environmentId &&
    surface.conversationThreadId === props.threadRef.threadId;
  return (
    <div className="flex size-full min-h-0 flex-col p-2">
      <McpAppFrame
        key={surface.id}
        environmentId={surface.environmentId}
        threadId={surface.threadId}
        conversationThreadId={surface.conversationThreadId}
        itemId={surface.itemId}
        revision={surface.revision}
        app={surface.app}
        onSendMessage={ownConversation ? props.onSendMessage : undefined}
        awaitingUser={ownConversation ? props.awaitingUser : false}
        controls={PANEL_CONTROLS}
        fill
      />
    </div>
  );
}

export function McpAppSurfaceIcon() {
  return <AppWindowIcon className="size-3 shrink-0" />;
}
