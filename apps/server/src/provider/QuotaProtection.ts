import {
  QuotaProtectionPolicy,
  type ModelSelection,
  type ProviderInstanceId,
  type QuotaProtectionRequest,
  type ResolveQuotaProtectionInput,
  type RunId,
  type ServerProvider,
  type SetQuotaProtectionInput,
} from "@t3tools/contracts";
import { quotaWindowMatchesModel } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { forkParked } from "../serverActivation.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import {
  cycle,
  quotaDecision,
  quotaIdentity,
  quotaOwner,
  quotaState,
  sharedObservations,
  type SavedPolicy,
  type Target,
} from "./quotaProtectionPolicy.ts";

type Selection = Pick<ModelSelection, "instanceId" | "model">;
type Stop = (request: QuotaProtectionRequest) => Effect.Effect<boolean>;
interface Task extends Target {
  instanceId: ProviderInstanceId;
  effectId: string | null;
}
interface Grant {
  account_key: string;
  run_id: string;
  token: string;
  expires_at: number | null;
}
interface RecordRow {
  account_key: string;
  revision: number;
  policy_json: string;
  windows_json: string;
}
const windowsSchema = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  }),
);
const encodeWindows = Schema.encodeSync(Schema.fromJsonString(windowsSchema));
const isPolicy = Schema.is(QuotaProtectionPolicy);
const encodePolicy = Schema.encodeSync(Schema.fromJsonString(QuotaProtectionPolicy));
const decodeWindows = Schema.decodeUnknownSync(Schema.fromJsonString(windowsSchema));
const decodePolicy = Schema.decodeUnknownSync(Schema.fromJsonString(QuotaProtectionPolicy));
const parkedAt = "9999-12-31T23:59:59.999Z";
const readyAt = "1970-01-01T00:00:00.000Z";

export class QuotaProtection extends Context.Service<
  QuotaProtection,
  {
    readonly getProviders: Effect.Effect<readonly ServerProvider[]>;
    readonly providerChanges: Stream.Stream<readonly ServerProvider[]>;
    readonly setPolicy: (input: SetQuotaProtectionInput) => Effect.Effect<boolean>;
    readonly resolve: (input: ResolveQuotaProtectionInput, stop: Stop) => Effect.Effect<boolean>;
    readonly parkIfNeeded: (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      final?: boolean,
    ) => Effect.Effect<boolean>;
    readonly isParked: (runId: RunId) => Effect.Effect<boolean>;
    readonly allowAuxiliary: (selection: Selection, runId?: RunId) => Effect.Effect<boolean>;
    readonly reconcile: Effect.Effect<void>;
    readonly monitor: Effect.Effect<void>;
  }
