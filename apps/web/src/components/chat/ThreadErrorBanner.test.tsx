// T3-CUSTOM(expbkt3): the fork's Retry/Dismiss test renders the banner.
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

// T3-CUSTOM(expbkt3): the banner now reads GT hooks, which need the app's GT setup.
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
  useMessages: () => (text: string) => text,
  T: ({ children }: { children: ReactNode }) => children,
}));

import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
  // T3-CUSTOM(expbkt3): rendered by the fork's Retry/Dismiss test.
  ThreadErrorBanner,
} from "./ThreadErrorBanner";

describe("getThreadErrorBannerMessage", () => {
  it("extracts a readable nested message without trimming its whitespace", () => {
    const message =
      "  This model is not supported with a ChatGPT account.\nChoose another model.  ";
    const error = ` \n${JSON.stringify({ error: { message, code: "unsupported_model" } })}\t `;

    expect(getThreadErrorBannerMessage(error)).toBe(message);
  });
});

describe("ThreadErrorBanner", () => {
  // T3-CUSTOM(expbkt3): recovery and failed outbox actions expose explicit retry/dismiss.
  it("renders Retry and Dismiss actions for exhausted recovery", () => {
    const markup = renderToStaticMarkup(
      <ThreadErrorBanner
        error="Automatic recovery was exhausted."
        onRetry={() => {}}
        onDismiss={() => {}}
      />,
    );

    expect(markup).toContain(">Retry<");
    expect(markup).toContain('aria-label="Dismiss error"');
  });

  it("reappears when a later run fails with the same error on the same thread", () => {
    const error = "Turn failed";
    const dismissedKey = getThreadErrorBannerKey("env:thread-c", error, "run-a");
    dismissThreadErrorBannerForSession(dismissedKey);
    const laterRunKey = getThreadErrorBannerKey("env:thread-c", error, "run-b");

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(laterRunKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-c",
        error,
        isThreadErrorBannerDismissedForSession(laterRunKey),
      ),
    ).toBe(true);
  });
});
