// T3-CUSTOM(expbkt3): before upstream's send_mode (1136, backfilled 'queue'), the fork
// steered a bound task's prompt when no ifBusy was stored. A run now follows send_mode
// unless ifBusy is set, so store 'steer' for existing bound tasks that have no ifBusy.
// Additive and idempotent: options without ifBusy gain it, other rows stay as they are.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Options that do not parse as an object are left alone; a run already ignores them.
  yield* sql`
    UPDATE scheduled_task_fork_options
    SET options_json = json_set(options_json, '$.ifBusy', 'steer')
    WHERE CASE
      WHEN json_valid(options_json)
        THEN json_type(options_json) = 'object' AND json_type(options_json, '$.ifBusy') IS NULL
      ELSE 0
    END
      AND task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id IS NOT NULL)
  `;
  yield* sql`
    INSERT INTO scheduled_task_fork_options (task_id, options_json)
    SELECT task_id, '{"ifBusy":"steer"}' FROM scheduled_tasks WHERE thread_id IS NOT NULL
    ON CONFLICT (task_id) DO NOTHING
  `;
});
