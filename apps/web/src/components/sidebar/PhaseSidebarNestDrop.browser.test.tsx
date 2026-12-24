// T3-CUSTOM(expbkt3): a dragged session nests only after resting on a row; until
// then, and after moving on, the drop belongs to the section around the row.
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import type { ThreadShell } from "../../types";
import type { PhaseSidebarRow } from "./PhaseGroupedSidebar.logic";
import { PHASE_SIDEBAR_ROW_DRAG_TYPE } from "./PhaseSidebarGroupDrop.logic";
import {
  beginPhaseSidebarRowDrag,
  endPhaseSidebarRowDrag,
  PHASE_SIDEBAR_NEST_DWELL_MS,
  phaseSidebarNestBlockedKeys,
  phaseSidebarNestDropHandlers,
  phaseSidebarNestKey,
  useIsPhaseSidebarNestArmed,
} from "./PhaseSidebarNestDrop";

const environmentId = EnvironmentId.make("local");

function thread(id: string, parent: string | null = null): ThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId,
    parentThreadId: parent === null ? null : ThreadId.make(parent),
  } as unknown as ThreadShell;
}
const SUBJECT = thread("subject", "parent");
const THREADS = [
  SUBJECT,
  thread("parent"),
  thread("child", "subject"),
  thread("grandchild", "child"),
  thread("other"),
];
const dragged = { thread: SUBJECT } as unknown as PhaseSidebarRow;

function Target(props: { id: string; onNest: (subject: PhaseSidebarRow) => void }) {
  const key = phaseSidebarNestKey(thread(props.id));
  const armed = useIsPhaseSidebarNestArmed(key);
  return (
    <div
      data-testid={props.id}
      data-armed={armed}
      style={{ height: 40, width: 200 }}
      {...phaseSidebarNestDropHandlers(key, props.onNest)}
    />
  );
}

/** Renders the rows with a drag of `subject` in progress. */
async function mount() {
  beginPhaseSidebarRowDrag({
    row: dragged,
    nestBlockedKeys: phaseSidebarNestBlockedKeys(THREADS, SUBJECT),
  });
  const onNest = vi.fn();
  const onGroupDrop = vi.fn();
  const screen = await render(
    <div
      onDrop={(event) => {
        if (!event.isDefaultPrevented()) onGroupDrop();
      }}
    >
      {THREADS.map(({ id }) => (
        <Target key={id} id={id} onNest={onNest} />
      ))}
    </div>,
    { router: false },
  );
  const row = (id: string) => screen.container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  const fire = (
    type: string,
    id: string,
    { x = 50, payload = PHASE_SIDEBAR_ROW_DRAG_TYPE, to = null as Element | null } = {},
  ) =>
    act(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData(payload, id);
      const top = row(id).getBoundingClientRect().top;
      row(id).dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: top + 20,
          relatedTarget: to,
          dataTransfer,
        }),
      );
    });
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  const armed = (id: string) => row(id).dataset.armed === "true";
  const disposeScreen = screen[Symbol.asyncDispose].bind(screen);
  return Object.assign(screen, {
    onNest,
    onGroupDrop,
    fire,
    wait,
    armed,
    [Symbol.asyncDispose]: async () => {
      endPhaseSidebarRowDrag();
      await disposeScreen();
    },
  });
}

describe("nesting a dragged session under another", () => {
  it("leaves a quick drop to the group", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS - 1);
    expect(screen.armed("other")).toBe(false);
    await screen.fire("drop", "other");
    expect(screen.onNest).not.toHaveBeenCalled();
    expect(screen.onGroupDrop).toHaveBeenCalledOnce();
  });

  it("nests after the pointer rests, and keeps the drop from the group", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
    expect(screen.armed("other")).toBe(true);
    await screen.fire("drop", "other");
    expect(screen.onNest).toHaveBeenCalledExactlyOnceWith(dragged);
    expect(screen.onGroupDrop).not.toHaveBeenCalled();
    expect(screen.armed("other")).toBe(false);
  });

  it("restarts the wait while the pointer still travels", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS - 100);
    await screen.fire("dragover", "other", { x: 90 });
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS - 100);
    expect(screen.armed("other")).toBe(false);
    await screen.wait(100);
    expect(screen.armed("other")).toBe(true);
  });

  it("withdraws the offer when the pointer leaves the row", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
    await screen.fire("dragleave", "other", { x: 900 });
    expect(screen.armed("other")).toBe(false);
  });

  it("withdraws the offer when a clipped row is left for what covers it", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
    await screen.fire("dragleave", "other", { to: document.body });
    expect(screen.armed("other")).toBe(false);
  });

  it("ignores a drag that is not a session", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    await screen.fire("dragover", "other", { payload: "text/plain" });
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
    expect(screen.armed("other")).toBe(false);
  });

  it("forgets a drag whose source row never reported its end", async () => {
    await using screen = await mount();
    using _timers = fakeTimers();
    window.dispatchEvent(new PointerEvent("pointerdown"));
    await screen.fire("dragover", "other");
    await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
    expect(screen.armed("other")).toBe(false);
  });

  it.each(["subject", "child", "grandchild", "parent"])(
    "never offers %s as the new parent",
    async (id) => {
      await using screen = await mount();
      using _timers = fakeTimers();
      await screen.fire("dragover", id);
      await screen.wait(PHASE_SIDEBAR_NEST_DWELL_MS);
      expect(screen.armed(id)).toBe(false);
    },
  );
});
