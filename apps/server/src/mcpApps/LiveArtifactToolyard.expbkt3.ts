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
const sessions = new Map<string, { readonly id: string | null; readonly expiresAt: number }>();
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
  const now = yield* Clock.currentTimeMillis;
  const session = { id: opened.session, expiresAt: now + SESSION_TTL_MS };
  remember(sessions, key, session);
  return session;
});

const callToolyard = Effect.fn("LiveArtifactToolyard.call")(function* (
  connection: Connection,
  userId: UserId,
  name: string,
  args: Record<string, unknown>,
) {
  const key = `${userId}\n${connection.url}`;
  for (const attempt of [0, 1]) {
    const now = yield* Clock.currentTimeMillis;
    const cached = sessions.get(key);
    const session =
      cached !== undefined && cached.expiresAt > now ? cached : yield* openSession(connection, key);
    const id = nextRequestId++;
    const reply = yield* rpc(
      connection,
      session.id,
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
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

/** The page may call only tools the agent listed, and Toolyard must not block them for the viewer. */
export const liveArtifactToolInfo = Effect.fn("LiveArtifactToolyard.toolInfo")(function* (
  userId: UserId,
  name: string,
  allowed: boolean,
) {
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
  const result = yield* callToolyard(connection, userId, "tools_search", {
    query: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    mode: "regex",
    limit: 1,
    detail: "full",
    _reason: reasonFor(name),
  }).pipe(Effect.orElseSucceed(() => undefined));
  // A lookup that failed cannot prove the tool is allowed for the viewer, so the call waits.
  if (result === undefined) return { callable: false, readOnly: false, title: name };
  const value = yield* resultValue(result);
  const found =
    Predicate.isObject(value) && Array.isArray(value.results)
      ? value.results.find(
          (entry): entry is Record<string, unknown> =>
            Predicate.isObject(entry) && entry.name === name,
        )
      : undefined;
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
  return yield* callToolyard(connection, userId, "tools_execute", {
    tool: name,
    arguments: args,
    _reason: reasonFor(name),
  }).pipe(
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
