// T3-CUSTOM(expbkt3): the fork's durable work items correlate turns by client execution id.
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ProviderSendTurnInput } from "./provider.ts";

const decodeProviderSendTurnInput = Schema.decodeUnknownSync(ProviderSendTurnInput);

describe("ProviderSendTurnInput", () => {
  it("preserves a client execution id for durable correlation", () => {
    const parsed = decodeProviderSendTurnInput({
      threadId: "thread-1",
      clientExecutionId: "work-item-1",
      input: "continue",
    });

    expect(parsed.clientExecutionId).toBe("work-item-1");
  });
});
