import { OrchestratorMcpFailure, type HomeWidgetError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HomeWidgets from "../../../homeWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HomeWidgetToolkit } from "./tools.ts";
// T3-CUSTOM(expbkt3): BEGIN team members reach only widgets of threads they can access.
import type { ThreadId } from "@t3tools/contracts";
import { OrchestrationAccessControl } from "../../../orchestration-v2/Services/AccessControl.ts";
import {
  filterVisibleHomeWidgets,
  type MayAccessThread,
  requireVisibleHomeWidget,
} from "../../../homeWidgetAccess.expbkt3.ts";
import { requireForkThreadAccess } from "../../forkAccess.expbkt3.ts";

/** Null for a caller that sees every widget; otherwise its per-thread check. */
const widgetAccess = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.actorUserId === null || scope.principal === "external-operator")
    return null satisfies MayAccessThread;
  const access = yield* Effect.serviceOption(OrchestrationAccessControl);
  return (threadId: ThreadId): Effect.Effect<boolean> =>
    requireForkThreadAccess(access, scope, threadId).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
});
// T3-CUSTOM(expbkt3): END

const PLACEMENT =
  "Saved. On their phone, the user long-presses the Home Screen, adds the T3 Code widget, and picks this one by title. It updates when the T3 Code app syncs.";

const toFailure = (error: HomeWidgetError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const linkedCallers = { refused: "change this environment's Home Screen widgets" } as const;

export const layer = McpToolAccess.toLayer(HomeWidgetToolkit, {
  t3_widget_set: McpToolAccess.writes(
    ({ id, title, elements }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const widgets = yield* HomeWidgets.HomeWidgetService;
        // T3-CUSTOM(expbkt3): BEGIN replacing a widget needs access to the thread that set it,
        // and a restricted caller outside a session cannot save one: a widget with no thread
        // is hidden from it, so it could never list, change or delete what it made.
        const access = yield* widgetAccess;
        if (access !== null && scope.thread === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Set Home Screen widgets from inside a T3 Code session. A widget saved outside one has no session, so only administrators could see or change it.",
          });
        if (id !== undefined)
          yield* requireVisibleHomeWidget(widgets, id, access).pipe(Effect.mapError(toFailure));
        // T3-CUSTOM(expbkt3): END
        const widget = yield* widgets
          .set({ id, content: { title, elements }, threadId: scope.thread?.threadId })
          .pipe(Effect.mapError(toFailure));
        return { widget, placement: PLACEMENT };
      }),
    { linkedCallers },
  ),
  t3_widget_list: McpToolAccess.reads(
    () =>
      // T3-CUSTOM(expbkt3): BEGIN only widgets of threads this caller can access.
      Effect.gen(function* () {
        const widgets = yield* HomeWidgets.HomeWidgetService;
        const list = yield* widgets.list().pipe(Effect.mapError(toFailure));
        return yield* filterVisibleHomeWidgets(list, yield* widgetAccess);
      }),
    // T3-CUSTOM(expbkt3): END
  ),
  t3_widget_delete: McpToolAccess.writes(
    ({ id }) =>
      Effect.gen(function* () {
        const widgets = yield* HomeWidgets.HomeWidgetService;
        // T3-CUSTOM(expbkt3): deleting a widget needs access to the thread that set it.
        yield* requireVisibleHomeWidget(widgets, id, yield* widgetAccess).pipe(
          Effect.mapError(toFailure),
        );
        return yield* widgets.delete(id).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
});
