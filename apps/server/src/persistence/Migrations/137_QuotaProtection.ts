import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE quota_policies (
    account_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, policy_json TEXT NOT NULL, windows_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE quota_bindings (instance_id TEXT PRIMARY KEY, account_key TEXT NOT NULL, owner_key TEXT NOT NULL)`;
  yield* sql`CREATE TABLE quota_grants (
    account_key TEXT NOT NULL, run_id TEXT NOT NULL, token TEXT NOT NULL, expires_at INTEGER,
    PRIMARY KEY (account_key, run_id, token)
  )`;
  yield* sql`CREATE TABLE quota_run_accounts (run_id TEXT PRIMARY KEY, account_key TEXT NOT NULL)`;
  yield* sql`CREATE TABLE quota_waits (
    effect_id TEXT PRIMARY KEY, account_key TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE
  )`;
  yield* sql`CREATE INDEX quota_active_runs ON orchestration_v2_projection_runs (provider_instance_id,run_id)
             WHERE status IN ('running','waiting')`;
});
