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
Before the card is saved, each tool in \`tools\` is looked up as you, and each call in \`checks\` runs as you (read-only calls only); the result lists every check. Put the page's first read calls in \`checks\`, with the exact arguments the page sends (for t3.query: {tool: "${LIVE_ARTIFACT_QUERY_TOOL}", arguments: {database: "clickhouse", query}}). Tell the reader the card works only when every check passed; otherwise fix the page or report the failing check.
Calls run as the viewer, so each viewer sees only data they may read. Show a loading and an error state for every call. When the workspace has its own UI component library or skills, build the page with them instead of hand-written tables and charts or third-party grid and chart libraries. Style with the host CSS variables; they follow light and dark mode. Prefer html_render's names, so one page draws the same in both frames: --background, --foreground, --muted, --card, --popover, --secondary, --border, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background (most with -foreground, some with -surface), --chart-1 to --chart-6, --radius, --font-sans, --font-mono. The MCP Apps names (--color-background-primary, --color-text-primary, --color-text-secondary, --color-border-primary) are set too. The frame follows the page height. List fetch() targets in connectDomains and other script or style origins in resourceDomains (cdnjs.cloudflare.com, cdn.jsdelivr.net and unpkg.com are already allowed).`;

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
    checks: Schema.optional(
      Schema.Array(
        Schema.Struct({
          tool: Schema.String,
          arguments: Schema.Record(Schema.String, Schema.Unknown),
        }),
      )
        .check(Schema.isMaxLength(5))
        .annotate({ description: "Read-only calls to run as you before the card is saved." }),
    ),
  }),
  success: Schema.Struct({
    t3McpApp: ArtifactAppReference,
    message: Schema.String,
    checks: Schema.Array(
      Schema.Struct({ tool: Schema.String, ok: Schema.Boolean, detail: Schema.String }),
    ),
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
