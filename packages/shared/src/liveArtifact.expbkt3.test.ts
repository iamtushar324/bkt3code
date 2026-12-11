import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { htmlRenderTheme } from "./htmlRender.ts";
import {
  injectLiveArtifactBridge,
  isLiveArtifactQueryTool,
  LIVE_ARTIFACT_QUERY_TOOL,
  liveArtifactSqlIsRead,
  liveArtifactStyleVariables,
  mcpAppToolCallNeedsConfirm,
  readLiveArtifactTools,
} from "./liveArtifact.expbkt3.ts";
import { T3_CODE_DARK_THEME_COLORS, T3_CODE_LIGHT_THEME_COLORS } from "./themePalettes.ts";
import { mcpAppFromToolItem } from "./toolOutput.ts";

describe("liveArtifactSqlIsRead", () => {
  it("accepts one read statement", () => {
    expect(liveArtifactSqlIsRead("SELECT 1")).toBe(true);
    expect(liveArtifactSqlIsRead("  with t as (select 1) select * from t;")).toBe(true);
    expect(liveArtifactSqlIsRead("DESCRIBE TABLE sales")).toBe(true);
    expect(liveArtifactSqlIsRead("SELECT 'a;b', 'it''s -- fine' FROM t")).toBe(true);
  });

  it("refuses writes, several statements, comments and non-strings", () => {
    expect(liveArtifactSqlIsRead("INSERT INTO wip.t SELECT 1")).toBe(false);
    expect(liveArtifactSqlIsRead("DROP TABLE wip.t")).toBe(false);
    expect(liveArtifactSqlIsRead("SELECT 1; DROP TABLE wip.t")).toBe(false);
    expect(liveArtifactSqlIsRead("-- SELECT\nCREATE VIEW wip.v AS SELECT 1")).toBe(false);
    expect(
      liveArtifactSqlIsRead("SELECT '/*'; CREATE OR REPLACE VIEW wip.x AS SELECT 1; SELECT '*/'"),
    ).toBe(false);
    expect(liveArtifactSqlIsRead("SELECT 1 # note")).toBe(false);
    expect(liveArtifactSqlIsRead("SELECT 'open")).toBe(false);
    expect(liveArtifactSqlIsRead("")).toBe(false);
    expect(liveArtifactSqlIsRead(undefined)).toBe(false);
  });

  it("finds the query tool under other spellings", () => {
    expect(isLiveArtifactQueryTool("bkcoreservices.run_readonly_query")).toBe(true);
    expect(isLiveArtifactQueryTool("BkCoreServices.get-data-insight")).toBe(false);
  });
});

describe("readLiveArtifactTools", () => {
  it("keeps unique Toolyard catalog names only", () => {
    expect(
      readLiveArtifactTools({
        tools: [
          LIVE_ARTIFACT_QUERY_TOOL,
          LIVE_ARTIFACT_QUERY_TOOL,
          "no-server",
          4,
          "A.b",
          "toolyard.tools_execute",
          "tools.execute",
          "Inbox.request",
        ],
      }),
    ).toEqual([LIVE_ARTIFACT_QUERY_TOOL, "A.b"]);
    expect(readLiveArtifactTools({ html: "<p>" })).toEqual([]);
    expect(readLiveArtifactTools(null)).toEqual([]);
  });
});

describe("mcpAppFromToolItem for live artifacts", () => {
  const output = {
    t3McpApp: {
      attachmentId: "thread-1-html",
      server: "t3-code",
      tool: "artifact_render",
      resourceUri: "ui://t3-code/artifact",
    },
  };

  it("finds the card under each provider's name for the tool", () => {
    for (const toolName of [
      "mcp__t3-code__artifact_render",
      "t3-code.artifact_render",
      "t3-code-direct.artifact_render",
    ]) {
      expect(mcpAppFromToolItem({ toolName, output })?.tool).toBe("artifact_render");
    }
  });

  it("ignores a card claimed by another tool", () => {
    expect(mcpAppFromToolItem({ toolName: "mcp__other__artifact_render", output })).toBe(undefined);
    expect(mcpAppFromToolItem({ toolName: "t3-code.html_render", output })).toBe(undefined);
    expect(mcpAppFromToolItem({ toolName: "artifact_render", output })).toBe(undefined);
  });
});

