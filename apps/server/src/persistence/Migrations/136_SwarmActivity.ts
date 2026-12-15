import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_swarm_activity (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT UNIQUE NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      child_id TEXT NOT NULL,
      task_id TEXT,
      replied INTEGER NOT NULL DEFAULT 0,
      occurred_at TEXT NOT NULL,
      status TEXT,
      title TEXT,
      model TEXT,
      task TEXT,
      body TEXT NOT NULL,
      clipped INTEGER NOT NULL
    )
  `;
  // Old installations retain the last task snapshot, even after event pruning.
  yield* sql`
    INSERT INTO orchestration_v2_swarm_activity
      (event_id,thread_id,run_id,instance_id,parent_id,child_id,task_id,occurred_at,status,title,model,task,body,clipped)
    SELECT 'snapshot:' || s.subagent_id,s.thread_id,s.run_id,s.provider_instance_id,s.thread_id,
      s.child_thread_id,s.subagent_id,s.updated_at,s.status,substr(json_extract(s.payload_json,'$.title'),1,96),
      substr(coalesce(json_extract(s.payload_json,'$.executedModel'),json_extract(s.payload_json,'$.model')),1,128),
      substr(json_extract(s.payload_json,'$.prompt'),1,4000),
      substr(coalesce(json_extract(s.payload_json,'$.result'),json_extract(s.payload_json,'$.progress'),''),1,12000),1
    FROM orchestration_v2_projection_subagents s
    JOIN orchestration_v2_projection_runs r ON r.run_id = s.run_id AND r.thread_id = s.thread_id
    JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id = r.provider_thread_id
    WHERE s.driver = 'codex' AND p.driver = 'codex' AND r.status <> 'rolled_back'
      AND s.child_thread_id <> s.thread_id
      AND s.provider_instance_id = r.provider_instance_id AND p.provider_instance_id = r.provider_instance_id
      AND s.child_thread_id IS NOT NULL AND json_valid(s.payload_json)
      AND json_type(s.payload_json,'$.remoteChild') IS NULL
    ORDER BY s.updated_at,s.subagent_id
  `;
  yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.hasSwarm',json('true'))
    WHERE run_id IN (SELECT run_id FROM orchestration_v2_swarm_activity) AND json_valid(payload_json)`;
  yield* sql`CREATE INDEX swarm_run_activity ON orchestration_v2_swarm_activity(thread_id, run_id, instance_id, sequence)`;
  yield* sql`CREATE INDEX swarm_task_activity ON orchestration_v2_swarm_activity(task_id, run_id, sequence) WHERE task_id IS NOT NULL`;
  yield* sql`CREATE INDEX swarm_child_activity ON orchestration_v2_swarm_activity(child_id, sequence) WHERE status IS NOT NULL`;
});
