// T3-CUSTOM(expbkt3): which phone Home Screen widgets a team member may see and change.
// Upstream widgets carry no owner; one an agent set names its thread, so a member reaches
// only widgets whose thread they can access. Widgets with no thread stay with operators and
// admins, who pass `null` and see all.
import {
  HomeWidgetError,
  type HomeWidget,
  type HomeWidgetId,
  type HomeWidgetListResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as HomeWidgets from "./homeWidgets.ts";

/** Whether this caller may access a thread (a failed check reads as no); null sees every widget. */
export type MayAccessThread = ((threadId: ThreadId) => Effect.Effect<boolean>) | null;

const visible = (widget: HomeWidget, may: MayAccessThread): Effect.Effect<boolean> =>
  may === null
    ? Effect.succeed(true)
    : widget.threadId === undefined
      ? Effect.succeed(false)
      : may(widget.threadId);

/** The list with only the widgets this caller may see. */
export const filterVisibleHomeWidgets = (
  list: HomeWidgetListResult,
  may: MayAccessThread,
): Effect.Effect<HomeWidgetListResult> =>
  may === null
    ? Effect.succeed(list)
    : Effect.filter(list.widgets, (widget) => visible(widget, may)).pipe(
        Effect.map((widgets) => ({ ...list, widgets })),
      );

/** Fails as a missing widget unless this caller may see it, so existence never leaks. */
export const requireVisibleHomeWidget = (
  service: HomeWidgets.HomeWidgetService["Service"],
  id: HomeWidgetId,
  may: MayAccessThread,
): Effect.Effect<void, HomeWidgetError> =>
  may === null
    ? Effect.void
    : service.list().pipe(
        Effect.flatMap(({ widgets }) => {
          const widget = widgets.find((candidate) => candidate.id === id);
          return widget === undefined ? Effect.succeed(false) : visible(widget, may);
        }),
        Effect.flatMap((allowed) =>
          allowed
            ? Effect.void
            : Effect.fail(
                new HomeWidgetError({
                  message: `No Home Screen widget has id ${id}.`,
                  widgetId: id,
                }),
              ),
        ),
      );