describe("injectLiveArtifactBridge", () => {
  interface Posted {
    readonly id?: number;
    readonly method?: string;
    readonly params?: unknown;
  }
  interface Bridge {
    readonly ready: Promise<unknown>;
    readonly query: (sql: string) => Promise<unknown>;
    readonly call: (name: string, args: object) => Promise<unknown>;
  }
  const run = (html: string) => {
    const posted: Array<Posted> = [];
    const listeners: Array<(event: unknown) => void> = [];
    const host = { postMessage: (message: Posted) => posted.push(message) };
    const style = { setProperty: () => {} };
    const window: { parent: typeof host; addEventListener: unknown; t3?: Bridge } = {
      parent: host,
      addEventListener: (_type: string, listener: (event: unknown) => void) =>
        listeners.push(listener),
    };
    const document = {
      documentElement: { style, dataset: {}, getBoundingClientRect: () => ({ height: 240 }) },
      body: null,
    };
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    NodeVM.runInNewContext(script, { window, document, Promise, JSON, Math, String, Array });
    const deliver = (data: unknown) =>
      listeners.forEach((listener) => listener({ source: host, data }));
    return { posted, deliver, t3: window.t3! };
  };

  it("goes first, after the doctype", () => {
    const html = injectLiveArtifactBridge("<!doctype html><script>page()</script>");
    expect(html.indexOf("window.t3=t3")).toBeLessThan(html.indexOf("page()"));
    expect(html.startsWith("<!doctype html><script>")).toBe(true);
  });

  it("initializes, then sends tool calls over the MCP Apps protocol", async () => {
    const { posted, deliver, t3 } = run(injectLiveArtifactBridge("<p>hi</p>"));
    expect(posted[0]).toMatchObject({ id: 1, method: "ui/initialize" });

    const rows = t3.query("SELECT 1");
    deliver({ jsonrpc: "2.0", id: 1, result: { hostContext: { theme: "dark" } } });
    await t3.ready;
    await Promise.resolve();
    await Promise.resolve();
    expect(posted.map((message) => message.method)).toContain("ui/notifications/initialized");
    const call = posted.find((message) => message.method === "tools/call")!;
    expect(call.params).toEqual({
      name: LIVE_ARTIFACT_QUERY_TOOL,
      arguments: { database: "clickhouse", query: "SELECT 1" },
    });
    deliver({
      jsonrpc: "2.0",
      id: call.id,
      result: { content: [{ type: "text", text: JSON.stringify({ data: [{ n: 1 }] }) }] },
    });
    await expect(rows).resolves.toEqual([{ n: 1 }]);
  });

  it("rejects a tool error with its text", async () => {
    const { posted, deliver, t3 } = run(injectLiveArtifactBridge("<p>hi</p>"));
    deliver({ jsonrpc: "2.0", id: 1, result: {} });
    const pending = t3.call("A.b", {});
    await t3.ready;
    await Promise.resolve();
    await Promise.resolve();
    const call = posted.find((message) => message.method === "tools/call")!;
    deliver({
      jsonrpc: "2.0",
      id: call.id,
      result: { content: [{ type: "text", text: "no access" }], isError: true },
    });
    await expect(pending).rejects.toThrow("no access");
  });
});

describe("mcpAppToolCallNeedsConfirm", () => {
  const artifact = { server: "t3-code", tool: "artifact_render" };
  const otherApp = { server: "grafana", tool: "dashboard" };

  it("asks before a live artifact write only when the viewer turned the prompt on", () => {
    expect(mcpAppToolCallNeedsConfirm(artifact, false, false)).toBe(false);
    expect(mcpAppToolCallNeedsConfirm(artifact, false, true)).toBe(true);
  });

  it("always asks before another app's write and never before a read", () => {
    expect(mcpAppToolCallNeedsConfirm(otherApp, false, false)).toBe(true);
    expect(mcpAppToolCallNeedsConfirm(otherApp, true, true)).toBe(false);
    expect(mcpAppToolCallNeedsConfirm(artifact, true, true)).toBe(false);
  });
});

describe("liveArtifactStyleVariables", () => {
  const artifact = { server: "t3-code", tool: "artifact_render" };
  const otherApp = { server: "grafana", tool: "dashboard" };
  const light = htmlRenderTheme(T3_CODE_LIGHT_THEME_COLORS, "light").variables;
  const dark = htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark").variables;
  const mappedFrom = (theme: Readonly<Record<string, string>>) => ({
    "--color-background-primary": theme["--background"]!,
    "--color-text-primary": theme["--foreground"]!,
    "--font-sans": theme["--font-sans"]!,
  });

  it("gives a live artifact the html_render names and the mapped --color-* names", () => {
    const variables = liveArtifactStyleVariables(artifact, light, mappedFrom(light));
    expect(variables).toMatchObject(light);
    expect(variables).toMatchObject(mappedFrom(light));
    expect(variables["--chart-1"]).toBe(light["--chart-1"]);
    expect(variables["--chart-6"]).toBe(light["--chart-6"]);
    expect(variables["--background"]).toBe(light["--background"]);
  });

  it("gives another app only the mapped names", () => {
    const mapped = mappedFrom(light);
    expect(liveArtifactStyleVariables(otherApp, light, mapped)).toBe(mapped);
  });

  it("follows the light and dark themes", () => {
    const fromLight = liveArtifactStyleVariables(artifact, light, mappedFrom(light));
    const fromDark = liveArtifactStyleVariables(artifact, dark, mappedFrom(dark));
    expect(fromLight["--background"]).not.toBe(fromDark["--background"]);
    expect(fromLight["--color-background-primary"]).not.toBe(
      fromDark["--color-background-primary"],
    );
  });

  it("never overwrites a mapped name and skips names that are not CSS variables", () => {
    const variables = liveArtifactStyleVariables(
      artifact,
      { "--font-sans": "theme-font", "--chart-2": "#123456", color: "red", "--empty": "" },
      { "--font-sans": "mapped-font" },
    );
    expect(variables).toEqual({ "--chart-2": "#123456", "--font-sans": "mapped-font" });
  });
});
