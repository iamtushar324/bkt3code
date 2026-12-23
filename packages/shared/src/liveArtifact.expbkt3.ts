/**
 * T3-CUSTOM(expbkt3): live artifacts are agent-written HTML pages shown as MCP App cards of the
 * t3-code server. The page reaches backends only through `window.t3`, which the host answers by
 * calling the viewer's own Toolyard tools that the agent listed in `artifact_render`.
 */
import * as Predicate from "effect/Predicate";

import { MCP_APP_PROTOCOL_VERSION, type McpAppReference } from "./mcpApp.ts";

export const LIVE_ARTIFACT_SERVER = "t3-code";
export const LIVE_ARTIFACT_TOOL_NAME = "artifact_render";
export const LIVE_ARTIFACT_RESOURCE_URI = "ui://t3-code/artifact";
export const LIVE_ARTIFACT_MAX_TOOLS = 20;
const MAX_TOOL_NAME_LENGTH = 200;
// Toolyard catalog names: `<Server>.<tool>`.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;

export function isLiveArtifactReference(app: Pick<McpAppReference, "server" | "tool">): boolean {
  return app.server === LIVE_ARTIFACT_SERVER && app.tool === LIVE_ARTIFACT_TOOL_NAME;
}

const CSS_VARIABLE_NAME = /^--[a-z0-9-]+$/;

/**
 * The CSS variables the host sends an app. A live artifact gets html_render's theme names
 * (`--background`, `--chart-1`, ...) next to the MCP Apps `--color-*` names, so one page draws
 * the same in both frames. Other apps get only `mapped`: their own `:root` may use those names.
 */
export function liveArtifactStyleVariables(
  app: Pick<McpAppReference, "server" | "tool">,
  theme: Readonly<Record<string, string>>,
  mapped: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (!isLiveArtifactReference(app)) return mapped;
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(theme)) {
    if (CSS_VARIABLE_NAME.test(name) && value !== "") variables[name] = value;
  }
  return { ...variables, ...mapped };
}

/**
 * Whether the host asks the viewer before an app's tool call. A live artifact's tools are the
 * ones its agent listed and Toolyard still applies its policy, so it asks only when the viewer
 * turned that prompt on.
 */
export function mcpAppToolCallNeedsConfirm(
  app: Pick<McpAppReference, "server" | "tool">,
  readOnly: boolean,
  confirmLiveArtifactTools: boolean,
): boolean {
  if (readOnly) return false;
  return isLiveArtifactReference(app) ? confirmLiveArtifactTools : true;
}

// Toolyard's own tools (tools.execute, executeToolCode, inbox.*) would reach every tool past the
// list, under any spelling an endpoint uses for them.
const TOOLYARD_META_PREFIX = /^(?:toolyard|tools|inbox|callbacks|session|skills|access)[._]/i;
export function isLiveArtifactToolName(name: string): boolean {
  return (
    name.length <= MAX_TOOL_NAME_LENGTH &&
    TOOL_NAME_PATTERN.test(name) &&
    !TOOLYARD_META_PREFIX.test(name)
  );
}

/** The exact names the t3-code server's tool has under each provider. */
export const LIVE_ARTIFACT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "mcp__t3-code__artifact_render",
  "t3-code.artifact_render",
  "t3-code-direct.artifact_render",
]);

/** The Toolyard tools a page may call, read from the `artifact_render` call that made it. */
export function readLiveArtifactTools(input: unknown): ReadonlyArray<string> {
  const tools = Predicate.isObject(input) ? input.tools : undefined;
  if (!Array.isArray(tools)) return [];
  return [
    ...new Set(
      tools.filter(
        (tool): tool is string => typeof tool === "string" && isLiveArtifactToolName(tool),
      ),
    ),
  ].slice(0, LIVE_ARTIFACT_MAX_TOOLS);
}

// This tool also writes the prod `wip` database; a page may only read through it.
export const LIVE_ARTIFACT_QUERY_TOOL = "BkCoreServices.run-readonly-query";
const READ_STATEMENT = /^(?:select|with|show|describe|desc|explain)\b/i;

/** Matches the query tool under any spelling Toolyard may accept (case, `-` or `_`). */
export function isLiveArtifactQueryTool(name: string): boolean {
  return name.toLowerCase().replace(/_/g, "-") === LIVE_ARTIFACT_QUERY_TOOL.toLowerCase();
}

/**
 * True when the SQL is one read statement with no comments. Quoted text is skipped, so a `;`
 * or comment marker inside a string neither hides a second statement nor refuses the query.
 */
