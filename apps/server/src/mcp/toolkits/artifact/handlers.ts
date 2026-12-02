// T3-CUSTOM(expbkt3): stores a live artifact as an MCP App card of the t3-code server.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  injectLiveArtifactBridge,
  readLiveArtifactTools,
  LIVE_ARTIFACT_RESOURCE_URI,
  LIVE_ARTIFACT_SERVER,
  LIVE_ARTIFACT_TOOL_NAME,
} from "@t3tools/shared/liveArtifact.expbkt3";
import { MCP_APP_MAX_HTML_BYTES, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../../../config.ts";
import { liveArtifactCheck } from "../../../mcpApps/LiveArtifactToolyard.expbkt3.ts";
import { snapshotMcpApp } from "../../../mcpApps/McpAppSnapshot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { ArtifactToolkit } from "./tools.ts";

const DEFAULT_RESOURCE_DOMAINS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
];

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

// The server reads the file for the caller, so only a full-access thread may pass a path.
const pageHtml = Effect.fn("ArtifactToolkit.pageHtml")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  if (input.html !== undefined && input.path === undefined) return input.html;
  if (input.path === undefined || input.html !== undefined) {
    return yield* invalid("Pass exactly one of html or path.");
  }
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  const path = input.path;
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem
    .stat(path)
    .pipe(Effect.mapError(() => invalid(`Cannot read ${path}.`)));
  if (info.type !== "File" || Number(info.size) > MCP_APP_MAX_HTML_BYTES) {
    return yield* invalid(`${path} is not an HTML file under 5 MB.`);
  }
  return yield* fileSystem
    .readFileString(path)
    .pipe(Effect.mapError(() => invalid(`Cannot read ${path}.`)));
});

const handlers = {
  artifact_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        LIVE_ARTIFACT_TOOL_NAME,
      );
      const html = yield* pageHtml(input);
      const config = yield* ServerConfig.ServerConfig;
      const resourceDomains = [...DEFAULT_RESOURCE_DOMAINS, ...(input.resourceDomains ?? [])];
      const reference = yield* snapshotMcpApp({
        attachmentsDir: config.attachmentsDir,
        threadId: thread.threadId,
        server: LIVE_ARTIFACT_SERVER,
        tool: LIVE_ARTIFACT_TOOL_NAME,
        resourceUri: LIVE_ARTIFACT_RESOURCE_URI,
        contents: [
          {
            uri: LIVE_ARTIFACT_RESOURCE_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: injectLiveArtifactBridge(html),
            _meta: {
              ui: {
                csp: {
                  resourceDomains,
                  ...(input.connectDomains === undefined
                    ? {}
                    : { connectDomains: input.connectDomains }),
                },
                prefersBorder: true,
              },
            },
          },
        ],
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `The artifact could not be saved: ${String(cause)}`,
            }),
        ),
      );
      if (reference === undefined) return yield* invalid("The page is empty or larger than 5 MB.");
      const { caller } = yield* loadCaller();
      const checks = yield* liveArtifactCheck(
        caller?.ownerUserId ?? null,
        readLiveArtifactTools(input),
        input.checks ?? [],
      );
      const failed = checks.filter((check) => !check.ok).length;
      return {
        t3McpApp: reference,
        message:
          (failed === 0
            ? "Every check passed. "
            : `${failed} check(s) failed: fix the page and call artifact_render again, or tell the reader what fails. `) +
          "Shown to the reader as a live card above your reply. Don't describe the page; reply with only what it doesn't already say.",
        checks,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ArtifactToolkit.tools>;

export const layer = McpToolAccess.toLayer(ArtifactToolkit, handlers);
