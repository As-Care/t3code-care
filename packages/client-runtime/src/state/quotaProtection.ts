import type {
  EnvironmentId,
  ProviderInstanceId,
  QuotaProtectionRequest,
  QuotaProtectionPolicy,
  ResolveQuotaProtectionInput,
  ThreadId,
  QuotaProtectionState,
  QuotaProtectionWindow,
  ServerProvider,
} from "@t3tools/contracts";

import { quotaWindowMatchesModel } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { EnvironmentPresentationWithProviders } from "./presentation.ts";

export interface QuotaAccount {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly provider: ServerProvider;
  readonly state: QuotaProtectionState;
  readonly instances: readonly ServerProvider[];
  readonly requests: readonly (QuotaProtectionRequest & {
    readonly instanceId: ProviderInstanceId;
  })[];
}

/** Servers own their grants independently. Each request must go back to the instance that issued it. */
export function quotaAccounts(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
): readonly QuotaAccount[] {
  const accounts = new Map<string, QuotaAccount>();
  for (const [environmentId, host] of presentations) {
    for (const provider of host.serverConfig?.providers ?? []) {
      const state = provider.quotaProtection;
      if (!state || (!provider.enabled && !state.requests.length)) continue;
      const key = JSON.stringify([environmentId, state.accountKey]);
      const prior = accounts.get(key);
      const requests = [...(prior?.requests ?? [])];
      for (const request of state.requests) {
        if (!requests.some((existing) => existing.id === request.id)) {
          requests.push({ ...request, instanceId: provider.instanceId });
        }
      }
      const preferPrior =
        prior &&
        (prior.state.revision > state.revision ||
          (prior.state.revision === state.revision &&
            (prior.provider.usageLimits?.checkedAt ?? "") >=
              (provider.usageLimits?.checkedAt ?? "")));
      accounts.set(key, {
        key,
        environmentId,
        label: host.entry.target.label,
        connected: host.connection.phase === "connected",
        provider: preferPrior ? prior.provider : provider,
        state: preferPrior ? prior.state : state,
        instances: [...(prior?.instances ?? []), provider],
        requests,
      });
    }
  }
  return [...accounts.values()];
}

export type QuotaTone = "off" | "active" | "near" | "triggered" | "unknown";

/**
 * Display-only fallback that keeps the last confirmed usage window percentage visible
 * after the server's 5-minute protection freshness window expires. Enforcement stays strict.
 */
export function displayQuotaProtection(
  provider: Pick<ServerProvider, "usageLimits" | "quotaProtection"> | undefined,
): QuotaProtectionState | undefined {
  const state = provider?.quotaProtection;
  const limits = provider?.usageLimits;
  if (!state || !limits || limits.unavailable) return state;
  const probeFailedAtMs = limits.probeFailedAt ? Date.parse(limits.probeFailedAt) : Number.NaN;
  const checkedAtMs = Date.parse(limits.checkedAt);
  let changed = false;
  const windows = state.windows.map((window) => {
    if (window.remaining !== undefined) return window;
    const cached = limits.windows.find((candidate) => candidate.id === window.id);
    if (
      !cached ||
      cached.unconfirmed ||
      !Number.isFinite(cached.usedPercent) ||
      cached.usedPercent < 0 ||
      cached.usedPercent > 100
    ) {
      return window;
    }
    const observedAtMs = cached.observedAt ? Date.parse(cached.observedAt) : checkedAtMs;
    if (
      Number.isFinite(probeFailedAtMs) &&
      Number.isFinite(observedAtMs) &&
      probeFailedAtMs >= observedAtMs
    ) {
      return window;
    }
    changed = true;
    return {
      ...window,
      remaining: Number((100 - cached.usedPercent).toFixed(8)),
    };
  });
  return changed ? { ...state, windows } : state;
}

