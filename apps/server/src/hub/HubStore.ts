// T3-CUSTOM(expbkt3): the hub's own database and folder: its runners, the saved copies of
// their sessions, and the moves it made. It is apart from the server's database, so the
// hub can move to another machine as one folder.
import {
  EnvironmentId,
  HubBundle,
  HubMovedThread,
  HubRunnerStatus,
  HubThreadExport,
  ThreadId,
  type HubSavedThread,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { hubFailure } from "./HubError.ts";

/** Sessions untouched for longer leave the saved copy. */
const KEEP_DAYS = 30;

const ExportJson = Schema.fromJsonString(Schema.toCodecJson(HubThreadExport));
const StatusJson = Schema.fromJsonString(Schema.toCodecJson(HubRunnerStatus));
const BundleJson = Schema.fromJsonString(HubBundle);
const decodeExport = Schema.decodeUnknownEffect(ExportJson);
const encodeExport = Schema.encodeEffect(ExportJson);
const decodeStatus = Schema.decodeUnknownEffect(StatusJson);
const encodeStatus = Schema.encodeEffect(StatusJson);
const decodeBundle = Schema.decodeUnknownEffect(BundleJson);
const encodeBundle = Schema.encodeEffect(BundleJson);
const UserIdsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeUserIds = Schema.decodeUnknownEffect(UserIdsJson);
const encodeUserIds = Schema.encodeEffect(UserIdsJson);

interface RunnerRow {
  readonly environment_id: string;
  readonly label: string;
  readonly takes_sessions: number;
  readonly online: number;
  readonly last_seen_at: string | null;
  readonly error: string | null;
  readonly status_json: string | null;
  readonly cursor: number;
  readonly enrolled_url: string | null;
}

interface ThreadRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly project_title: string;
  readonly owner_user_id: string | null;
  readonly member_user_ids: string;
  readonly updated_at: string;
  readonly saved_at: string;
  readonly code_saved_at: string | null;
  readonly code_note: string | null;
  readonly code_version: string | null;
  readonly target_environment_id: string | null;
  readonly target_label: string | null;
  readonly target_thread_id: string | null;
}

interface MoveRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly handoff_id: string;
  readonly target_environment_id: string;
  readonly target_label: string;
  readonly target_thread_id: string | null;
}

export interface StoredRunner {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly takesSessions: boolean;
  readonly online: boolean;
  readonly lastSeenAt: string | null;
  readonly error: string | null;
  readonly status: HubRunnerStatus | null;
  readonly cursor: number;
  readonly enrolledUrl: string | null;
}

/** A saved session with the people who may see it. */
export interface StoredThread {
  readonly saved: HubSavedThread;
  readonly userIds: ReadonlyArray<string>;
  readonly codeVersion: string | null;
}

/** A move that is under way has no target session yet; a retry keeps its id. */
export interface StoredMove {
  readonly handoffId: string;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId | null;
}

const toMoved = (row: MoveRow & { readonly target_thread_id: string }): HubMovedThread => ({
  threadId: ThreadId.make(row.thread_id),
  handoffId: row.handoff_id,
  targetEnvironmentId: EnvironmentId.make(row.target_environment_id),
  targetLabel: row.target_label,
  targetThreadId: ThreadId.make(row.target_thread_id),
});

const isFinished = (row: MoveRow): row is MoveRow & { readonly target_thread_id: string } =>
  row.target_thread_id !== null;

