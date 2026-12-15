import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { QuotaProtection, layer } from "./QuotaProtection.ts";
import { quotaIdentity, sharedObservations } from "./quotaProtectionPolicy.ts";

const instanceId = ProviderInstanceId.make("agy");
const epoch = "1970-01-01T00:00:00.000Z";
const five = "1970-01-01T05:00:00.000Z";
const week = "1970-01-08T00:00:00.000Z";
const initial: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: "user@example.test" },
  checkedAt: epoch,
  models: [],
  skills: [],
  slashCommands: [],
  usageLimits: {
    checkedAt: epoch,
    windows: [
      { id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 80, resetsAt: five },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 90,
        resetsAt: week,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude/GPT · Weekly",
        usedPercent: 12,
        resetsAt: week,
      },
    ],
  },
};
const gemini = { instanceId, model: "gemini-4" };
const claude = { instanceId, model: "claude-opus" };
const runId = RunId.make("run-1");
const threadId = ThreadId.make("thread-1");
const setup = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const sql = yield* SqlClient.SqlClient;
  const provider = yield* Ref.make(initial);
  const refreshes = yield* Ref.make(0);
  const siblings = yield* Ref.make<readonly ServerProvider[]>([]);
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const gateLayer = layer.pipe(
    Layer.provide(
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        ...registry,
        getProviders: Effect.gen(function* () {
          return [yield* Ref.get(provider), ...(yield* Ref.get(siblings))];
        }),
        refreshUsageLimits: () => Ref.update(refreshes, (n) => n + 1),
      }),
    ),
  );
  const gate = yield* QuotaProtection.pipe(Effect.provide(gateLayer));
  const state = Effect.map(gate.getProviders, (ps) => ps[0]!.quotaProtection!);
  const start = yield* state;
  assert.isFalse(start.policy.enabled);
  assert.strictEqual(start.policy.mode, "ask");
  assert.deepStrictEqual(
    start.policy.windows.map((w) => w.threshold),
    [20, 20, 20],
  );
  const policy = { ...start.policy, enabled: true };
  const input = { instanceId, accountKey: start.accountKey, revision: 0, policy };
  const apply = gate.setPolicy(input);
  assert.isTrue(yield* apply);
  assert.isFalse(yield* apply);
  const seed = (status: "running" | "starting") => sql`
    INSERT INTO orchestration_v2_projection_runs (thread_id,run_id,ordinal,provider_instance_id,provider,status,requested_at,payload_json)
    VALUES (${threadId},${runId},1,${instanceId},'antigravity',${status},${epoch},json_object('modelSelection',json_object('model',${gemini.model})))`;
  return {
    provider,
    siblings,
    refreshes,
    gateLayer,
    gate,
    state,
    seed,
    outbox,
    input: { ...input, revision: 1 },
  };
});
const dependencies = Layer.merge(EffectOutbox.layer, ProviderRegistry.layerEmpty).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("persists a wait and scopes cycle grants to the original account, window and reset", () =>
  Effect.gen(function* () {
    const { provider, gateLayer, gate, state, seed, outbox, input } = yield* setup;
    yield* seed("starting");
    yield* outbox.enqueue([
      {
        id: "start",
        threadId,
        commandId: CommandId.make("send"),
        request: { type: "provider-turn.start", runId },
      },
    ]);
    const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test" }));
    assert.isTrue(yield* gate.parkIfNeeded(claim, runId));
    const waited = yield* state;
    const request = waited.requests[0]!;
    assert.deepStrictEqual(request.reasons, ["gemini-5h", "gemini-weekly"]);
    const exempt = { ...input, requestId: request.id, action: "exempt" as const };
    yield* Ref.set(provider, {
      ...initial,
      auth: { status: "authenticated", email: "other@example.test" },
      usageLimits: undefined,
    });
    const other = yield* state;
    assert.notStrictEqual(other.accountKey, input.accountKey);
    assert.isFalse(other.requests[0]!.canContinue);
    assert.deepStrictEqual(other.requests[0]!.reasons, []);
    assert.isFalse(yield* gate.resolve(exempt, () => Effect.die("stop")));
    yield* gate.reconcile;
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "test" })));
    yield* Ref.set(provider, { ...initial, displayName: "Renamed" });
    yield* Effect.gen(function* () {
      const again = yield* QuotaProtection;
      assert.deepStrictEqual((yield* again.getProviders)[0]?.quotaProtection, waited);
      assert.isTrue(yield* again.resolve(exempt, () => Effect.die("stop")));
      assert.isTrue(yield* again.allowAuxiliary(gemini));
      assert.deepStrictEqual(
        (yield* again.getProviders)[0]?.quotaProtection?.windows.map((w) => w.exempt),
        [true, true, false],
      );
    }).pipe(Effect.provide(Layer.fresh(gateLayer)));
    yield* TestClock.adjust("5 hours");
    yield* Ref.set(provider, {
      ...initial,
      usageLimits: {
        checkedAt: five,
        windows: initial.usageLimits!.windows.map((w) =>
          w.kind === "session" ? { ...w, resetsAt: "1970-01-01T10:00:00.000Z" } : w,
        ),
      },
    });
    yield* Effect.gen(function* () {
      const again = yield* QuotaProtection;
      assert.isFalse(yield* again.allowAuxiliary(gemini));
      const refreshed = (yield* again.getProviders)[0]!.quotaProtection!;
      assert.deepStrictEqual(refreshed.requests[0]?.reasons, ["gemini-5h"]);
      assert.isFalse(yield* again.resolve(exempt, () => Effect.die("stop")));
    }).pipe(Effect.provide(Layer.fresh(gateLayer)));
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "never marks an active swarm stopped or grants a new assignment the running task's consent",
  () =>
    Effect.gen(function* () {
      const { provider, siblings, gate, state, seed, input } = yield* setup;
      yield* seed("running");
      const active = (yield* state).requests[0]!;
      assert.strictEqual(active.phase, "running");
      assert.isTrue(yield* gate.allowAuxiliary(claude));
      assert.isFalse(yield* gate.allowAuxiliary(gemini));
      const started = yield* Deferred.make<void>();
      const stop = yield* gate
        .resolve({ ...input, requestId: active.id, action: "stop" }, () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      assert.deepStrictEqual((yield* state).requests, []);
      yield* Fiber.interrupt(stop);
      assert.deepStrictEqual((yield* state).requests, [active]);
      assert.isFalse(
        yield* gate.resolve({ ...input, requestId: active.id, action: "stop" }, () =>
          Effect.succeed(false),
        ),
      );
      assert.deepStrictEqual((yield* state).requests, [active]);
      assert.isTrue(
        yield* gate.resolve({ ...input, requestId: active.id, action: "continue" }, () =>
          Effect.die("stop"),
        ),
      );
      assert.isFalse(yield* gate.allowAuxiliary(gemini));
      assert.isTrue(yield* gate.allowAuxiliary(gemini, runId));
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: {
          checkedAt: epoch,
          windows: initial.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 100 })),
        },
      });
      const exhausted = (yield* state).requests[0]!;
      assert.isFalse(exhausted.canContinue);
      assert.isFalse(yield* gate.allowAuxiliary(gemini, runId));
      assert.isFalse(
        yield* gate.resolve({ ...input, requestId: exhausted.id, action: "continue" }, () =>
          Effect.die("stop"),
        ),
      );
      yield* Ref.update(provider, (p) => ({
        ...p,
        usageLimits: { ...p.usageLimits!, probeFailedAt: epoch },
      }));
      const stale = yield* state;
      assert.isTrue(stale.windows.every((window) => window.remaining === undefined));
      assert.isFalse(stale.requests[0]!.canContinue);
      yield* Ref.set(siblings, [
        {
          ...initial,
          instanceId: ProviderInstanceId.make("sibling"),
          usageLimits: { checkedAt: epoch, windows: [initial.usageLimits!.windows[2]!] },
        },
      ]);
      const shared = yield* state;
      assert.strictEqual(shared.windows.find((w) => w.id === "gemini-5h")?.remaining, undefined);
      assert.isFalse(shared.requests[0]!.canContinue);
      assert.isTrue(yield* gate.allowAuxiliary(claude));
      yield* TestClock.adjust("1 second");
      yield* Ref.set(siblings, [
        {
          ...initial,
          instanceId: ProviderInstanceId.make("sibling"),
          usageLimits: {
            checkedAt: "1970-01-01T00:00:01.000Z",
            windows: [{ ...initial.usageLimits!.windows[0]!, usedPercent: 10 }],
          },
        },
      ]);
      const recovered = yield* state;
      assert.strictEqual(recovered.windows.find((w) => w.id === "gemini-5h")?.remaining, 90);
      assert.deepStrictEqual(recovered.requests[0]?.reasons, ["gemini-weekly"]);
      assert.isFalse(recovered.requests[0]!.canContinue);
      yield* TestClock.adjust("7 days");
      assert.isTrue((yield* state).requests[0]!.canContinue);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("coalesces failed refreshes, fails closed in strict mode and allows warnings", () =>
  Effect.gen(function* () {
    const { provider, gate, state, seed, input, refreshes } = yield* setup;
    yield* seed("running");
    for (const threshold of [0, 100, 1.5]) {
      assert.isFalse(
        yield* gate.setPolicy({
          ...input,
          policy: {
            ...input.policy,
            windows: input.policy.windows.map((w) => ({ ...w, threshold })),
          },
        }),
      );
    }
    assert.isTrue(yield* gate.setPolicy({ ...input, policy: { ...input.policy, mode: "strict" } }));
    yield* Ref.set(provider, {
      ...initial,
      usageLimits: { ...initial.usageLimits!, probeFailedAt: epoch },
    });
    const results = yield* Effect.all(
      Array.from({ length: 10 }, () => gate.allowAuxiliary(claude)),
      { concurrency: "unbounded" },
    );
    assert.isTrue(results.every((v) => !v));
    assert.strictEqual(yield* Ref.get(refreshes), 1);
    const unknown = yield* state;
    assert.isTrue(unknown.windows.every((w) => w.remaining === undefined));
    assert.isFalse(unknown.requests[0]!.canContinue);
    assert.isTrue(
      yield* gate.setPolicy({ ...input, revision: 2, policy: { ...input.policy, mode: "warn" } }),
    );
    assert.isTrue(yield* gate.allowAuxiliary(claude));
    assert.strictEqual((yield* state).requests[0]?.phase, "notice");
    assert.isTrue(
      yield* gate.setPolicy({ ...input, revision: 3, policy: { ...input.policy, enabled: false } }),
    );
    yield* TestClock.adjust("1 hour");
    assert.isTrue(yield* gate.allowAuxiliary(gemini));
    assert.strictEqual(yield* Ref.get(refreshes), 1);
  }).pipe(Effect.provide(dependencies)),
);

