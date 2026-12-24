// T3-CUSTOM(expbkt3): holding a dragged session still over another session's row
// offers to nest it there. The wait keeps a quick drop meaning "move to this
// group"; only an armed row takes the drop away from its section.
import {
  collectDescendantThreadIds,
  scopedThreadLineageKey,
  type PhaseSidebarRow,
} from "@t3tools/client-runtime/state/phase-sidebar";
import type { DragEvent as ReactDragEvent } from "react";
import { create } from "zustand";

import type { ThreadShell } from "../../types";
import { PHASE_SIDEBAR_ROW_DRAG_TYPE } from "./PhaseSidebarGroupDrop.logic";

/** How long the pointer rests on a row before the row offers to nest. */
export const PHASE_SIDEBAR_NEST_DWELL_MS = 700;
/** Pointer travel that still counts as resting. */
const NEST_REST_TOLERANCE_PX = 6;

interface PhaseSidebarRowDrag {
  readonly row: PhaseSidebarRow;
  /** Rows that cannot become the parent; null when the dragged row cannot nest. */
  readonly nestBlockedKeys: ReadonlySet<string> | null;
}

// Only one mouse drag runs at a time. Outside React state, so a drag re-renders
// only the row that arms and the section it hovers.
let activeDrag: PhaseSidebarRowDrag | null = null;
let dwell: { key: string; x: number; y: number; timer: number } | null = null;
const useArmedNestTarget = create<{ readonly key: string | null }>()(() => ({ key: null }));

function resetNestTarget(): void {
  if (dwell !== null) window.clearTimeout(dwell.timer);
  dwell = null;
  if (useArmedNestTarget.getState().key !== null) useArmedNestTarget.setState({ key: null });
}

export function beginPhaseSidebarRowDrag(drag: PhaseSidebarRowDrag): void {
  endPhaseSidebarRowDrag();
  activeDrag = drag;
  // A source row that unmounts mid-drag never gets dragend. No pointer event
  // fires during a drag, so the next press proves this one is over.
  window.addEventListener("pointerdown", endPhaseSidebarRowDrag, { capture: true, once: true });
}

export function endPhaseSidebarRowDrag(): void {
  resetNestTarget();
  activeDrag = null;
  window.removeEventListener("pointerdown", endPhaseSidebarRowDrag, { capture: true });
}

/** The session row being dragged right now. */
export function draggedPhaseSidebarRow(): PhaseSidebarRow | null {
  return activeDrag?.row ?? null;
}

export function phaseSidebarNestKey(thread: Pick<ThreadShell, "environmentId" | "id">): string {
  return scopedThreadLineageKey(thread.environmentId, thread.id);
}

/**
 * Rows `subject` cannot nest under: itself, its descendants (a loop), and its
 * current parent (already there). The same rule as "Move under session…".
 */
export function phaseSidebarNestBlockedKeys(
  threads: ReadonlyArray<ThreadShell>,
  subject: ThreadShell,
): ReadonlySet<string> {
  const blocked = new Set(collectDescendantThreadIds(threads, subject.id, subject.environmentId));
  blocked.add(phaseSidebarNestKey(subject));
  if (subject.parentThreadId != null) {
    blocked.add(
      scopedThreadLineageKey(
        subject.parentEnvironmentId ?? subject.environmentId,
        subject.parentThreadId,
      ),
    );
  }
  return blocked;
}

export function useIsPhaseSidebarNestArmed(key: string): boolean {
  return useArmedNestTarget((state) => state.key === key);
}

function isSessionDrag(event: ReactDragEvent<HTMLElement>): boolean {
  return activeDrag !== null && event.dataTransfer.types.includes(PHASE_SIDEBAR_ROW_DRAG_TYPE);
}

/**
 * Drag handlers for one row as a nest target. An armed row calls
 * preventDefault, which tells the section around it that the drop is taken.
 */
export function phaseSidebarNestDropHandlers(
  key: string,
  onNest: (subject: PhaseSidebarRow) => void,
) {
  const claimIfArmed = (event: ReactDragEvent<HTMLElement>): boolean => {
    if (!isSessionDrag(event) || useArmedNestTarget.getState().key !== key) return false;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    return true;
  };
  return {
    onDragEnter: (event: ReactDragEvent<HTMLElement>) => {
      claimIfArmed(event);
    },
    onDragOver: (event: ReactDragEvent<HTMLElement>) => {
      if (!isSessionDrag(event) || claimIfArmed(event)) return;
      const blocked = activeDrag?.nestBlockedKeys ?? null;
      if (blocked === null || blocked.has(key)) {
        resetNestTarget();
        return;
      }
      const { clientX: x, clientY: y } = event;
      if (dwell?.key === key && Math.hypot(x - dwell.x, y - dwell.y) <= NEST_REST_TOLERANCE_PX) {
        return;
      }
      resetNestTarget();
      const target = event.currentTarget;
      const timer = window.setTimeout(() => {
        // The row may have moved to another section, away from the pointer.
        if (target.isConnected) useArmedNestTarget.setState({ key });
      }, PHASE_SIDEBAR_NEST_DWELL_MS);
      dwell = { key, x, y, timer };
    },
    onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
      // Crossing between the row's own children also fires dragleave.
      const next = event.relatedTarget;
      if (next instanceof Node) {
        if (!event.currentTarget.contains(next)) resetNestTarget();
        return;
      }
      // WebKit gives no relatedTarget, so the pointer position decides.
      const rect = event.currentTarget.getBoundingClientRect();
      const inside =
        event.clientX > rect.left + 1 &&
        event.clientX < rect.right - 1 &&
        event.clientY > rect.top + 1 &&
        event.clientY < rect.bottom - 1;
      if (!inside) resetNestTarget();
    },
    onDrop: (event: ReactDragEvent<HTMLElement>) => {
      const subject = activeDrag?.row ?? null;
      const armed = claimIfArmed(event);
      resetNestTarget();
      if (!armed || subject === null) return;
      endPhaseSidebarRowDrag();
      onNest(subject);
    },
  };
}
