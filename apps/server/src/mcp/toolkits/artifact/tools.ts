// T3-CUSTOM(expbkt3): live artifacts, agent-written pages that call the viewer's Toolyard tools.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  LIVE_ARTIFACT_MAX_TOOLS,
  LIVE_ARTIFACT_QUERY_TOOL,
  LIVE_ARTIFACT_TOOL_NAME,
} from "@t3tools/shared/liveArtifact.expbkt3";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Origins = Schema.Array(Schema.String).annotate({
  description:
    "Origins such as https://api.example.com. Subdomain wildcards like https://*.example.com work.",
});

const ArtifactAppReference = Schema.Struct({
  attachmentId: Schema.String,
  server: Schema.String,
  tool: Schema.String,
  resourceUri: Schema.String,
  csp: Schema.optional(
    Schema.Struct({
      connectDomains: Schema.optional(Schema.Array(Schema.String)),
      resourceDomains: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  prefersBorder: Schema.optional(Schema.Boolean),
});

const DESCRIPTION = `Show a live, interactive HTML page inline in this thread that can call backend tools as the person viewing it. Use it for dashboards, explorers and small apps that need live data; use html_render for a static page.
The page runs sandboxed. Before your scripts run, \`window.t3\` is ready:
- \`await t3.query(sql, database = "clickhouse")\` runs one read-only SQL statement (SELECT/WITH/SHOW/DESCRIBE/EXPLAIN) through ${LIVE_ARTIFACT_QUERY_TOOL} and returns its rows. List "${LIVE_ARTIFACT_QUERY_TOOL}" in \`tools\` to use it.
- \`await t3.call(name, args)\` calls a Toolyard tool by its catalog name (from tools_search, e.g. "BkCoreServices.get-data-insight") and returns its parsed result; \`t3.callTool\` returns the raw MCP result. Only tools listed in \`tools\` can be called. A tool that is not read-only asks the viewer to confirm each call.
- \`t3.sendMessage(text)\` sends a message to this thread as the viewer; \`t3.setModelContext(text)\` tells you what the viewer selected; \`t3.openLink(url)\`.
Calls run as the viewer, so each viewer sees only data they may read. Show a loading and an error state for every call. Style with the host CSS variables (--color-background-primary, --color-text-primary, --color-text-secondary, --color-border-primary, --font-sans, --font-mono); they follow light and dark mode. The frame follows the page height. Scripts and styles from cdnjs.cloudflare.com, cdn.jsdelivr.net and unpkg.com load by default; other fetch() targets must be listed in connectDomains.`;

export const ArtifactRenderTool = Tool.make(LIVE_ARTIFACT_TOOL_NAME, {
  description: DESCRIPTION,
  parameters: Schema.Struct({
    html: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000)).annotate({
        description: "Inline HTML.",
      }),
    ),
    path: Schema.optional(Schema.String.annotate({ description: "Absolute .html file path." })),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    tools: Schema.optional(
      Schema.Array(Schema.String)
        .check(Schema.isMaxLength(LIVE_ARTIFACT_MAX_TOOLS))
        .annotate({ description: "Toolyard catalog names the page may call." }),
    ),
    connectDomains: Schema.optional(Origins),
    resourceDomains: Schema.optional(Origins),
  }),
  success: Schema.Struct({
    t3McpApp: ArtifactAppReference,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Title, "Show live artifact")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ArtifactToolkit = Toolkit.make(ArtifactRenderTool);