it("shares sparse native observations only within one login and workspace", () => {
  const sibling = {
    ...initial,
    instanceId: ProviderInstanceId.make("sibling"),
    usageLimits: {
      checkedAt: "1970-01-01T00:01:00.000Z",
      windows: [{ ...initial.usageLimits!.windows[0]!, usedPercent: 94 }],
    },
  };
  const tenant = { ...initial, auth: { ...initial.auth, workspaceId: "other" } };
  const list = sharedObservations([initial, sibling, tenant]);
  assert.strictEqual(quotaIdentity(initial), quotaIdentity(sibling));
  assert.notStrictEqual(quotaIdentity(initial), quotaIdentity(tenant));
  assert.deepStrictEqual(
    list[0]!.usageLimits?.windows.map((w) => w.usedPercent),
    [94, 90, 12],
  );
  assert.deepStrictEqual(list[1]!.usageLimits?.windows, list[0]!.usageLimits?.windows);
  assert.strictEqual(list[2], tenant);
  const unsupported = {
    ...sibling,
    usageLimits: { checkedAt: epoch, windows: [], unavailable: { reason: "unsupported" as const } },
  };
  assert.strictEqual(sharedObservations([initial, unsupported])[1], unsupported);
});

it.effect("holds a send when its account changes during native session preparation", () =>
  Effect.gen(function* () {
    const { provider, gate, state, seed, outbox } = yield* setup;
    yield* seed("starting");
    yield* outbox.enqueue([
      {
        id: "start",
        threadId,
        commandId: CommandId.make("send"),
        request: { type: "provider-turn.start", runId },
      },
    ]);
    const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test" }));
    const full = {
      ...initial,
      usageLimits: {
        checkedAt: epoch,
        windows: initial.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 0 })),
      },
    };
    yield* Ref.set(provider, full);
    assert.isFalse(yield* gate.parkIfNeeded(claim, runId, false));
    yield* Ref.set(provider, {
      ...full,
      auth: { ...initial.auth, email: "different@example.test" },
    });
    assert.isTrue(yield* gate.parkIfNeeded(claim, runId, true));
    const request = (yield* state).requests[0]!;
    assert.strictEqual(request.phase, "waiting");
    assert.isFalse(request.canContinue);
    assert.deepStrictEqual(request.reasons, []);
    assert.isFalse(yield* gate.allowAuxiliary(gemini, runId));
    assert.isTrue(yield* gate.allowAuxiliary(gemini));
    yield* Ref.set(provider, full);
    yield* gate.reconcile;
    const next = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test" }));
    assert.isFalse(yield* gate.parkIfNeeded(next, runId, true));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id=${runId}`;
    yield* gate.reconcile;
    yield* Ref.set(provider, {
      ...initial,
      auth: { ...initial.auth, email: "another@example.test" },
      usageLimits: undefined,
    });
    const switched = yield* state;
    assert.strictEqual(switched.requests[0]?.phase, "running");
    assert.isFalse(switched.requests[0]?.canContinue);
    assert.isTrue(
      yield* gate.resolve(
        {
          instanceId,
          accountKey: switched.accountKey,
          revision: switched.revision,
          requestId: switched.requests[0]!.id,
          action: "stop",
        },
        (request) => Effect.succeed(request.runId === runId),
      ),
    );
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "keeps missing pools unknown after a partial sibling refresh and isolates custom pools",
  () =>
    Effect.gen(function* () {
      const { provider, siblings, gate, state, input } = yield* setup;
      assert.isTrue(
        yield* gate.setPolicy({ ...input, policy: { ...input.policy, mode: "strict" } }),
      );
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: { checkedAt: epoch, windows: initial.usageLimits!.windows.slice(0, 2) },
      });
      assert.isFalse(yield* gate.allowAuxiliary(claude));
      assert.isFalse(yield* gate.allowAuxiliary({ ...gemini, model: "unmapped" }));
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: {
          checkedAt: epoch,
          incomplete: true,
          windows: [initial.usageLimits!.windows[0]!],
        },
      });
      assert.isFalse(yield* gate.allowAuxiliary(claude));
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: { ...initial.usageLimits!, probeFailedAt: epoch },
      });
      yield* Ref.set(siblings, [
        {
          ...initial,
          instanceId: ProviderInstanceId.make("sibling"),
          usageLimits: {
            checkedAt: epoch,
            windows: [
              initial.usageLimits!.windows[0]!,
              { id: "custom-5h", kind: "session", usedPercent: 5, label: "Custom" },
            ],
          },
        },
      ]);
      const result = yield* state;
      assert.strictEqual(result.windows.find((w) => w.id === "3p-weekly")?.remaining, undefined);
      const displayed = yield* gate.getProviders;
      assert.deepStrictEqual(
        displayed[0]!.usageLimits?.windows,
        displayed[1]!.usageLimits?.windows,
      );
      assert.strictEqual(
        displayed[0]!.usageLimits?.windows.find((w) => w.id === "custom-5h")?.usedPercent,
        5,
      );
      assert.isFalse(yield* gate.allowAuxiliary(claude));
      assert.isTrue(yield* gate.allowAuxiliary({ ...gemini, model: "custom-2" }));
      assert.isFalse(yield* gate.allowAuxiliary(gemini));
      yield* Ref.set(siblings, []);
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: {
          checkedAt: epoch,
          windows: [
            ...initial.usageLimits!.windows,
            { id: "gemini-pro-5h", kind: "session", label: "Pro", usedPercent: 5 },
          ],
        },
      });
      assert.isTrue(yield* gate.allowAuxiliary({ ...gemini, model: "gemini-pro-2" }));
      assert.isFalse(yield* gate.allowAuxiliary(gemini));
    }).pipe(Effect.provide(dependencies)),
);

it.effect("checks a new account independently when its first report has no Claude/GPT pool", () =>
  Effect.gen(function* () {
    const { provider, gate, state } = yield* setup;
    const other = {
      ...initial,
      auth: { ...initial.auth, email: "other@example.test" },
      usageLimits: { checkedAt: epoch, windows: initial.usageLimits!.windows.slice(0, 2) },
    };
    yield* Ref.set(provider, other);
    assert.isTrue(yield* gate.allowAuxiliary(gemini));
    const account = yield* state;
    assert.isTrue(
      yield* gate.setPolicy({
        instanceId,
        accountKey: account.accountKey,
        revision: account.revision,
        policy: { ...account.policy, enabled: true, mode: "strict" },
      }),
    );
    assert.isFalse(yield* gate.allowAuxiliary(claude));
    assert.isFalse(yield* gate.allowAuxiliary({ ...claude, model: "gpt-5" }));
    yield* Ref.set(provider, { ...other, usageLimits: initial.usageLimits });
    assert.isTrue(yield* gate.allowAuxiliary(claude));
    assert.isFalse(yield* gate.allowAuxiliary(gemini));
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "asks once for an unmapped model without borrowing another pool's balance or consent",
  () =>
    Effect.gen(function* () {
      const { gate, state, seed, provider, input, refreshes } = yield* setup;
      yield* seed("running");
      const sql = yield* SqlClient.SqlClient;
      const selection = { instanceId, model: "new-family" };
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_object('modelSelection',json_object('model',${selection.model})) WHERE run_id=${runId}`;
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: {
          checkedAt: epoch,
          windows: initial.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 1 })),
        },
      });
      assert.isFalse(yield* gate.allowAuxiliary(selection));
      assert.strictEqual(yield* Ref.get(refreshes), 1);
      const request = (yield* state).requests[0]!;
      assert.deepStrictEqual(request.reasons, []);
      assert.isTrue(request.unknownPool);
      assert.isFalse(request.canExempt);
      assert.isTrue(
        yield* gate.resolve({ ...input, requestId: request.id, action: "continue" }, () =>
          Effect.die("stop"),
        ),
      );
      assert.isTrue(yield* gate.allowAuxiliary(selection, runId));
      assert.isFalse(yield* gate.allowAuxiliary(selection));
      assert.isTrue(yield* gate.allowAuxiliary(claude));
      yield* Ref.set(provider, {
        ...initial,
        usageLimits: {
          checkedAt: epoch,
          windows: [
            ...initial.usageLimits!.windows,
            {
              id: "new-family-5h",
              label: "New · 5h",
              kind: "session",
              usedPercent: 95,
              resetsAt: five,
            },
          ],
        },
      });
      assert.isFalse(yield* gate.allowAuxiliary(selection, runId));
      assert.deepStrictEqual((yield* state).requests[0]?.reasons, ["new-family-5h"]);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("does not lose strict protection when a workspace is temporarily missing", () =>
  Effect.gen(function* () {
    const { provider, gate, state } = yield* setup;
    const workspace = {
      ...initial,
      auth: { ...initial.auth, email: "team@example.test", workspaceId: "team" },
    };
    yield* Ref.set(provider, workspace);
    const original = yield* state;
    assert.isTrue(
      yield* gate.setPolicy({
        instanceId,
        accountKey: original.accountKey,
        revision: 0,
        policy: { ...original.policy, enabled: true, mode: "strict" },
      }),
    );
    yield* Ref.set(provider, {
      ...workspace,
      auth: { ...initial.auth, email: "team@example.test" },
    });
    assert.strictEqual((yield* state).accountKey, original.accountKey);
    assert.isFalse(yield* gate.allowAuxiliary(claude));
    yield* Ref.set(provider, {
      ...workspace,
      auth: { ...workspace.auth, workspaceId: "different" },
    });
    assert.isTrue(yield* gate.allowAuxiliary(gemini));
  }).pipe(Effect.provide(dependencies)),
);

it.effect("refreshes active Antigravity tasks near the threshold at most once per minute", () =>
  Effect.gen(function* () {
    const { gate, refreshes, seed } = yield* setup;
    yield* TestClock.adjust("2 minutes");
    yield* gate.monitor;
    assert.strictEqual(yield* Ref.get(refreshes), 0);
    yield* seed("running");
    yield* gate.monitor;
    yield* TestClock.adjust("30 seconds");
    yield* gate.monitor;
    assert.strictEqual(yield* Ref.get(refreshes), 1);
    yield* TestClock.adjust("30 seconds");
    yield* gate.monitor;
    assert.strictEqual(yield* Ref.get(refreshes), 2);
  }).pipe(Effect.provide(dependencies)),
);
