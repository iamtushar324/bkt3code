import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadRightPanelState } from "../../rightPanelStore";
import { hasMcpAppSurface, mcpAppSurface, withoutMcpAppSurfaces } from "./mcpAppCard.logic";

const surface = mcpAppSurface({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  conversationThreadId: ThreadId.make("thread"),
  itemId: TurnItemId.make("item"),
  revision: "1",
  app: {
    attachmentId: "attachment-1",
    server: "charts",
    tool: "show_chart",
    resourceUri: "ui://charts/chart.html",
  },
});

describe("mcpAppSurface", () => {
  it("keys the surface by the app's attachment", () => {
    expect(surface.id).toBe("mcp-app:attachment-1");
    expect(surface.kind).toBe("mcp-app");
  });

  it("finds a card in the panel by its attachment", () => {
    expect(hasMcpAppSurface([{ id: "diff" }, surface], "attachment-1")).toBe(true);
    expect(hasMcpAppSurface([{ id: "diff" }], "attachment-1")).toBe(false);
    expect(hasMcpAppSurface([surface], "attachment-2")).toBe(false);
  });
});

describe("withoutMcpAppSurfaces", () => {
  it("returns the same state when no app is open", () => {
    const state: ThreadRightPanelState = {
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    };
    expect(withoutMcpAppSurfaces(state)).toBe(state);
  });

  it("moves the active tab off a dropped app", () => {
    const state: ThreadRightPanelState = {
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [{ id: "diff", kind: "diff" }, surface],
    };
    expect(withoutMcpAppSurfaces(state)).toEqual({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    });
  });

  it("closes a panel that held only an app", () => {
    const state: ThreadRightPanelState = {
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    };
    expect(withoutMcpAppSurfaces(state)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });
});
