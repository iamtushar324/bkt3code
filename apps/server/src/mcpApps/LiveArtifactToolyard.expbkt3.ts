// T3-CUSTOM(expbkt3): live artifact tool calls run on the viewer's own Toolyard connection.
import type { McpAppCallToolResult, McpAppToolInfo, UserId } from "@t3tools/contracts";
import {
  isLiveArtifactQueryTool,
  liveArtifactSqlIsRead,
} from "@t3tools/shared/liveArtifact.expbkt3";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  managedToolyardCredentialForUrl,
  managedToolyardIntegration,
} from "../toolyard/ToolyardIntegration.ts";

const PROTOCOL_VERSION = "2025-06-18";
const SESSION_TTL_MS = 5 * 60_000;
const INFO_TTL_MS = 5 * 60_000;
const MAX_RESULT_CHARS = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 1_000;
const UNAVAILABLE = "Toolyard did not answer. Try again in a moment.";

export class LiveArtifactToolyardError extends Schema.TaggedError<LiveArtifactToolyardError>()(
  "LiveArtifactToolyardError",
  { detail: Schema.String },
) {}

interface Connection {
  readonly url: string;
  readonly token: string;
}

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const isToolyardError = Schema.is(LiveArtifactToolyardError);
// Request ids must not repeat within an MCP session, and sessions are shared by a viewer's calls.
let nextRequestId = 1;
/** A tool as the endpoint's tools/list names it. */
interface ListedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly readOnly: boolean;
}
interface Session {
  readonly id: string | null;
  readonly expiresAt: number;
  // Keyed by toolKey: endpoints spell names with "." or "_" (tools.search, tools_search).
  readonly tools: ReadonlyMap<string, ListedTool>;
}
const sessions = new Map<string, Session>();
const MAX_LIST_PAGES = 10;
const toolKey = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase();
const infos = new Map<string, { readonly info: McpAppToolInfo; readonly expiresAt: number }>();

const remember = <V>(cache: Map<string, V>, key: string, value: V) => {
  if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  cache.set(key, value);
};

const refuse = (detail: string) => new LiveArtifactToolyardError({ detail });

