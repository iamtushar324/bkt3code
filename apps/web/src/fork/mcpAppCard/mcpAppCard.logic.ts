/**
 * T3-CUSTOM(expbkt3): the side-panel surface for an MCP app card. While it is open,
 * the chat row shows a marker instead of a second iframe, so the app runs once.
 * Surfaces hold a snapshot of the row and are not persisted: a reload puts the card back.
 */
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import type { McpAppReference } from "@t3tools/shared/mcpApp";

import type { ThreadRightPanelState } from "../../rightPanelStore";

export interface McpAppSurface {
  id: `mcp-app:${string}`;
  kind: "mcp-app";
  environmentId: EnvironmentId;
  threadId: ThreadId;
  conversationThreadId: ThreadId;
  itemId: TurnItemId;
  revision: string;
  app: McpAppReference;
}

export const mcpAppSurfaceId = (attachmentId: string): McpAppSurface["id"] =>
  `mcp-app:${attachmentId}`;

export function mcpAppSurface(input: Omit<McpAppSurface, "id" | "kind">): McpAppSurface {
  return { id: mcpAppSurfaceId(input.app.attachmentId), kind: "mcp-app", ...input };
}

export function hasMcpAppSurface(
  surfaces: ReadonlyArray<{ readonly id: string }>,
  attachmentId: string,
): boolean {
  const id = mcpAppSurfaceId(attachmentId);
  return surfaces.some((surface) => surface.id === id);
}

/** The panel state to persist: app surfaces dropped, the active tab and open flag kept valid. */
export function withoutMcpAppSurfaces(state: ThreadRightPanelState): ThreadRightPanelState {
  const surfaces = state.surfaces.filter((surface) => surface.kind !== "mcp-app");
  if (surfaces.length === state.surfaces.length) return state;
  const activeSurfaceId = surfaces.some((surface) => surface.id === state.activeSurfaceId)
    ? state.activeSurfaceId
    : (surfaces[0]?.id ?? null);
  return {
    ...state,
    surfaces,
    activeSurfaceId,
    isOpen: state.isOpen && surfaces.length > 0,
  };
}

/** References carry no title of their own, so a card is named by its server. */
export const mcpAppCardTitle = (app: McpAppReference): string => app.server;
