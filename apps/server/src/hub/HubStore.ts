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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { hubFailure } from "./HubError.ts";

/** Sessions untouched for longer leave the saved copy. */
const KEEP_DAYS = 30;
/** A file no saved session names is a leftover of a stopped copy once it is this old. */
const LEFTOVER_AGE = Duration.hours(1);
const MAX_RETRY_DELAY_MINUTES = 6 * 60;

const ExportJson = Schema.fromJsonString(Schema.toCodecJson(HubThreadExport));
const StatusJson = Schema.fromJsonString(Schema.toCodecJson(HubRunnerStatus));
const BundleJson = Schema.fromJsonString(HubBundle);
const HandoffJson = Schema.fromJsonString(HubThreadExport.fields.handoff);
const decodeExport = Schema.decodeUnknownEffect(ExportJson);
const encodeExport = Schema.encodeEffect(ExportJson);
const decodeStatus = Schema.decodeUnknownEffect(StatusJson);
const encodeStatus = Schema.encodeEffect(StatusJson);
const decodeBundle = Schema.decodeUnknownEffect(BundleJson);
const encodeBundle = Schema.encodeEffect(BundleJson);
const decodeHandoff = Schema.decodeUnknownEffect(HandoffJson);
const encodeHandoff = Schema.encodeEffect(HandoffJson);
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
  readonly handoff_json: string;
  readonly move_state: MoveState | null;
  readonly target_environment_id: string | null;
  readonly target_label: string | null;
  readonly target_thread_id: string | null;
}

/**
 * `checking` while the hub makes sure that the source is down, `pending` until the target
 * answers, then `finished`, or `returned` when it refused. A source that starts is told of
 * each one, because it can come back between any two of them.
 */
type MoveState = "checking" | "pending" | "finished" | "returned";

interface MoveRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly handoff_id: string;
  readonly target_environment_id: string;
  readonly target_label: string;
  readonly target_thread_id: string;
  readonly state: MoveState;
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

/** Where a page of the saved sessions ended. */
export type HubThreadPosition = Pick<HubSavedThread, "updatedAt" | "environmentId" | "threadId">;

export interface StoredMove {
  readonly environmentId: EnvironmentId;
  readonly moved: HubMovedThread;
  readonly state: MoveState;
}

const toMoved = (row: MoveRow): HubMovedThread => ({
  threadId: ThreadId.make(row.thread_id),
  handoffId: row.handoff_id,
  targetEnvironmentId: EnvironmentId.make(row.target_environment_id),
  targetLabel: row.target_label,
  targetThreadId: ThreadId.make(row.target_thread_id),
  returned: row.state === "returned",
});