const connectionFor = Effect.fn("LiveArtifactToolyard.connection")(
  function* (userId: UserId) {
    const integration = yield* managedToolyardIntegration(userId);
    if (!integration?.enabled || !integration.credentialConfigured) return undefined;
    const token = yield* managedToolyardCredentialForUrl(userId, integration.url);
    return token ? ({ url: integration.url, token } satisfies Connection) : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/** One JSON-RPC exchange. Streamable HTTP answers with JSON or an event stream carrying it. */
const rpc = Effect.fn("LiveArtifactToolyard.rpc")(
  function* (
    connection: Connection,
    sessionId: string | null,
    body: Record<string, unknown>,
    id: number | null,
  ) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(connection.url).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${connection.token}`,
          "mcp-protocol-version": PROTOCOL_VERSION,
          "x-t3-client-source": "live-artifact",
          // Toolyard serves its tools_search / tools_execute surface to this client kind, the
          // same one the native agent proxy (ToolyardNativeProxy) announces.
          "x-toolyard-client": "cli",
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
        }),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    );
    const session = response.headers["mcp-session-id"] ?? null;
    if (id === null || response.status < 200 || response.status >= 300) {
      return { status: response.status, session, result: undefined as unknown };
    }
    const text = yield* response.text;
    if (text.length > MAX_RESULT_CHARS) return yield* refuse("The result is too large.");
    // Each event's `data:` lines join with newlines to form one JSON message.
    const lines = (response.headers["content-type"] ?? "").includes("text/event-stream")
      ? text.split(/\r?\n\r?\n/).flatMap((event) => {
          const data = event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""));
          return data.length === 0 ? [] : [data.join("\n")];
        })
      : [text];
    const messages = yield* Effect.forEach(lines, (line) =>
      decodeJson(line).pipe(Effect.orElseSucceed(() => undefined)),
    );
    const message = messages.find((entry) => Predicate.isObject(entry) && entry.id === id);
    if (!Predicate.isObject(message)) return yield* refuse("Toolyard sent no answer.");
    if (Predicate.isObject(message.error)) {
      const detail = message.error.message;
      return yield* refuse(typeof detail === "string" ? detail : "Toolyard refused the request.");
    }
    return { status: response.status, session, result: message.result };
  },
  Effect.timeout("60 seconds"),
  Effect.mapError((cause) => (isToolyardError(cause) ? cause : refuse(UNAVAILABLE))),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
);

const openSession = Effect.fn("LiveArtifactToolyard.openSession")(function* (
  connection: Connection,
  key: string,
) {
  const id = nextRequestId++;
  const opened = yield* rpc(
    connection,
    null,
    {
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "t3-live-artifact", version: "1" },
      },
    },
    id,
  );
  if (opened.status < 200 || opened.status >= 300) {
    return yield* refuse(`Toolyard returned HTTP ${opened.status}.`);
  }
  yield* rpc(
    connection,
    opened.session,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    null,
  );
  // Read the endpoint's own tool names: a Toolyard endpoint may list its meta tools under
  // another spelling, or list the user's tools directly.
  const tools = new Map<string, ListedTool>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listId = nextRequestId++;
    const listed = yield* rpc(
      connection,
      opened.session,
      {
        jsonrpc: "2.0",
        id: listId,
        method: "tools/list",
        params: cursor === undefined ? {} : { cursor },
      },
      listId,
    );
    const result = listed.result;
    if (!Predicate.isObject(result) || !Array.isArray(result.tools)) break;
    for (const tool of result.tools) {
      if (!Predicate.isObject(tool) || typeof tool.name !== "string") continue;
      const annotations = Predicate.isObject(tool.annotations) ? tool.annotations : {};
      tools.set(toolKey(tool.name), {
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        readOnly: annotations.readOnlyHint === true,
      });
    }
    if (typeof result.nextCursor !== "string" || result.nextCursor === "") break;
    cursor = result.nextCursor;
  }
  const now = yield* Clock.currentTimeMillis;
  const session: Session = { id: opened.session, expiresAt: now + SESSION_TTL_MS, tools };
  remember(sessions, key, session);
  return session;
});

/** The open session for this user and endpoint, opening one when none is live. */
const sessionFor = Effect.fn("LiveArtifactToolyard.session")(function* (
  connection: Connection,
  userId: UserId,
) {
  const key = `${userId}\n${connection.url}`;
  const now = yield* Clock.currentTimeMillis;
  const cached = sessions.get(key);
  return cached !== undefined && cached.expiresAt > now
    ? cached
    : yield* openSession(connection, key);
});

const callToolyard = Effect.fn("LiveArtifactToolyard.call")(function* (
  connection: Connection,
  userId: UserId,
  name: string,
  args: Record<string, unknown>,
) {
  const key = `${userId}\n${connection.url}`;
  for (const attempt of [0, 1]) {
    const session = yield* sessionFor(connection, userId);
    // Call the tool by the name this endpoint lists for it.
    const listedName = session.tools.get(toolKey(name))?.name ?? name;
    const id = nextRequestId++;
    const reply = yield* rpc(
      connection,
      session.id,
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: listedName, arguments: args },
      },
      id,
    );
    // An expired session answers 404 (or 400); open a new one once.
    if ((reply.status === 404 || reply.status === 400) && attempt === 0) {
      sessions.delete(key);
      continue;
    }
    if (reply.status < 200 || reply.status >= 300) {
      // A rotated credential must not keep the old session.
      if (reply.status === 401 || reply.status === 403) sessions.delete(key);
      return yield* refuse(`Toolyard returned HTTP ${reply.status}.`);
    }
    return reply.result;
  }
  return yield* refuse("Toolyard closed the session.");
});

const reasonFor = (name: string) =>
  `A live artifact in a T3 thread called ${name} for the person viewing it.`;

const resultValue = Effect.fn("LiveArtifactToolyard.resultValue")(function* (result: unknown) {
  if (!Predicate.isObject(result)) return undefined;
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = Array.isArray(result.content)
    ? result.content.find(
        (block): block is { type: "text"; text: string } =>
          Predicate.isObject(block) && block.type === "text" && typeof block.text === "string",
      )?.text
    : undefined;
  if (text === undefined) return undefined;
  return yield* decodeJson(text).pipe(Effect.orElseSucceed(() => undefined));
});

const errorResult = (text: string): McpAppCallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/** Looks a tool up in the viewer's Toolyard catalog: the entry, or why the lookup failed. */
const lookupTool = Effect.fn("LiveArtifactToolyard.lookup")(function* (
  connection: Connection,
  userId: UserId,
  name: string,
) {
  // An endpoint that lists the user's tools directly describes the tool itself.
  const listing = yield* sessionFor(connection, userId).pipe(
    Effect.map((session) => ({ tools: session.tools, error: undefined })),
    Effect.catchTags({
      LiveArtifactToolyardError: (error) =>
        Effect.succeed({ tools: undefined, error: error.detail }),
    }),
  );
  if (listing.error !== undefined) return { found: undefined, error: listing.error };
  const direct = listing.tools?.get(toolKey(name));
  if (direct !== undefined) {
    const found: Record<string, unknown> = {
      name,
      run: "now",
      read_only: direct.readOnly,
      description: direct.description,
      input_schema: direct.inputSchema,
    };
    return { found, error: undefined };
  }
  if (listing.tools !== undefined && !listing.tools.has(toolKey("tools_search"))) {
    return { found: undefined, error: undefined };
  }
  const result = yield* callToolyard(connection, userId, "tools_search", {
    query: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    mode: "regex",
    limit: 1,
    detail: "full",
    _reason: reasonFor(name),
  }).pipe(
    Effect.map((value) => ({ result: value, error: undefined })),
    Effect.catchTags({
      LiveArtifactToolyardError: (error) =>
        Effect.succeed({ result: undefined, error: error.detail }),
    }),
  );
  if (result.error !== undefined) return { found: undefined, error: result.error };
  const value = yield* resultValue(result.result);
  const found =
    Predicate.isObject(value) && Array.isArray(value.results)
      ? value.results.find(
          (entry): entry is Record<string, unknown> =>
            Predicate.isObject(entry) && entry.name === name,
        )
      : undefined;
  return { found, error: undefined };
});

/** The page may call only tools the agent listed, and Toolyard must not block them for the viewer. */
export const liveArtifactToolInfo = Effect.fn("LiveArtifactToolyard.toolInfo")(function* (
  userId: UserId,
  name: string,
  allowed: boolean,
) {
  // A tool that is not known to be read-only asks the viewer before each call.
  const fallback: McpAppToolInfo = {
    callable: allowed,
    readOnly: isLiveArtifactQueryTool(name),
    title: name,
  };
  if (!allowed) return fallback;
  const key = `${userId}\n${name}`;
  const now = yield* Clock.currentTimeMillis;
  const cached = infos.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.info;
  const connection = yield* connectionFor(userId);
  // Without a connection the call itself explains what is missing.
  if (connection === undefined) return fallback;
  const { found, error } = yield* lookupTool(connection, userId, name);
  // A failed lookup lets the call reach Toolyard, which enforces its own policy and explains the
  // failure to the page; a tool not known to be read-only still asks the viewer first.
  if (error !== undefined) return fallback;
  const info: McpAppToolInfo =
    found === undefined
      ? { callable: false, readOnly: false, title: name }
      : {
          callable: found.run !== "blocked",
          // The query tool also writes `wip`; callTool lets a page run only read statements.
          readOnly: found.read_only === true || isLiveArtifactQueryTool(name),
          title: name,
          tool: {
            name,
            ...(typeof found.description === "string" ? { description: found.description } : {}),
            inputSchema: found.input_schema,
          },
        };
  remember(infos, key, { info, expiresAt: now + INFO_TTL_MS });
  return info;
});

export const liveArtifactCallTool = Effect.fn("LiveArtifactToolyard.callTool")(function* (
  userId: UserId,
  name: string,
  args: Record<string, unknown>,
) {
  if (isLiveArtifactQueryTool(name) && !liveArtifactSqlIsRead(args.query)) {
    return errorResult(
      "A live artifact may run only one read statement (SELECT, WITH, SHOW, DESCRIBE or EXPLAIN).",
    );
  }
  const connection = yield* connectionFor(userId);
  if (connection === undefined) {
    return errorResult(
      "You have no Toolyard connection on this T3 server. Connect Toolyard in Settings, then reload the card.",
    );
  }
  // An endpoint that lists the tool runs it by name; otherwise Toolyard's tools_execute runs it.
  const direct = yield* sessionFor(connection, userId).pipe(
    Effect.map((session) => session.tools.has(toolKey(name))),
    Effect.orElseSucceed(() => false),
  );
  return yield* (
    direct
      ? callToolyard(connection, userId, name, { ...args, _reason: reasonFor(name) })
      : callToolyard(connection, userId, "tools_execute", {
          tool: name,
          arguments: args,
          _reason: reasonFor(name),
        })
  ).pipe(
    Effect.map((result): McpAppCallToolResult => {
      if (!Predicate.isObject(result) || !Array.isArray(result.content)) {
        return errorResult("Toolyard sent a result this card cannot read.");
      }
      return {
        content: result.content,
        ...(result.structuredContent === undefined
          ? {}
          : { structuredContent: result.structuredContent }),
        ...(result.isError === true ? { isError: true } : {}),
      };
    }),
    Effect.catchTags({
      LiveArtifactToolyardError: (error) => Effect.succeed(errorResult(error.detail)),
    }),
  );
});

export interface LiveArtifactCheck {
  readonly tool: string;
  readonly ok: boolean;
  readonly detail: string;
}

const MAX_CHECK_DETAIL = 1_500;
const clip = (text: string) =>
  text.length > MAX_CHECK_DETAIL ? `${text.slice(0, MAX_CHECK_DETAIL)}…` : text;

/**
 * Runs what the page will run, as the given user, so the agent learns whether the card works
 * before it says so: each listed tool is looked up, and each read-only probe call is made.
 */
export const liveArtifactCheck = Effect.fn("LiveArtifactToolyard.check")(function* (
  userId: UserId | null,
  tools: ReadonlyArray<string>,
  probes: ReadonlyArray<{ readonly tool: string; readonly arguments: Record<string, unknown> }>,
) {
  if (userId === null) {
    return [
      { tool: "*", ok: false, detail: "Not checked: this thread has no owner to run as." },
    ] satisfies ReadonlyArray<LiveArtifactCheck>;
  }
  const connection = yield* connectionFor(userId);
  if (connection === undefined) {
    return [
      {
        tool: "*",
        ok: false,
        detail: "Not checked: the thread owner has no Toolyard connection on this T3 server.",
      },
    ] satisfies ReadonlyArray<LiveArtifactCheck>;
  }
  const lookups = yield* Effect.forEach(tools, (name) =>
    lookupTool(connection, userId, name).pipe(Effect.map((lookup) => ({ name, ...lookup }))),
  );
  const listed = yield* sessionFor(connection, userId).pipe(
    Effect.map((session) => [...session.tools.values()].map((tool) => tool.name)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const listedNames =
    listed.length === 0
      ? "no tools"
      : `${listed.slice(0, 20).join(", ")}${listed.length > 20 ? ` and ${listed.length - 20} more` : ""}`;
  const toolChecks = lookups.map(({ name, found, error }): LiveArtifactCheck => {
    if (error !== undefined) return { tool: name, ok: false, detail: `Lookup failed: ${error}` };
    if (found === undefined)
      return {
        tool: name,
        ok: false,
        detail: `Not in the Toolyard catalog for this user. The endpoint lists: ${listedNames}.`,
      };
    if (found.run === "blocked")
      return { tool: name, ok: false, detail: "Toolyard blocks this tool for this user." };
    return { tool: name, ok: true, detail: `Callable (run: ${String(found.run)}).` };
  });
  const probeChecks = yield* Effect.forEach(probes, (probe) =>
    Effect.gen(function* () {
      const lookup = lookups.find((entry) => entry.name === probe.tool);
      if (lookup === undefined)
        return { tool: probe.tool, ok: false, detail: "Not run: the tool is not in tools." };
      const readOnly = lookup.found?.read_only === true || isLiveArtifactQueryTool(probe.tool);
      if (!readOnly)
        return {
          tool: probe.tool,
          ok: false,
          detail: "Not run: only read-only calls are checked.",
        };
      const result = yield* liveArtifactCallTool(userId, probe.tool, probe.arguments);
      const text = result.content
        .flatMap((block) =>
          Predicate.isObject(block) && block.type === "text" && typeof block.text === "string"
            ? [block.text]
            : [],
        )
        .join("\n");
      return {
        tool: probe.tool,
        ok: result.isError !== true,
        detail: clip(text || "(no text result)"),
      } satisfies LiveArtifactCheck;
    }),
  );
  return [...toolChecks, ...probeChecks];
});
