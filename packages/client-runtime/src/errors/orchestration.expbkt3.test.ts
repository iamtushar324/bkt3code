// T3-CUSTOM(expbkt3): a launch refused for its proposed thread id gives the draft a fresh id.
import { CommandId, OrchestrationV2ThreadLaunchError, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { wasBootstrapThreadDeleted } from "./orchestration.ts";

const launchError = (disposition?: "deleted") =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("launch:1"),
    projectId: ProjectId.make("project:1"),
    message: "Failed to launch thread",
    ...(disposition === undefined ? {} : { bootstrapThreadDisposition: disposition }),
  });

describe("wasBootstrapThreadDeleted for launches", () => {
  it("needs a fresh thread id when the launch refused the proposed one", () => {
    expect(wasBootstrapThreadDeleted(launchError("deleted"))).toBe(true);
  });

  it("keeps the thread id for any other launch failure", () => {
    expect(wasBootstrapThreadDeleted(launchError())).toBe(false);
  });
});
