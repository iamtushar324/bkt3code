import {
  OrchestrationDispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
// T3-CUSTOM(expbkt3): a launch refused for its proposed thread id needs a fresh id too.
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    (isOrchestrationDispatchCommandError(error) ||
      // T3-CUSTOM(expbkt3): see isOrchestrationV2ThreadLaunchError.
      isOrchestrationV2ThreadLaunchError(error)) &&
    error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}
