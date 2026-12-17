import {
  type ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import { QuotaProtection } from "./QuotaProtection.ts";
import {
  collectWarmupTargets,
  warmupAttemptKey,
  type WarmupTarget,
} from "./quotaWindowWarmupPolicy.ts";

const WARMUP_COOLDOWN_MS = 30 * 60_000;
const WARMUP_TIMEOUT_MS = 45_000;
const WARMUP_PROMPT_MESSAGE = "你好";
const MAX_CONCURRENT_WARMUP_INSTANCES = 2;

export interface QuotaWindowWarmupOptions {
  readonly cooldownMs?: number;
  readonly timeoutMs?: number;
}

export class QuotaWindowWarmup extends Context.Service<
  QuotaWindowWarmup,
  {
    readonly inspectProviders: (
      providers: ReadonlyArray<ServerProvider>,
      options?: { readonly force?: boolean },
    ) => Effect.Effect<void>;
  }
>()("t3/provider/QuotaWindowWarmup") {}

export const make = Effect.fn("QuotaWindowWarmup.make")(function* (
  options?: QuotaWindowWarmupOptions,
) {
  const cooldownMs = options?.cooldownMs ?? WARMUP_COOLDOWN_MS;
  const timeoutMs = options?.timeoutMs ?? WARMUP_TIMEOUT_MS;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry;
  const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const quotaProtection = Option.getOrUndefined(yield* Effect.serviceOption(QuotaProtection));

  const globalSemaphore = yield* Semaphore.make(MAX_CONCURRENT_WARMUP_INSTANCES);
  const instanceSemaphores = new Map<ProviderInstanceId, Semaphore.Semaphore>();
  const lastCheckedAtByInstance = new Map<ProviderInstanceId, string>();
  const lastAttemptByKey = new Map<string, number>();
  const inFlightKeys = new Set<string>();
  const warmupCwd = path.join(serverConfig.providerStatusCacheDir, "quota-warmup");

  const semaphoreForInstance = (instanceId: ProviderInstanceId): Semaphore.Semaphore => {
    let semaphore = instanceSemaphores.get(instanceId);
    if (!semaphore) {
      semaphore = Semaphore.makeUnsafe(1);
      instanceSemaphores.set(instanceId, semaphore);
    }
    return semaphore;
  };

  const isEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.autoWarmupFiveHourQuota === true),
    Effect.orElseSucceed(() => false),
  );

  const runTarget = Effect.fn("QuotaWindowWarmup.runTarget")(function* (target: WarmupTarget) {
    if (!(yield* isEnabled)) return false;
    if (
      quotaProtection &&
      !(yield* quotaProtection.allowAuxiliary({
        instanceId: target.instanceId,
        model: target.model,
      }))
    ) {
      return false;
    }

    yield* fs.makeDirectory(warmupCwd, { recursive: true }).pipe(Effect.ignore);

    const outcome = yield* installationGate
      .execute(
        target.instanceId,
        instanceRegistry.getInstance(target.instanceId).pipe(
          Effect.flatMap((instance) =>
            instance
              ? instance.textGeneration.generateThreadTitle({
                  cwd: warmupCwd,
                  message: WARMUP_PROMPT_MESSAGE,
                  modelSelection: {
                    instanceId: target.instanceId,
                    model: target.model,
                  },
                })
              : Effect.fail(
                  new TextGenerationError({
                    operation: "generateThreadTitle",
                    detail: `No provider instance registered for id '${target.instanceId}'.`,
                  }),
                ),
          ),
        ),
      )
      .pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.match({
          onFailure: (cause) => ({ ok: false as const, reason: String(cause) }),
          onSuccess: (result) =>
            Option.isSome(result)
              ? { ok: true as const }
              : { ok: false as const, reason: "timeout" },
        }),
      );

    if (outcome.ok) {
      yield* Effect.logInfo("Warmed up 5-hour quota window.", {
        instanceId: target.instanceId,
        driver: target.driver,
        windowId: target.windowId,
        model: target.model,
      });
      return true;
    }

    yield* Effect.logDebug("5-hour quota window warmup skipped or failed.", {
      instanceId: target.instanceId,
      driver: target.driver,
      windowId: target.windowId,
      model: target.model,
      reason: outcome.reason,
    });
    return false;
  });

  const runInstanceTargets = Effect.fn("QuotaWindowWarmup.runInstanceTargets")(function* (
    instanceId: ProviderInstanceId,
    targets: ReadonlyArray<WarmupTarget>,
  ) {
    const claimedKeys = targets.map((target) =>
      warmupAttemptKey(target.accountKey, target.windowId),
    );
    yield* globalSemaphore
      .withPermits(1)(
        semaphoreForInstance(instanceId).withPermits(1)(
          Effect.gen(function* () {
            let warmedAny = false;
            for (const target of targets) {
              if (yield* runTarget(target)) {
                warmedAny = true;
              }
            }
            if (warmedAny && (yield* isEnabled)) {
              yield* providerRegistry.refreshUsageLimits(instanceId, { fresh: true });
            }
          }),
        ),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const key of claimedKeys) {
              inFlightKeys.delete(key);
            }
          }),
        ),
      );
  });

  const inspectProviders = Effect.fn("QuotaWindowWarmup.inspectProviders")(function* (
    providers: ReadonlyArray<ServerProvider>,
    inspectOptions?: { readonly force?: boolean },
  ) {
    if (!(yield* isEnabled)) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const force = inspectOptions?.force === true;

    for (const provider of providers) {
      const checkedAt = provider.usageLimits?.checkedAt;
      if (!checkedAt) continue;
      if (!force && lastCheckedAtByInstance.get(provider.instanceId) === checkedAt) {
        continue;
      }
      lastCheckedAtByInstance.set(provider.instanceId, checkedAt);

      const candidates = collectWarmupTargets(provider, nowMs);
      const runnable: WarmupTarget[] = [];
      for (const target of candidates) {
        const key = warmupAttemptKey(target.accountKey, target.windowId);
        if (inFlightKeys.has(key)) continue;
        const lastAttempt = lastAttemptByKey.get(key);
        if (lastAttempt !== undefined && nowMs - lastAttempt < cooldownMs) continue;
        inFlightKeys.add(key);
        lastAttemptByKey.set(key, nowMs);
        runnable.push(target);
      }

      if (runnable.length > 0) {
        yield* forkParked(runInstanceTargets(provider.instanceId, runnable)).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
      }
    }
  });

  let previousEnabled = yield* isEnabled;

  yield* forkParked(
    Stream.runForEach(providerRegistry.streamChanges, (providers) =>
      inspectProviders(providers).pipe(Effect.ignore),
    ),
  );

  yield* forkParked(
    Stream.runForEach(serverSettings.streamChanges, (settings) =>
      Effect.gen(function* () {
        const nextEnabled = settings.autoWarmupFiveHourQuota === true;
        const turnedOn = !previousEnabled && nextEnabled;
        previousEnabled = nextEnabled;
        if (!turnedOn) return;
        const providers = yield* providerRegistry.getProviders;
        yield* inspectProviders(providers, { force: true });
      }).pipe(Effect.ignore),
    ),
  );

  return QuotaWindowWarmup.of({ inspectProviders });
});

export const layer = Layer.effect(QuotaWindowWarmup, make());