const toMove = (row: MoveRow): StoredMove => ({
  environmentId: EnvironmentId.make(row.environment_id),
  moved: toMoved(row),
  state: row.state,
});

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
      handoff_json TEXT NOT NULL DEFAULT 'null',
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
      target_thread_id TEXT NOT NULL,
      state TEXT NOT NULL,
      moved_at TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0,
      token_hash TEXT,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  // The sessions still to copy, so one that fails does not hold the others.
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_queue (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      due_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)
  `;
  // Nothing was asked yet, so no runner counts as online from an earlier run.
  yield* sql`UPDATE hub_runners SET online = 0`;
  // The hub stopped before it asked a target, so nothing was copied there.
  yield* sql`UPDATE hub_moves SET state = 'returned', confirmed = 0 WHERE state = 'checking'`;

  const bundles = path.join(directory, "bundles");
  yield* fileSystem.makeDirectory(bundles, { recursive: true, mode: 0o700 });
  /** One file for each copy, so a stopped save never changes the file a session names. */
  const bundlePath = (bundle: Pick<HubBundle, "packId">) =>
    path.join(bundles, `${bundle.packId}.bundle`);

  const toThread = Effect.fn("HubStore.toThread")(function* (row: ThreadRow) {
    const members = yield* decodeUserIds(row.member_user_ids);
    const handoff = yield* decodeHandoff(row.handoff_json);
    const unfinished = row.move_state === "checking" || row.move_state === "pending";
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
        moveUnfinished: unfinished,
        movedTo:
          !(unfinished || row.move_state === "finished") ||
          row.target_environment_id === null ||
          row.target_thread_id === null
            ? handoff
            : {
                environmentId: EnvironmentId.make(row.target_environment_id),
                label: row.target_label ?? "",
                threadId: unfinished ? null : ThreadId.make(row.target_thread_id),
              },
      },
      userIds: [...(row.owner_user_id === null ? [] : [row.owner_user_id]), ...members],
      codeVersion: row.code_version,
    } satisfies StoredThread;
  });

  const threadColumns = sql`
    thread.environment_id, thread.thread_id, title, project_title, owner_user_id, member_user_ids,
    updated_at, saved_at, code_saved_at, code_note, code_version,
    handoff_json, move.state AS move_state, target_environment_id, target_label, target_thread_id
  `;
  const threadSource = sql`
    hub_threads AS thread LEFT JOIN hub_moves AS move
      ON move.environment_id = thread.environment_id AND move.thread_id = thread.thread_id
  `;

  /** The files this session names now, or null. */
  const savedBundle = Effect.fn("HubStore.savedBundle")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const [row] = yield* sql<{ readonly bundle_json: string | null }>`
      SELECT bundle_json FROM hub_threads
      WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
    `;
    return row === undefined || row.bundle_json === null
      ? null
      : yield* decodeBundle(row.bundle_json);
  });

  const removeThread = Effect.fn("HubStore.removeThread")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    // An open move still needs the copy: its target may not have it yet.
    const [removed] = yield* sql<{ readonly bundle_json: string | null }>`
      DELETE FROM hub_threads
      WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
        AND NOT EXISTS (
          SELECT 1 FROM hub_moves AS move
          WHERE move.environment_id = ${environmentId} AND move.thread_id = ${threadId}
            AND move.state IN ('checking', 'pending')
        )
      RETURNING bundle_json
    `;
    if (removed === undefined || removed.bundle_json === null) return;
    yield* fileSystem.remove(bundlePath(yield* decodeBundle(removed.bundle_json)), {
      force: true,
    });
  }, stored);

  /** Removes the files of copies that stopped before a session named them. */
  const removeLeftovers = Effect.gen(function* () {
    const rows = yield* sql<{ readonly bundle_json: string }>`
      SELECT bundle_json FROM hub_threads WHERE bundle_json IS NOT NULL
    `;
    const named = new Set(
      (yield* Effect.forEach(rows, (row) => decodeBundle(row.bundle_json))).map(bundlePath),
    );
    const oldest = DateTime.toEpochMillis(
      DateTime.subtractDuration(yield* DateTime.now, LEFTOVER_AGE),
    );
    for (const name of yield* fileSystem.readDirectory(bundles)) {
      const file = path.join(bundles, name);
      if (named.has(file)) continue;
      const modified = Option.getOrNull((yield* fileSystem.stat(file)).mtime);
      if (modified !== null && modified.getTime() < oldest) {
        yield* fileSystem.remove(file, { force: true });
      }
    }
  });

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

    /**
     * Forgets a runner that is no longer linked; its saved sessions stay readable. Its moves
     * keep the token it asks with at a start, so it still learns what it must not continue.
     */
    removeRunner: Effect.fn("HubStore.removeRunner")(function* (environmentId: EnvironmentId) {
      yield* sql`
        UPDATE hub_moves SET token_hash = COALESCE(
          (SELECT token_hash FROM hub_runners WHERE environment_id = ${environmentId}), token_hash)
        WHERE environment_id = ${environmentId}
      `;
      yield* sql`DELETE FROM hub_runners WHERE environment_id = ${environmentId}`;
    }, stored),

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

    /** Queues the changed sessions and moves the position on, both or neither. */
    enqueue: Effect.fn("HubStore.enqueue")(
      function* (environmentId: EnvironmentId, threadIds: ReadonlyArray<ThreadId>, cursor: number) {
        const dueAt = yield* now;
        for (const threadId of threadIds) {
          yield* sql`
            INSERT INTO hub_queue (environment_id, thread_id, due_at)
            VALUES (${environmentId}, ${threadId}, ${dueAt})
            ON CONFLICT (environment_id, thread_id) DO UPDATE SET
              attempts = 0, due_at = excluded.due_at
          `;
        }
        yield* sql`
          UPDATE hub_runners SET cursor = ${cursor} WHERE environment_id = ${environmentId}
        `;
      },
      (effect) => sql.withTransaction(effect),
      stored,
    ),

    queued: Effect.fn("HubStore.queued")(function* (environmentId: EnvironmentId) {
      const rows = yield* sql<{ readonly thread_id: string; readonly attempts: number }>`
        SELECT thread_id, attempts FROM hub_queue
        WHERE environment_id = ${environmentId} AND due_at <= ${yield* now}
        ORDER BY attempts, due_at
      `;
      return rows.map((row) => ({
        threadId: ThreadId.make(row.thread_id),
        attempts: row.attempts,
      }));
    }, stored),

    dequeue: (environmentId: EnvironmentId, threadId: ThreadId) =>
      sql`
        DELETE FROM hub_queue WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `.pipe(Effect.asVoid, stored),

    /** Tries the session again later, and less often each time. */
    requeue: Effect.fn("HubStore.requeue")(function* (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      attempts: number,
    ) {
      const minutes = Math.min(2 ** attempts, MAX_RETRY_DELAY_MINUTES);
      const dueAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes }));
      yield* sql`
        UPDATE hub_queue SET attempts = ${attempts + 1}, due_at = ${dueAt}
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `;
    }, stored),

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
        UNION SELECT environment_id FROM hub_moves WHERE token_hash = ${tokenHash}
      `.pipe(
        Effect.map((rows) =>
          rows[0] === undefined ? null : EnvironmentId.make(rows[0].environment_id),
        ),
        stored,
      ),

    /**
     * The newest saved sessions a person may see, or those after `after` in that order. A null
     * user is the server's operator, who sees all.
     */
    threadsOf: (userId: string | null, limit: number, after: HubThreadPosition | null) =>
      sql<ThreadRow>`
        SELECT ${threadColumns} FROM ${threadSource}
        WHERE (${userId} IS NULL OR owner_user_id = ${userId}
            OR EXISTS (SELECT 1 FROM json_each(member_user_ids) WHERE value = ${userId}))
          AND (${after?.updatedAt ?? null} IS NULL
            OR (updated_at, thread.environment_id, thread.thread_id)
              < (${after?.updatedAt ?? null}, ${after?.environmentId ?? null}, ${after?.threadId ?? null}))
        ORDER BY updated_at DESC, thread.environment_id DESC, thread.thread_id DESC
        LIMIT ${limit}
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
          updated_at, saved_at, export_json, handoff_json
        ) VALUES (
          ${environmentId}, ${thread.threadId}, ${thread.title}, ${thread.projectTitle},
          ${thread.ownerUserId}, ${yield* encodeUserIds(thread.memberUserIds)}, ${thread.updatedAt},
          ${yield* now}, ${yield* encodeExport(thread)}, ${yield* encodeHandoff(thread.handoff)}
        )
        ON CONFLICT (environment_id, thread_id) DO UPDATE SET
          title = excluded.title, project_title = excluded.project_title,
          owner_user_id = excluded.owner_user_id, member_user_ids = excluded.member_user_ids,
          updated_at = excluded.updated_at, saved_at = excluded.saved_at,
          export_json = excluded.export_json, handoff_json = excluded.handoff_json
      `;
    }, stored),

    saveCode: Effect.fn("HubStore.saveCode")(function* (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      version: string,
      bundle: HubBundle,
    ) {
      const previous = yield* savedBundle(environmentId, threadId);
      yield* sql`
        UPDATE hub_threads
        SET bundle_json = ${yield* encodeBundle(bundle)}, code_version = ${version},
            code_saved_at = ${yield* now}, code_note = NULL
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `;
      if (previous !== null && previous.packId !== bundle.packId) {
        yield* fileSystem.remove(bundlePath(previous), { force: true });
      }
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
      yield* removeLeftovers;
      return rows.length;
    }).pipe(stored),

    move: (environmentId: EnvironmentId, threadId: ThreadId) =>
      sql<MoveRow>`
        SELECT * FROM hub_moves
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      `.pipe(
        Effect.map(([row]) => (row === undefined ? null : toMove(row))),
        stored,
      ),

    /**
     * Written before the last look at the source, and it replaces a refused move. False when
     * the saved copy is gone, as a hold without it could never end, or the runner is, as
     * nothing could tell it of the move.
     */
    beginMove: Effect.fn("HubStore.beginMove")(function* (
      environmentId: EnvironmentId,
      moved: HubMovedThread,
    ) {
      const held = yield* sql`
        INSERT INTO hub_moves (
          environment_id, thread_id, handoff_id, target_environment_id, target_label,
          target_thread_id, state, moved_at
        )
        SELECT environment_id, thread_id, ${moved.handoffId}, ${moved.targetEnvironmentId},
          ${moved.targetLabel}, ${moved.targetThreadId}, 'checking', ${yield* now}
        FROM hub_threads
        WHERE environment_id = ${environmentId} AND thread_id = ${moved.threadId}
          AND environment_id IN (SELECT environment_id FROM hub_runners)
        ON CONFLICT (environment_id, thread_id) DO UPDATE SET
          handoff_id = excluded.handoff_id, target_environment_id = excluded.target_environment_id,
          target_label = excluded.target_label, target_thread_id = excluded.target_thread_id,
          state = excluded.state, moved_at = excluded.moved_at, confirmed = 0
        RETURNING handoff_id
      `;
      return held.length > 0;
    }, stored),

    /** The source is down and held, so the target may now get the session. */
    startMove: (environmentId: EnvironmentId, handoffId: string) =>
      sql`
        UPDATE hub_moves SET state = 'pending'
        WHERE environment_id = ${environmentId} AND handoff_id = ${handoffId}
      `.pipe(Effect.asVoid, stored),

    finishMove: (environmentId: EnvironmentId, handoffId: string, targetThreadId: ThreadId) =>
      sql`
        UPDATE hub_moves
        SET state = 'finished', confirmed = confirmed AND target_thread_id = ${targetThreadId},
            target_thread_id = ${targetThreadId}
        WHERE environment_id = ${environmentId} AND handoff_id = ${handoffId}
      `.pipe(Effect.asVoid, stored),

    /** The target refused: the source, which may have been told of the move, gets it back. */
    returnMove: (environmentId: EnvironmentId, handoffId: string) =>
      sql`
        UPDATE hub_moves SET state = 'returned', confirmed = 0
        WHERE environment_id = ${environmentId} AND handoff_id = ${handoffId}
      `.pipe(Effect.asVoid, stored),

    pendingMoves: sql<MoveRow>`SELECT * FROM hub_moves WHERE state = 'pending'`.pipe(
      Effect.map((rows) => rows.map(toMove)),
      stored,
    ),

    /**
     * The moves away from a runner; `unconfirmed` lists those a running one must act on. One
     * that is still checked only holds a start: it ends when the source turns out to run.
     */
    movedFrom: (environmentId: EnvironmentId, which: "all" | "unconfirmed") =>
      sql<MoveRow>`
        SELECT * FROM hub_moves
        WHERE environment_id = ${environmentId}
          AND (${which === "all" ? 1 : 0} = 1 OR (confirmed = 0 AND state <> 'checking'))
      `.pipe(
        Effect.map((rows) => rows.map(toMoved)),
        stored,
      ),

    /** The runner knows: only what it was told counts, since a move can change meanwhile. */
    confirmMoves: Effect.fn("HubStore.confirmMoves")(function* (
      environmentId: EnvironmentId,
      moved: ReadonlyArray<HubMovedThread>,
    ) {
      for (const move of moved) {
        yield* move.returned
          ? sql`
              DELETE FROM hub_moves
              WHERE environment_id = ${environmentId} AND handoff_id = ${move.handoffId}
                AND state = 'returned'
            `
          : sql`
              UPDATE hub_moves SET confirmed = 1
              WHERE environment_id = ${environmentId} AND handoff_id = ${move.handoffId}
                AND state <> 'returned' AND target_thread_id = ${move.targetThreadId}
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