export function quotaTone(state: QuotaProtectionState, windowId?: string): QuotaTone {
  if (!state.policy.enabled) return "off";
  let near = false;
  let unknown = false;
  let active = false;
  for (const rule of state.policy.windows) {
    if (!rule.enabled || (windowId !== undefined && rule.id !== windowId)) continue;
    const window = state.windows.find((candidate) => candidate.id === rule.id);
    active = true;
    if (window?.exempt && window.remaining !== 0) continue;
    if (window?.remaining === undefined) unknown = true;
    else if (window.remaining <= rule.threshold) return "triggered";
    else if (window.remaining <= rule.threshold + 5) near = true;
  }
  if (!active) return "off";
  if (unknown) return "unknown";
  return near ? "near" : "active";
}

export const QUOTA_COPY = {
  title: msg("Quota Protection"),
  low: msg("Low quota"),
  session: msg("5h quota"),
  weekly: msg("Weekly quota"),
  monthly: msg("Monthly quota"),
  monthlyCredits: msg("Monthly credit limit"),
  unknown: msg("Quota unknown"),
  threshold: msg("Protection threshold"),
  trigger: msg(
    "Protection applies when the remaining quota reaches or falls below any enabled threshold.",
  ),
  unprotected: msg("No quota windows are protected."),
  modes: {
    warn: msg("Warn only"),
    ask: msg("Ask before continuing"),
    strict: msg("Strict protection"),
  },
  stop: msg("Stop task"),
  continue: msg("Continue"),
  exempt: msg("Don’t ask again this cycle"),
  exempted: msg("Allowed until reset"),
  waiting: msg("Waiting for quota confirmation"),
  blocked: msg("New requests are blocked."),
  changed: msg("The account has changed. Switch back to the original account or stop the task."),
  running: msg("This task is still running and may use more quota."),
  caution: msg("Continuing may use your reserved quota."),
  failed: msg("Could not apply this change. Refresh and try again."),
  readOnly: msg("This connection cannot manage provider accounts."),
  refresh: msg("Refresh"),
  save: msg("Save"),
  dismiss: msg("Dismiss"),
  done: msg("Done"),
} as const;

export function quotaWindowLabel(window: QuotaProtectionWindow, resolve: M) {
  const { kind } = window;
  if (kind === "other") return window.label;
  if (window.label === "Monthly credit limit") return resolve(QUOTA_COPY.monthlyCredits);
  return window.label
    .split(" · ")
    .map((part) =>
      /^(session|5-hour|5h|weekly|monthly)$/i.test(part) ? resolve(QUOTA_COPY[kind]) : part,
    )
    .join(" · ");
}