>()("t3/provider/QuotaProtection") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry;
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const mutex = yield* Semaphore.make(1);
  const serialized = <A, E>(operation: Effect.Effect<A, E>) =>
    operation.pipe(Effect.orDie, Effect.uninterruptible, mutex.withPermits(1));
  const policies = new Map<string, SavedPolicy>();
  for (const row of yield* sql<RecordRow>`SELECT * FROM quota_policies`) {
    policies.set(row.account_key, {
      revision: row.revision,
      policy: decodePolicy(row.policy_json),
      windows: decodeWindows(row.windows_json),
    });
  }
  const bindings = new Map(
    (yield* sql<{
      instance_id: ProviderInstanceId;
      account_key: string;
      owner_key: string;
    }>`SELECT * FROM quota_bindings`).map((r) => [
      r.instance_id,
      { account: r.account_key, owner: r.owner_key },
    ]),
  );
  let grants = yield* sql<Grant>`SELECT * FROM quota_grants`;
  const stopping = new Set<RunId>();
  const changes = yield* SubscriptionRef.make(0);
  const publish = SubscriptionRef.update(changes, (n) => n + 1);
  const enabled = () => Array.from(policies.values()).some((p) => p.policy.enabled);
  const observations = Effect.map(registry.getProviders, sharedObservations);
  const findProvider = (instanceId: ProviderInstanceId) =>
    Effect.map(observations, (ps) => ps.find((p) => p.instanceId === instanceId));
  // A failed Codex probe can omit the workspace id even though the email is still present.
  // Retain protection in this ambiguous state, but never use the previous workspace's grants.
  const keyFor = (provider: ServerProvider) => {
    const binding = bindings.get(provider.instanceId);
    const identity = quotaIdentity(provider);
    if (
      binding &&
      !provider.auth.workspaceId &&
      binding.owner === quotaOwner(provider) &&
      identity !== binding.account &&
      policies.get(binding.account)?.policy.enabled &&
      !policies.has(identity ?? "")
    )
      return binding.account;
    return identity ?? binding?.account;
  };
  const account = (provider: ServerProvider, now: number, includeEmpty = false) => {
    const key = keyFor(provider);
    if (!key) return;
    const granted = (run: string, token: string) =>
      grants.some(
        (g) =>
          g.account_key === key &&
          g.run_id === run &&
          g.token === token &&
          (g.expires_at === null || g.expires_at > now),
      );
    const state = quotaState(provider, key, policies.get(key), now, granted, includeEmpty);
    return (
      state && {
        state,
        decide: (model: string, target?: Target) =>
          quotaDecision(provider, state, model, granted, target),
      }
    );
  };
  const isParked = Effect.fn("QuotaProtection.isParked")(function* (runId: RunId) {
    return (
      (yield* sql`SELECT 1 FROM quota_waits q JOIN orchestration_v2_effect_outbox o USING(effect_id)
      WHERE q.run_id=${runId} AND o.status='pending'`.pipe(Effect.orDie)).length > 0
    );
  });
  const tasks = sql<Task>`
    SELECT r.run_id AS runId,r.thread_id AS threadId,r.provider_instance_id AS instanceId,
      json_extract(r.payload_json,'$.modelSelection.model') AS model,q.account_key AS waitingFor,q.effect_id AS effectId, NULL AS assignedTo
    FROM quota_waits q JOIN orchestration_v2_effect_outbox o USING(effect_id)
    JOIN orchestration_v2_projection_runs r ON r.run_id=q.run_id
    WHERE o.status='pending'
    UNION ALL
    SELECT run_id,thread_id,provider_instance_id,json_extract(payload_json,'$.modelSelection.model'),NULL,NULL,account_key
    FROM orchestration_v2_projection_runs LEFT JOIN quota_run_accounts USING(run_id) WHERE status IN ('running','waiting')
      AND NOT EXISTS (SELECT 1 FROM quota_waits q WHERE q.run_id=orchestration_v2_projection_runs.run_id)
  `;
  let hasWaits = (yield* sql`SELECT 1 FROM quota_waits LIMIT 1`).length > 0;
  const active = () => enabled() || hasWaits;
  const getProviders = serialized(
    Effect.gen(function* () {
      const raw = yield* registry.getProviders;
      const providers = sharedObservations(raw);
      const now = yield* Clock.currentTimeMillis;
      const rows = active() ? yield* tasks : [];
      return providers.map((provider, index) => {
        const snapshot = account(
          provider,
          now,
          rows.some(
            (row) => row.instanceId === provider.instanceId && (row.waitingFor || row.assignedTo),
          ),
        );
        if (!snapshot) return raw[index]!;
        const requests = rows.flatMap((row) => {
          if (row.instanceId !== provider.instanceId || stopping.has(row.runId)) return [];
          const request = snapshot.decide(row.model, row)?.request;
          return request ? [request] : [];
        });
        // Display the same per-window observations that decided this account's protection.
        const displayed = snapshot.state.policy.enabled ? provider : raw[index]!;
        return { ...displayed, quotaProtection: { ...snapshot.state, requests } };
      });
    }),
  );
  const providerChanges = Stream.merge(
    Stream.map(registry.streamChanges, () => undefined),
    Stream.map(SubscriptionRef.changes(changes), () => undefined),
  ).pipe(Stream.mapEffect(() => getProviders));

  const prune = Effect.gen(function* () {
    if (hasWaits)
      yield* sql`DELETE FROM quota_waits WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox o WHERE o.effect_id=quota_waits.effect_id AND o.status IN ('pending','running'))`;
    if (hasWaits) hasWaits = (yield* sql`SELECT 1 FROM quota_waits LIMIT 1`).length > 0;
    yield* sql`DELETE FROM quota_run_accounts WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=quota_run_accounts.run_id AND r.status IN ('preparing','starting','running','waiting'))`;
    if (!grants.length) return;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`DELETE FROM quota_grants WHERE expires_at<=${now} OR (run_id!='' AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=quota_grants.run_id AND r.status IN ('preparing','starting','running','waiting')))`;
    grants = yield* sql<Grant>`SELECT * FROM quota_grants`;
  });

  const wake = Effect.gen(function* () {
    if (!hasWaits) return;
    const providers = yield* observations;
    const now = yield* Clock.currentTimeMillis;
    let count = 0;
    for (const task of yield* tasks) {
      if (!task.effectId || stopping.has(task.runId)) continue;
      const provider = providers.find((p) => p.instanceId === task.instanceId);
      if (!provider || quotaIdentity(provider) !== task.waitingFor) continue;
      const snapshot = account(provider, now);
      if (
        snapshot?.decide(task.model, task)?.blocked ||
        (!snapshot && policies.get(task.waitingFor ?? "")?.policy.enabled)
      )
        continue;
      const rows = yield* sql`UPDATE orchestration_v2_effect_outbox SET available_at=${readyAt}
        WHERE effect_id=${task.effectId} AND status='pending' AND available_at=${parkedAt} RETURNING effect_id`;
      count += rows.length;
    }
    if (count) yield* outbox.notifyAvailable(count);
  });
  const reconcile = Effect.suspend(() =>
    active()
      ? serialized(
          Effect.gen(function* () {
            yield* prune;
            yield* wake;
            yield* publish;
          }),
        )
      : Effect.void,
  );

  const refreshes = new Map<string, { until: number; work: Effect.Effect<void> }>();
  const refreshIfStale = Effect.fn("QuotaProtection.refreshIfStale")(function* (
    selection: Selection,
    monitoring = false,
  ) {
    const provider = yield* findProvider(selection.instanceId);
    if (!provider) return;
    const now = yield* Clock.currentTimeMillis;
    const state = account(provider, now)?.state;
    if (
      !state?.policy.enabled ||
      provider.usageLimits?.needsUsageAccess ||
      !state.windows.some((w) => {
        const rule = state.policy.windows.find((r) => r.id === w.id);
        const matches = quotaWindowMatchesModel(provider, w, selection.model, state.windows);
        if (!rule?.enabled || matches === false) return false;
        if (matches === undefined || w.remaining === undefined) return true;
        if (!monitoring || provider.driver !== "antigravity") return false;
        const limits = provider.usageLimits;
        const at =
          limits?.windows.find((item) => item.id === w.id)?.observedAt ?? limits?.checkedAt;
        return (
          !!at && now - Date.parse(at) >= (w.remaining <= rule.threshold + 5 ? 60_000 : 120_000)
        );
      })
    )
      return;
    const existing = refreshes.get(state.accountKey);
    if (existing && existing.until > now) return yield* existing.work;
    for (const [key, entry] of refreshes) if (entry.until <= now) refreshes.delete(key);
    const work = yield* Effect.cached(
      registry
        .refreshUsageLimits(selection.instanceId, { fresh: true })
        .pipe(Effect.timeoutOption("12 seconds"), Effect.asVoid),
    );
    refreshes.set(state.accountKey, { until: now + 60_000, work });
    yield* work;
  });
  const allowAuxiliary = Effect.fn("QuotaProtection.allowAuxiliary")(
    function* (selection: Selection, runId?: RunId) {
      if (!enabled()) return true;
      const before = yield* findProvider(selection.instanceId);
      const initialKey = before && keyFor(before);
      yield* refreshIfStale(selection);
      const provider = yield* findProvider(selection.instanceId);
      if (
        initialKey &&
        policies.get(initialKey)?.policy.enabled &&
        (!provider || keyFor(provider) !== initialKey)
      )
        return false;
      if (runId) {
        const [assigned] = yield* sql<{
          account_key: string;
        }>`SELECT account_key FROM quota_run_accounts WHERE run_id=${runId}`.pipe(Effect.orDie);
        if (assigned && (!provider || quotaIdentity(provider) !== assigned.account_key))
          return false;
      }
      if (!provider)
        return !policies.get(bindings.get(selection.instanceId)?.account ?? "")?.policy.enabled;
      const current = account(provider, yield* Clock.currentTimeMillis);
      if (!current?.state.policy.enabled) return true;
      const target =
        runId &&
        grants.some((g) => g.run_id === runId && g.account_key === current.state.accountKey)
          ? (yield* tasks.pipe(Effect.orDie)).find(
              (t) => t.runId === runId && t.instanceId === selection.instanceId && !t.waitingFor,
            )
          : undefined;
      return !current.decide(selection.model, target)?.blocked;
    },
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Quota check failed before an automatic request", cause).pipe(
          Effect.as(false),
        ),
    ),
  );
  const monitor = Effect.suspend(() =>
    active()
      ? Effect.gen(function* () {
          const rows = yield* tasks.pipe(Effect.orDie);
          if (rows.length) {
            const selections = Array.from(
              new Map(rows.map((row) => [row.instanceId + "\0" + row.model, row])).values(),
            );
            yield* Effect.forEach(selections, (row) => refreshIfStale(row, true), {
              concurrency: 4,
              discard: true,
            });
          }
          const now = yield* Clock.currentTimeMillis;
          if (
            rows.length ||
            hasWaits ||
            grants.some((g) => g.expires_at !== null && g.expires_at <= now)
          )
            yield* reconcile;
          else yield* publish;
        })
      : Effect.void,
  );

  const setPolicy = Effect.fn("QuotaProtection.setPolicy")(function* (
    input: SetQuotaProtectionInput,
  ) {
    const provider = yield* findProvider(input.instanceId);
    if (!provider || quotaIdentity(provider) !== input.accountKey || !isPolicy(input.policy))
      return false;
    const state = account(provider, yield* Clock.currentTimeMillis)?.state;
    const { policy, accountKey } = input;
    if (
      !state ||
      state.revision !== input.revision ||
      state.windows.length !== policy.windows.length ||
      state.windows.some((w) => !policy.windows.some((rule) => rule.id === w.id))
    )
      return false;
    const revision = state.revision + 1;
    const windows = state.windows.map(({ id, label, kind }) => ({ id, label, kind }));
    const owner = quotaOwner(provider);
    if (!owner || state.accountKey !== accountKey) return false;
    const instances = (yield* registry.getProviders).filter((p) => quotaIdentity(p) === accountKey);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT OR REPLACE INTO quota_policies VALUES(${accountKey},${revision},${encodePolicy(policy)},${encodeWindows(windows)})`;
        yield* sql`DELETE FROM quota_grants WHERE account_key=${accountKey}`;
        for (const p of instances)
          yield* sql`INSERT OR REPLACE INTO quota_bindings VALUES(${p.instanceId},${accountKey},${owner})`;
      }),
    );
    policies.set(accountKey, { revision, policy, windows });
    for (const p of instances) bindings.set(p.instanceId, { account: accountKey, owner });
    grants = grants.filter((g) => g.account_key !== accountKey);
    yield* wake;
    yield* publish;
    return true;
  }, serialized);

  const parkIfNeeded = Effect.fn("QuotaProtection.parkIfNeeded")(function* (
    effect: EffectOutbox.OrchestrationEffectV2,
    runId: RunId,
    final = true,
  ) {
    if (!active()) return false;
    const [row] =
      yield* sql<Task>`SELECT r.run_id AS runId,r.thread_id AS threadId,r.provider_instance_id AS instanceId,
      json_extract(r.payload_json,'$.modelSelection.model') AS model,q.account_key AS waitingFor,q.effect_id AS effectId,a.account_key AS assignedTo
      FROM orchestration_v2_projection_runs r LEFT JOIN quota_waits q ON q.run_id=r.run_id
      LEFT JOIN quota_run_accounts a ON a.run_id=r.run_id
      WHERE r.run_id=${runId} AND r.thread_id=${effect.threadId}`.pipe(Effect.orDie);
    if (!row) return false;
    const before = yield* findProvider(row.instanceId);
    const initialKey =
      row.waitingFor ??
      row.assignedTo ??
      (before ? keyFor(before) : bindings.get(row.instanceId)?.account);
    yield* refreshIfStale(row);
    return yield* serialized(
      Effect.gen(function* () {
        const provider = yield* findProvider(row.instanceId);
        const switched =
          initialKey &&
          (row.waitingFor || row.assignedTo || policies.get(initialKey)?.policy.enabled) &&
          (!provider || keyFor(provider) !== initialKey);
        const snapshot =
          provider && account(provider, yield* Clock.currentTimeMillis, !!row.waitingFor);
        const bound =
          row.waitingFor ??
          (switched ? initialKey : undefined) ??
          snapshot?.state.accountKey ??
          (provider && quotaIdentity(provider)) ??
          bindings.get(row.instanceId)?.account;
        const blocked =
          bound &&
          (switched ||
            stopping.has(runId) ||
            (snapshot
              ? snapshot.decide(row.model, row)?.blocked
              : !!row.waitingFor || !!policies.get(bound)?.policy.enabled));
        if (!blocked) {
          // Session preparation and adapter retries must stay with the account that passed the first check.
          if (bound && !row.assignedTo && policies.get(bound)?.policy.enabled)
            yield* sql`INSERT OR IGNORE INTO quota_run_accounts VALUES(${runId},${bound})`;
          if (row.waitingFor && final) {
            yield* sql`DELETE FROM quota_waits WHERE effect_id=${effect.id}`;
            yield* publish;
          }
          return false;
        }
        // Restart has already interrupted the old turn. Resume just the send, never the interruption.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql`UPDATE orchestration_v2_effect_outbox
          SET status='pending',lease_owner=NULL,available_at=${parkedAt},attempt_count=attempt_count-1,
            effect_type='provider-turn.start',payload_json=json_object('type','provider-turn.start','runId',${runId})
          WHERE effect_id=${effect.id} AND status='running' AND lease_owner=${effect.leaseOwner} RETURNING effect_id`;
            if (rows.length)
              yield* sql`INSERT OR REPLACE INTO quota_waits VALUES(${effect.id},${bound},${runId})`;
          }),
        );
        hasWaits = true;
        yield* publish;
        return true;
      }),
    );
  });

  const decide = Effect.fn("QuotaProtection.decide")(function* (
    input: ResolveQuotaProtectionInput,
  ) {
    const provider = yield* findProvider(input.instanceId);
    const snapshot = provider && account(provider, yield* Clock.currentTimeMillis, true);
    if (
      !snapshot ||
      snapshot.state.accountKey !== input.accountKey ||
      snapshot.state.revision !== input.revision
    )
      return false;
    for (const row of yield* tasks) {
      if (row.instanceId !== input.instanceId || stopping.has(row.runId)) continue;
      const outcome = snapshot.decide(row.model, row);
      const request = outcome?.request;
      if (!outcome || !request || request.id !== input.requestId) continue;
      if (input.action === "stop") {
        stopping.add(row.runId);
        return request;
      }
      if (input.action === "dismiss" ? request.phase !== "notice" : !request.canContinue)
        return false;
      const exempt = input.action === "exempt";
      if (exempt && !request.canExempt) return false;
      const runId = exempt ? "" : row.runId;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const hit of outcome.hits) {
            const token = exempt && hit.window ? cycle(hit.window) : hit.token;
            const expires = hit.window?.resetsAt ? Date.parse(hit.window.resetsAt) : null;
            yield* sql`INSERT OR REPLACE INTO quota_grants VALUES(${input.accountKey},${runId},${token},${expires})`;
          }
        }),
      );
      grants = yield* sql<Grant>`SELECT * FROM quota_grants`;
      yield* wake;
      yield* publish;
      return true;
    }
    return false;
  }, serialized);
  const resolve = Effect.fn("QuotaProtection.resolve")(function* (
    input: ResolveQuotaProtectionInput,
    stop: Stop,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const answer = yield* decide(input);
        if (typeof answer === "boolean") return answer;
        return yield* restore(Effect.suspend(() => stop(answer))).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              stopping.delete(answer.runId);
              yield* reconcile;
            }),
          ),
        );
      }),
    );
  });

  yield* forkParked(
    Stream.runForEach(registry.streamChanges, () => (hasWaits ? reconcile : Effect.void)),
  );
  return QuotaProtection.of({
    getProviders,
    providerChanges,
    setPolicy,
    resolve,
    parkIfNeeded,
    isParked,
    allowAuxiliary,
    reconcile,
    monitor,
  });
}).pipe(Effect.orDie);
export const layer = Layer.effect(QuotaProtection, make).pipe(Layer.provide(EffectOutbox.layer));
