// T3-CUSTOM(expbkt3): BEGIN — launch errors carry the same disposition.
import {
  OrchestrationDispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts";
// T3-CUSTOM(expbkt3): END
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
// T3-CUSTOM(expbkt3): a launch refused for its proposed thread id needs a fresh id too.
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  // T3-CUSTOM(expbkt3): BEGIN — a launch refused for its proposed thread id counts too.
  return (
    (isOrchestrationDispatchCommandError(error) || isOrchestrationV2ThreadLaunchError(error)) &&
    error.bootstrapThreadDisposition === "deleted"
  );
  // T3-CUSTOM(expbkt3): END
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}
