// T3-CUSTOM(expbkt3): existing bound scheduled tasks keep the fork's default steer once
// upstream's send_mode (1136) backfills 'queue'.
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration1161 from "./1161_ScheduledTaskBoundIfBusySteer.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const insertTask = (sql: SqlClient.SqlClient, taskId: string, threadId: string | null) => sql`
  INSERT INTO scheduled_tasks (
    task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
    workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
    created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
    last_run_status, last_run_error, run_count
  ) VALUES (
    ${taskId}, 'Task', 'Prompt', 1, '{"type":"interval","everyMs":60000}', 'project-1',
    ${threadId}, '{}', '{}', 'full-access', 'default', 'user-1', 'app',
    '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL, NULL, 'never', NULL, 0
  )
`;

layer("1161_ScheduledTaskBoundIfBusySteer", (it) => {
  it.effect("stores steer only for bound tasks without an explicit ifBusy, once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 1160 });

      yield* insertTask(sql, "bound-no-options", "thread-1");
      yield* insertTask(sql, "bound-other-options", "thread-2");
      yield* insertTask(sql, "bound-queue", "thread-3");
      yield* insertTask(sql, "unbound", null);
      yield* insertTask(sql, "unbound-options", null);
      yield* sql`
        INSERT INTO scheduled_task_fork_options (task_id, options_json) VALUES
          ('bound-other-options', '{"ownerUserId":"user-1","quiet":true}'),
          ('bound-queue', '{"ifBusy":"queue"}'),
          ('unbound-options', '{"quiet":true}')
      `;

      yield* runMigrations({ toMigrationInclusive: 1161 });

      const read = sql<{ readonly task_id: string; readonly options_json: string }>`
        SELECT task_id, options_json FROM scheduled_task_fork_options ORDER BY task_id
      `;
      const options = (rows: ReadonlyArray<{ task_id: string; options_json: string }>) =>
        Object.fromEntries(rows.map((row) => [row.task_id, JSON.parse(row.options_json)]));
      const migrated = yield* read;
      assert.deepStrictEqual(options(migrated), {
        "bound-no-options": { ifBusy: "steer" },
        "bound-other-options": { ownerUserId: "user-1", quiet: true, ifBusy: "steer" },
        "bound-queue": { ifBusy: "queue" },
        "unbound-options": { quiet: true },
      });

      yield* Migration1161;
      assert.deepStrictEqual(yield* read, migrated);
    }),
  );
});