export function quotaWindowSummary(window: QuotaProtectionWindow, now: number, resolve: M) {
  const remaining =
    window.remaining === undefined
      ? resolve(QUOTA_COPY.unknown)
      : resolve(msg`${{ remaining: Number(window.remaining.toFixed(2)) }}% left`);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) - now : 0;
  return [
    remaining,
    window.exempt && window.remaining !== 0 ? resolve(QUOTA_COPY.exempted) : null,
    reset > 0 ? resolve(msg`resets in ${{ duration: formatDuration(reset, resolve) }}`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function quotaModelTone(provider: ServerProvider, model: string): QuotaTone {
  const state = provider.quotaProtection;
  if (!state?.policy.enabled || !state.policy.windows.some((rule) => rule.enabled)) return "off";
  const protectedWindows = state.windows.filter(
    (window) => quotaThreshold(state, window.id) !== undefined,
  );
  const matched = protectedWindows.filter((window) =>
    quotaWindowMatchesModel(provider, window, model),
  );
  if (!matched.length) {
    return protectedWindows.some(
      (window) => quotaWindowMatchesModel(provider, window, model) === undefined,
    )
      ? "unknown"
      : "off";
  }
  return quotaTone({
    ...state,
    policy: {
      ...state.policy,
      windows: state.policy.windows.filter((rule) =>
        matched.some((window) => window.id === rule.id),
      ),
    },
  });
}

export function quotaAccountName(account: QuotaAccount) {
  const { provider } = account;
  const label = resolveProviderInstanceDisplayName(provider);
  return [label.includes("@") ? "••••••@••••••" : label, provider.auth.label, account.label]
    .filter(Boolean)
    .join(" · ");
}

export function quotaRequestLabel(
  request: QuotaProtectionRequest,
  resolve: M,
  state?: QuotaProtectionState,
) {
  if (request.phase === "notice") {
    const unknown =
      request.unknownPool ||
      (state && request.reasons.some((id) => quotaTone(state, id) === "unknown"));
    return resolve(unknown ? QUOTA_COPY.unknown : QUOTA_COPY.low);
  }
  if (request.phase === "running") return resolve(QUOTA_COPY.running);
  return resolve(request.canContinue ? QUOTA_COPY.waiting : QUOTA_COPY.blocked);
}

export function quotaThreshold(state: QuotaProtectionState, windowId: string) {
  const rule = state.policy.windows.find((window) => window.id === windowId);
  return state.policy.enabled && rule?.enabled ? rule.threshold : undefined;
}

export function quotaRequestReasons(
  account: QuotaAccount,
  request: QuotaAccount["requests"][number],
  resolve: M,
  now?: number,
) {
  const state =
    account.instances.find((provider) => provider.instanceId === request.instanceId)
      ?.quotaProtection ?? account.state;
  const labels = request.reasons.map((id) => {
    const window = state.windows.find((item) => item.id === id);
    const threshold = quotaThreshold(state, id);
    if (!window) return resolve(QUOTA_COPY.unknown);
    return [
      quotaWindowLabel(window, resolve),
      now === undefined
        ? window.remaining === undefined
          ? resolve(QUOTA_COPY.unknown)
          : `${Number(window.remaining.toFixed(2))}%`
        : quotaWindowSummary(window, now, resolve),
      threshold === undefined ? null : `${resolve(QUOTA_COPY.threshold)} ${threshold}%`,
    ]
      .filter(Boolean)
      .join(" · ");
  });
  return labels.length
    ? labels.join("\n")
    : resolve(request.unknownPool ? QUOTA_COPY.unknown : QUOTA_COPY.changed);
}

export function createQuotaPanel(
  presentations: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>,
) {
  const accounts = Atom.map(presentations, quotaAccounts);
  const selected = Atom.make<string | null>(null).pipe(Atom.keepAlive);
  const seen = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
  const requestKey = (account: QuotaAccount, request: QuotaProtectionRequest) =>
    JSON.stringify([
      account.key,
      account.state.revision,
      request.id,
      request.phase,
      request.reasons,
    ]);
  const empty: readonly QuotaAccount[] = [];
  const pending = Atom.make((get) => {
    const dismissed = get(seen);
    return get(accounts).flatMap((account) => {
      if (!account.connected || !account.requests.length) return [];
      const requests = account.requests.filter(
        (request) => !dismissed.has(requestKey(account, request)),
      );
      return requests.length ? [{ ...account, requests }] : [];
    });
  });
  const panel = Atom.writable(
    (get) => {
      const target = get(selected);
      const chosen = target && get(accounts).find((account) => account.key === target);
      const awaiting = get(pending);
      if (chosen) return [chosen, ...awaiting.filter((account) => account.key !== chosen.key)];
      return awaiting.some((account) =>
        account.requests.some((request) => request.phase !== "notice"),
      )
        ? awaiting
        : empty;
    },
    (ctx, key: string | null) => {
      ctx.set(selected, key);
      if (key === null) {
        ctx.set(
          seen,
          new Set(
            ctx
              .get(accounts)
              .filter((account) => account.connected)
              .flatMap((account) =>
                account.requests.map((request) => requestKey(account, request)),
              ),
          ),
        );
      }
    },
  );
  const notices = Atom.make((get) => {
    if (get(panel).length) return empty;
    const list = get(pending);
    return list.length ? list : empty;
  });
  return { accounts, panel, notices };
}

export function quotaNotice(accounts: readonly QuotaAccount[], resolve: M) {
  const first = accounts[0];
  if (!first) return null;
  const label = accounts.map((account) => quotaAccountName(account)).join(", ");
  const request = first.requests[0];
  const message = request
    ? quotaRequestLabel(request, resolve, first.state)
    : resolve(QUOTA_COPY.low);
  return { key: first.key, message, label };
}

export function composerQuota(
  input: {
    readonly environmentId: EnvironmentId;
    readonly model: string;
    readonly threadId: ThreadId;
    readonly provider: ServerProvider | null | undefined;
  },
  resolve: M,
) {
  const { environmentId, provider, model, threadId } = input;
  const state = provider?.quotaProtection;
  if (!state || !provider) return null;
  const request = state.requests.find((candidate) => candidate.threadId === threadId);
  if (!request && !provider.enabled) return null;
  const tone: QuotaTone =
    request?.reasons.length === 0 ? "unknown" : quotaModelTone(provider, model);
  if (!request && tone === "off") return null;
  return {
    key: JSON.stringify([environmentId, state.accountKey]),
    tone,
    label:
      request?.reasons.length === 0 && !request.unknownPool
        ? resolve(QUOTA_COPY.changed)
        : request
          ? quotaRequestLabel(request, resolve, state)
          : resolve(
              tone === "unknown"
                ? QUOTA_COPY.unknown
                : tone === "triggered" || tone === "near"
                  ? QUOTA_COPY.low
                  : QUOTA_COPY.title,
            ),
  };
}

export function quotaEditorKey(account: QuotaAccount) {
  return JSON.stringify([
    account.key,
    account.state.revision,
    account.state.windows.map((window) => window.id).sort(),
  ]);
}

export function quotaRuleChange(
  policy: QuotaProtectionPolicy,
  id: string,
  change: Partial<Pick<QuotaProtectionPolicy["windows"][number], "enabled" | "threshold">>,
): QuotaProtectionPolicy {
  return {
    ...policy,
    windows: policy.windows.map((rule) => (rule.id === id ? { ...rule, ...change } : rule)),
  };
}

export function quotaPolicyToSave(policy: QuotaProtectionPolicy, saved: QuotaProtectionPolicy) {
  if (policy === saved || policy.windows.length !== saved.windows.length) return null;
  let changed = policy.enabled !== saved.enabled || policy.mode !== saved.mode;
  const windows = [];
  for (const rule of policy.windows) {
    const original = saved.windows.find((item) => item.id === rule.id);
    if (!original) return null;
    let { threshold } = rule;
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 99) {
      if (policy.enabled && rule.enabled) return null;
      threshold = original.threshold;
    }
    changed ||= rule.enabled !== original.enabled || threshold !== original.threshold;
    windows.push({ ...rule, threshold });
  }
  return changed ? { ...policy, windows } : null;
}

export type QuotaAction =
  | { readonly action: "refresh" }
  | { readonly action: "save"; readonly policy: QuotaProtectionPolicy }
  | {
      readonly action: ResolveQuotaProtectionInput["action"];
      readonly request: QuotaAccount["requests"][number];
    };

export function createQuotaActions(
  registry: AtomRegistry.AtomRegistry,
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "setQuotaProtection" | "resolveQuotaProtection" | "refreshProviders"
  >,
) {
  return async (account: QuotaAccount, change: QuotaAction) => {
    if (!account.connected) return false;
    const { environmentId, provider, state } = account;
    const { accountKey, revision } = state;
    const { instanceId } = provider;
    const options = { reportFailure: false };
    if (change.action === "refresh") {
      const ids = new Set(account.requests.map((request) => request.instanceId));
      if (!ids.size) ids.add(instanceId);
      const results = await Promise.all(
        [...ids].map((id) =>
          runAtomCommand(
            registry,
            server.refreshProviders,
            { environmentId, input: { instanceId: id, limitsOnly: true, fresh: true } },
            options,
          ),
        ),
      );
      return results.every((result) => result._tag === "Success");
    }
    const result =
      change.action === "save"
        ? await runAtomCommand(
            registry,
            server.setQuotaProtection,
            {
              environmentId,
              input: { instanceId, accountKey, revision, policy: change.policy },
            },
            options,
          )
        : await runAtomCommand(
            registry,
            server.resolveQuotaProtection,
            {
              environmentId,
              input: {
                instanceId: change.request.instanceId,
                accountKey,
                revision,
                requestId: change.request.id,
                action: change.action,
              },
            },
            options,
          );
    return result._tag === "Success" && result.value === true;
  };
}
