/**
 * T3-CUSTOM(expbkt3): which MCP app cards the reader widened, by timeline row id.
 * Kept for the page session only, so a virtualized row that remounts stays wide.
 */
import { create } from "zustand";

interface McpAppCardWidthState {
  readonly wideRowIds: Readonly<Record<string, true>>;
  toggle: (rowId: string) => void;
}

export const useMcpAppCardWidthStore = create<McpAppCardWidthState>()((set) => ({
  wideRowIds: {},
  toggle: (rowId) =>
    set((state) => {
      if (state.wideRowIds[rowId] !== true) {
        return { wideRowIds: { ...state.wideRowIds, [rowId]: true } };
      }
      const { [rowId]: _narrowed, ...wideRowIds } = state.wideRowIds;
      return { wideRowIds };
    }),
}));