export function liveArtifactSqlIsRead(query: unknown): boolean {
  if (typeof query !== "string") return false;
  const sql = query.trim().replace(/;\s*$/, "");
  let quote: string | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (quote !== null) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    const pair = sql.slice(index, index + 2);
    if (char === ";" || char === "#" || pair === "--" || pair === "/*") return false;
  }
  return quote === null && READ_STATEMENT.test(sql);
}

/**
 * The page's side of the MCP Apps protocol: `window.t3.callTool`, `query`, `sendMessage`,
 * `openLink`, `setModelContext` and the host theme as CSS variables. Size changes follow the page.
 */
const BRIDGE_SCRIPT = `<script>(function(){
var host=window.parent,next=1,pending={},context={},listeners=[];
function post(m){host.postMessage(m,"*");}
function request(method,params){var id=next++;post({jsonrpc:"2.0",id:id,method:method,params:params||{}});return new Promise(function(resolve,reject){pending[id]={resolve:resolve,reject:reject};});}
function notify(method,params){post({jsonrpc:"2.0",method:method,params:params||{}});}
function applyContext(c){if(!c)return;for(var k in c)context[k]=c[k];var v=c.styles&&c.styles.variables;if(v){for(var name in v){if(v[name])document.documentElement.style.setProperty(name,v[name]);}}if(c.theme==="light"||c.theme==="dark"){document.documentElement.dataset.theme=c.theme;document.documentElement.style.colorScheme=c.theme;}listeners.forEach(function(f){try{f(context);}catch(e){}});}
window.addEventListener("message",function(e){if(e.source!==host)return;var m=e.data;if(!m||m.jsonrpc!=="2.0")return;
if(m.method===undefined&&m.id!==undefined&&pending[m.id]){var p=pending[m.id];delete pending[m.id];if(m.error)p.reject(new Error(m.error.message||"Request failed"));else p.resolve(m.result);return;}
if(m.method==="ui/notifications/host-context-changed"){applyContext(m.params);return;}
if(m.method==="ui/notifications/tool-input"){t3.toolInput=m.params&&m.params.arguments;return;}
if(m.id!==undefined&&m.method){post({jsonrpc:"2.0",id:m.id,result:{}});}});
function textOf(r){var c=r&&r.content;if(!Array.isArray(c))return "";return c.filter(function(b){return b&&b.type==="text";}).map(function(b){return b.text;}).join("\\n");}
function parse(r){if(r&&r.structuredContent!==undefined)return r.structuredContent;var t=textOf(r);try{return JSON.parse(t);}catch(e){return t;}}
var ready=request("ui/initialize",{protocolVersion:${JSON.stringify(MCP_APP_PROTOCOL_VERSION)},appInfo:{name:"t3-live-artifact",version:"1"},appCapabilities:{availableDisplayModes:["inline","fullscreen"]}}).then(function(r){applyContext(r&&r.hostContext);notify("ui/notifications/initialized",{});return r;});
var t3={ready:ready,context:context,toolInput:undefined,
callTool:function(name,args){return ready.then(function(){return request("tools/call",{name:name,arguments:args||{}});}).then(function(r){if(r&&r.isError){var err=new Error(textOf(r)||"Tool call failed");err.result=r;throw err;}return r;});},
call:function(name,args){return t3.callTool(name,args).then(parse);},
query:function(sql,database){return t3.call(${JSON.stringify(LIVE_ARTIFACT_QUERY_TOOL)},{database:database||"clickhouse",query:sql}).then(function(v){return v&&Array.isArray(v.data)?v.data:v;});},
sendMessage:function(text){return ready.then(function(){return request("ui/message",{role:"user",content:[{type:"text",text:String(text)}]});});},
openLink:function(url){return ready.then(function(){return request("ui/open-link",{url:String(url)});});},
setModelContext:function(text){return ready.then(function(){return request("ui/update-model-context",{content:[{type:"text",text:String(text)}]});});},
requestFullscreen:function(){return ready.then(function(){return request("ui/request-display-mode",{mode:"fullscreen"});});},
onContext:function(f){listeners.push(f);}};
window.t3=t3;
var last=0;function size(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h>0&&h!==last){last=h;notify("ui/notifications/size-changed",{height:h});}}
ready.then(function(){size();if(window.ResizeObserver){var o=new ResizeObserver(size);o.observe(document.documentElement);if(document.body)o.observe(document.body);}});
})();</script>`;

/** Puts the bridge first in the document, ahead of the page's own scripts. */
export function injectLiveArtifactBridge(html: string): string {
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype
    ? `${doctype[0]}${BRIDGE_SCRIPT}${html.slice(doctype[0].length)}`
    : `<!doctype html>${BRIDGE_SCRIPT}${html}`;
}
