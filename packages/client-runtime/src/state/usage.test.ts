import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
  type QuotaProtectionState,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentPresentationWithProviders } from "./presentation.ts";
import {
  createQuotaPanel,
  displayQuotaProtection,
  quotaModelTone,
  quotaPolicyToSave,
  quotaRuleChange,
  quotaTone,
} from "./quotaProtection.ts";
import { refreshUsage, refreshUsageLimits } from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });
});

describe("limits refresh cooldown", () => {
  it("runs a manual refresh after an automatic one and shares it with later refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();
  });
});

describe("quota protection", () => {
  const protection: QuotaProtectionState = {
    accountKey: "shared",
    revision: 1,
    policy: {
      enabled: true,
      mode: "ask",
      windows: [
        { id: "gemini-5h", enabled: true, threshold: 20 },
        { id: "gemini-weekly", enabled: true, threshold: 20 },
        { id: "3p-5h", enabled: true, threshold: 20 },
      ],
    },
    windows: [
      { id: "gemini-5h", label: "Gemini · 5-hour", kind: "session", remaining: 20, exempt: false },
      { id: "gemini-weekly", label: "Gemini · Weekly", kind: "weekly", exempt: false },
      { id: "3p-5h", label: "Claude/GPT · 5-hour", kind: "session", remaining: 5, exempt: true },
    ],
    requests: [
      {
        id: "first",
        threadId: ThreadId.make("chat"),
        runId: RunId.make("first"),
        model: "gemini-pro",
        phase: "waiting",
        reasons: ["gemini-5h", "gemini-weekly"],
        canContinue: true,
        canExempt: false,
      },
    ],
  };
  function provider(name: string, state = protection) {
    return {
      instanceId: ProviderInstanceId.make(name),
      enabled: true,
      driver: ProviderDriverKind.make("antigravity"),
      status: "ready",
      installed: true,
      version: null,
      checkedAt: "2026-10-25T00:00:00Z",
      models: [],
      skills: [],
      slashCommands: [],
      auth: { status: "authenticated" },
      quotaProtection: state,
    } satisfies ServerProvider;
  }
  function host(...providers: ServerProvider[]) {
    return {
      connection: { phase: "connected" },
      entry: { target: { label: "Host" } },
      serverConfig: { providers },
    } as unknown as EnvironmentPresentationWithProviders;
  }

  it("keeps unknown and exempt model pools independent when another pool hits its threshold", () => {
    expect(quotaTone(protection, "gemini-weekly")).toBe("unknown");
    expect(quotaModelTone(provider("a"), "gemini-pro")).toBe("triggered");
    expect(quotaModelTone(provider("a"), "claude-opus")).toBe("active");
    expect(quotaModelTone(provider("a"), "unmapped")).toBe("unknown");
    expect(
      quotaModelTone(
        provider("a", { ...protection, policy: { ...protection.policy, windows: [] } }),
        "unmapped",
      ),
    ).toBe("off");
  });

  it("falls back to confirmed cached usage windows for display unless the latest probe failed", () => {
    const staleProvider: ServerProvider = {
      ...provider("a"),
      usageLimits: {
        checkedAt: "2026-10-25T00:00:00Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 25,
          },
        ],
      },
    };
    const displayed = displayQuotaProtection(staleProvider);
    expect(displayed && quotaTone(displayed, "gemini-weekly")).toBe("active");
    expect(displayed?.windows.find((w) => w.id === "gemini-weekly")?.remaining).toBe(75);

    const failedProvider: ServerProvider = {
      ...staleProvider,
      usageLimits: {
        ...staleProvider.usageLimits!,
        probeFailedAt: "2026-10-25T00:05:00Z",
      },
    };
    const failedDisplayed = displayQuotaProtection(failedProvider);
    expect(failedDisplayed && quotaTone(failedDisplayed, "gemini-weekly")).toBe("unknown");
  });

  it("does not send an empty threshold or overwrite a newly discovered pool with a stale draft", () => {
    const saved = protection.policy;
    const cleared = quotaRuleChange(saved, "gemini-weekly", { threshold: 0 });
    expect(quotaPolicyToSave(cleared, saved)).toBeNull();
    const off = quotaRuleChange(cleared, "gemini-weekly", { enabled: false });
    expect(quotaPolicyToSave(off, saved)).toEqual(
      quotaRuleChange(saved, "gemini-weekly", { enabled: false }),
    );
    expect(quotaPolicyToSave(off, { ...saved, windows: saved.windows.slice(1) })).toBeNull();
  });

  it("groups concurrent tasks by environment and account without losing their issuing instance", () => {
    const registry = AtomRegistry.make();
    registries.push(registry);
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const second = provider("b", {
      ...protection,
      requests: protection.requests.map((request) => ({
        ...request,
        id: "second",
        runId: RunId.make("second"),
      })),
    });
    const presentations = Atom.make(
      new Map([
        [local, host(provider("a"), second)],
        [remote, host(provider("a"))],
      ]),
    );
    const { panel, notices } = createQuotaPanel(presentations);
    registry.mount(panel);
    expect(
      registry
        .get(panel)
        .map((account) => [
          account.environmentId,
          account.requests.map((request) => request.instanceId),
        ]),
    ).toEqual([
      ["local", ["a", "b"]],
      ["remote", ["a"]],
    ]);
    registry.set(panel, null);
    registry.set(presentations, new Map([[local, host(provider("a"))]]));
    expect(registry.get(panel)).toEqual([]);
    const switched = provider("a", { ...protection, accountKey: "other" });
    registry.set(presentations, new Map([[local, host(switched)]]));
    expect(registry.get(panel)[0]?.state.accountKey).toBe("other");
    registry.set(presentations, new Map());
    expect(registry.get(panel)).toEqual([]);
    registry.set(presentations, new Map([[local, host(switched)]]));
    expect(registry.get(panel)[0]?.requests).toHaveLength(1);
    const notice = provider("a", {
      ...protection,
      requests: protection.requests.map((request) => ({ ...request, phase: "notice" })),
    });
    registry.set(presentations, new Map([[local, host(notice)]]));
    expect(registry.get(panel)).toEqual([]);
    const [warn] = registry.get(notices);
    expect(warn?.requests).toHaveLength(1);
    registry.set(panel, warn!.key);
    expect(registry.get(panel)).toEqual([warn]);
    expect(registry.get(notices)).toEqual([]);
    registry.set(presentations, new Map([[local, host(provider("a"))]]));
    registry.set(panel, null);
    registry.set(
      presentations,
      new Map([
        [
          local,
          host(
            provider("a"),
            provider("b", {
              ...protection,
              requests: protection.requests.map((request) => ({
                ...request,
                id: "new",
                phase: "notice",
              })),
            }),
          ),
        ],
      ]),
    );
    expect(registry.get(panel)).toEqual([]);
    expect(registry.get(notices)[0]?.requests.map((request) => request.id)).toEqual(["new"]);
    registry.set(panel, warn!.key);
    expect(registry.get(panel)[0]?.requests).toHaveLength(2);
  });
});