const make = Effect.fn("HubStore.make")(function* (directory: string) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const stored = Effect.mapError(hubFailure("The hub's saved data could not be used."));

  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_runners (
      environment_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      takes_sessions INTEGER NOT NULL DEFAULT 1,
      online INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      error TEXT,
      status_json TEXT,
      cursor INTEGER NOT NULL DEFAULT 0,
      token_hash TEXT,
      enrolled_url TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_threads (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      project_title TEXT NOT NULL,
      owner_user_id TEXT,
      member_user_ids TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      export_json TEXT NOT NULL,
      bundle_json TEXT,
      code_version TEXT,
      code_saved_at TEXT,
      code_note TEXT,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_threads_updated ON hub_threads (updated_at)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_moves (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      handoff_id TEXT NOT NULL,
      target_environment_id TEXT NOT NULL,
      target_label TEXT NOT NULL,
      target_thread_id TEXT,
      moved_at TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)
  `;
  // Nothing was asked yet, so no runner counts as online from an earlier run.
  yield* sql`UPDATE hub_runners SET online = 0`;

  /** Ids come from other servers, so they are encoded before they name a file. */
  const bundlePath = (environmentId: EnvironmentId, threadId: ThreadId) =>
    path.join(
      directory,
      "bundles",
      Buffer.from(environmentId).toString("base64url"),
      `${Buffer.from(threadId).toString("base64url")}.bundle`,
    );

  const toThread = Effect.fn("HubStore.toThread")(function* (row: ThreadRow) {
    const members = yield* decodeUserIds(row.member_user_ids);
    return {
      saved: {
        environmentId: EnvironmentId.make(row.environment_id),
        threadId: ThreadId.make(row.thread_id),
        title: row.title,
        projectTitle: row.project_title,
        updatedAt: row.updated_at,
        savedAt: row.saved_at,
        codeSavedAt: row.code_saved_at,
        codeNote: row.code_note,
        movedTo:
          row.target_environment_id === null || row.target_thread_id === null
            ? null
            : {
                environmentId: EnvironmentId.make(row.target_environment_id),
                label: row.target_label ?? "",
                threadId: ThreadId.make(row.target_thread_id),
              },
      },
      userIds: [...(row.owner_user_id === null ? [] : [row.owner_user_id]), ...members],
      codeVersion: row.code_version,
    } satisfies StoredThread;
  });

  const threadColumns = sql`
    thread.environment_id, thread.thread_id, title, project_title, owner_user_id, member_user_ids,
    updated_at, saved_at, code_saved_at, code_note, code_version,
    target_environment_id, target_label, target_thread_id
  `;
  const threadSource = sql`
    hub_threads AS thread LEFT JOIN hub_moves AS move
      ON move.environment_id = thread.environment_id AND move.thread_id = thread.thread_id
  `;

  const removeThread = Effect.fn("HubStore.removeThread")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    yield* sql`
      DELETE FROM hub_threads WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
    `;
    yield* fileSystem.remove(bundlePath(environmentId, threadId), { force: true });
  }, stored);

  return {
    directory,
    bundlePath,

    runners: sql<RunnerRow>`SELECT * FROM hub_runners ORDER BY label, environment_id`.pipe(
      Effect.flatMap(
        Effect.forEach((row) =>
          Effect.gen(function* () {
            return {
              environmentId: EnvironmentId.make(row.environment_id),
              label: row.label,
              takesSessions: row.takes_sessions === 1,
              online: row.online === 1,
              lastSeenAt: row.last_seen_at,
              error: row.error,
              // A status this build cannot read is replaced by the next poll.
              status:
                row.status_json === null
                  ? null
                  : yield* decodeStatus(row.status_json).pipe(Effect.orElseSucceed(() => null)),
              cursor: row.cursor,
              enrolledUrl: row.enrolled_url,
            } satisfies StoredRunner;
          }),
        ),
      ),
      stored,
    ),

    addRunner: (environmentId: EnvironmentId, label: string) =>
      sql`
        INSERT INTO hub_runners (environment_id, label) VALUES (${environmentId}, ${label})
        ON CONFLICT (environment_id) DO UPDATE SET label = excluded.label
      `.pipe(Effect.asVoid, stored),

    /** Forgets a runner that is no longer linked; its saved sessions stay readable. */
    removeRunner: (environmentId: EnvironmentId) =>
      sql`DELETE FROM hub_runners WHERE environment_id = ${environmentId}`.pipe(
        Effect.asVoid,
        stored,
      ),

    runnerAnswered: Effect.fn("HubStore.runnerAnswered")(function* (
      environmentId: EnvironmentId,
      status: HubRunnerStatus,
    ) {
      yield* sql`
        UPDATE hub_runners
        SET online = 1, error = NULL, last_seen_at = ${yield* now},
            status_json = ${yield* encodeStatus(status)}
        WHERE environment_id = ${environmentId}
      `;
    }, stored),

    runnerFailed: (environmentId: EnvironmentId, error: string) =>
      sql`
        UPDATE hub_runners SET online = 0, error = ${error} WHERE environment_id = ${environmentId}
      `.pipe(Effect.asVoid, stored),

    setTakesSessions: (environmentId: EnvironmentId, takes: boolean) =>
      sql`
        UPDATE hub_runners SET takes_sessions = ${takes ? 1 : 0}
        WHERE environment_id = ${environmentId}
      `.pipe(Effect.asVoid, stored),

    /** Whether Auto may pick the hub's own server; kept apart from the linked runners. */
    hubTakesSessions: sql<{ readonly value: string }>`
      SELECT value FROM hub_settings WHERE name = 'hub_takes_sessions'
    `.pipe(
      Effect.map(([row]) => row?.value !== "0"),
      stored,
    ),

    setHubTakesSessions: (takes: boolean) =>
      sql`
        INSERT INTO hub_settings (name, value) VALUES ('hub_takes_sessions', ${takes ? "1" : "0"})
        ON CONFLICT (name) DO UPDATE SET value = excluded.value
      `.pipe(Effect.asVoid, stored),

    setCursor: (environmentId: EnvironmentId, cursor: number) =>
      sql`UPDATE hub_runners SET cursor = ${cursor} WHERE environment_id = ${environmentId}`.pipe(
        Effect.asVoid,
        stored,
      ),

    setToken: (environmentId: EnvironmentId, tokenHash: string) =>
      sql`
        UPDATE hub_runners SET token_hash = ${tokenHash}, enrolled_url = NULL
        WHERE environment_id = ${environmentId}
      `.pipe(Effect.asVoid, stored),

    setEnrolled: (environmentId: EnvironmentId, url: string) =>
      sql`UPDATE hub_runners SET enrolled_url = ${url} WHERE environment_id = ${environmentId}`.pipe(
        Effect.asVoid,
        stored,
      ),

    runnerOfToken: (tokenHash: string) =>
      sql<{ readonly environment_id: string }>`
        SELECT environment_id FROM hub_runners WHERE token_hash = ${tokenHash}
      `.pipe(
        Effect.map((rows) =>
          rows[0] === undefined ? null : EnvironmentId.make(rows[0].environment_id),
        ),
        stored,
      ),

    threads: sql<ThreadRow>`
      SELECT ${threadColumns} FROM ${threadSource} ORDER BY updated_at DESC
    `.pipe(Effect.flatMap(Effect.forEach(toThread)), stored),

    thread: (environmentId: EnvironmentId, threadId: ThreadId) =>
      sql<ThreadRow>`
        SELECT ${threadColumns} FROM ${threadSource}
        WHERE thread.environment_id = ${environmentId} AND thread.thread_id = ${threadId}
      `.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined ? Effect.succeed(null) : toThread(rows[0]),
        ),
        stored,
      ),

    threadCounts: sql<{ readonly environment_id: string; readonly count: number }>`
      SELECT environment_id, COUNT(*) AS count FROM hub_threads GROUP BY environment_id
    `.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.environment_id, row.count]))),
      stored,
    ),

    content: Effect.fn("HubStore.content")(function* (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) {
      const [row] = yield* sql<{
        readonly export_json: string;
        readonly bundle_json: string | null;
      }>`
        SELECT export_json, bundle_json FROM hub_threads
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `;
      if (row === undefined) return null;
      return {
        thread: yield* decodeExport(row.export_json),
        bundle: row.bundle_json === null ? null : yield* decodeBundle(row.bundle_json),
      };
    }, stored),

    saveThread: Effect.fn("HubStore.saveThread")(function* (
      environmentId: EnvironmentId,
      thread: HubThreadExport,
    ) {
      yield* sql`
        INSERT INTO hub_threads (
          environment_id, thread_id, title, project_title, owner_user_id, member_user_ids,
          updated_at, saved_at, export_json
        ) VALUES (
          ${environmentId}, ${thread.threadId}, ${thread.title}, ${thread.projectTitle},
          ${thread.ownerUserId}, ${yield* encodeUserIds(thread.memberUserIds)}, ${thread.updatedAt},
          ${yield* now}, ${yield* encodeExport(thread)}
        )
        ON CONFLICT (environment_id, thread_id) DO UPDATE SET
          title = excluded.title, project_title = excluded.project_title,
          owner_user_id = excluded.owner_user_id, member_user_ids = excluded.member_user_ids,
          updated_at = excluded.updated_at, saved_at = excluded.saved_at,
          export_json = excluded.export_json
      `;
    }, stored),

    saveCode: Effect.fn("HubStore.saveCode")(function* (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      version: string,
      bundle: HubBundle,
    ) {
      yield* sql`
        UPDATE hub_threads
        SET bundle_json = ${yield* encodeBundle(bundle)}, code_version = ${version},
            code_saved_at = ${yield* now}, code_note = NULL
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `;
    }, stored),

    /** Keeps an earlier copy of the files, and says why the newest is missing. */
    codeNotSaved: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      version: string,
      note: string,
    ) =>
      sql`
        UPDATE hub_threads SET code_version = ${version}, code_note = ${note}
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `.pipe(Effect.asVoid, stored),

    removeThread,

    removeOldThreads: Effect.gen(function* () {
      const cutoff = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: KEEP_DAYS }),
      );
      const rows = yield* sql<{ readonly environment_id: string; readonly thread_id: string }>`
        SELECT environment_id, thread_id FROM hub_threads WHERE updated_at < ${cutoff}
      `;
      for (const row of rows) {
        yield* removeThread(EnvironmentId.make(row.environment_id), ThreadId.make(row.thread_id));
      }
      return rows.length;
    }).pipe(stored),

    move: (environmentId: EnvironmentId, threadId: ThreadId) =>
      sql<MoveRow>`
        SELECT * FROM hub_moves
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? null
            : ({
                handoffId: row.handoff_id,
                targetEnvironmentId: EnvironmentId.make(row.target_environment_id),
                targetThreadId:
                  row.target_thread_id === null ? null : ThreadId.make(row.target_thread_id),
              } satisfies StoredMove),
        ),
        stored,
      ),

    beginMove: Effect.fn("HubStore.beginMove")(function* (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      move: {
        readonly handoffId: string;
        readonly targetEnvironmentId: EnvironmentId;
        readonly targetLabel: string;
      },
    ) {
      yield* sql`
        INSERT INTO hub_moves (
          environment_id, thread_id, handoff_id, target_environment_id, target_label, moved_at
        ) VALUES (
          ${environmentId}, ${threadId}, ${move.handoffId}, ${move.targetEnvironmentId},
          ${move.targetLabel}, ${yield* now}
        )
        ON CONFLICT (environment_id, thread_id) DO NOTHING
      `;
    }, stored),

    finishMove: (environmentId: EnvironmentId, threadId: ThreadId, targetThreadId: ThreadId) =>
      sql`
        UPDATE hub_moves SET target_thread_id = ${targetThreadId}, confirmed = 0
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `.pipe(Effect.asVoid, stored),

    cancelMove: (environmentId: EnvironmentId, threadId: ThreadId) =>
      sql`
        DELETE FROM hub_moves
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
          AND target_thread_id IS NULL
      `.pipe(Effect.asVoid, stored),

    /** The finished moves away from a runner; `unconfirmed` lists those it did not mark yet. */
    movedFrom: (environmentId: EnvironmentId, which: "all" | "unconfirmed") =>
      sql<MoveRow>`
        SELECT * FROM hub_moves
        WHERE environment_id = ${environmentId} AND confirmed <= ${which === "all" ? 1 : 0}
      `.pipe(
        Effect.map((rows) => rows.filter(isFinished).map(toMoved)),
        stored,
      ),

    confirmMoves: Effect.fn("HubStore.confirmMoves")(function* (
      environmentId: EnvironmentId,
      moved: ReadonlyArray<HubMovedThread>,
    ) {
      for (const move of moved) {
        yield* sql`
          UPDATE hub_moves SET confirmed = 1
          WHERE environment_id = ${environmentId} AND handoff_id = ${move.handoffId}
        `;
      }
    }, stored),
  };
});

export class HubStore extends Context.Service<HubStore, Effect.Success<ReturnType<typeof make>>>()(
  "t3/hub/HubStore",
) {}

/** Opens the hub's folder, which holds copies of private chats and code. */
export const layer = (directory: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
      return Layer.effect(HubStore, make(directory)).pipe(
        Layer.provide(
          NodeSqliteClient.layer({
            filename: path.join(directory, "hub.sqlite"),
            writerWorker: true,
          }),
        ),
      );
    }),
  );
