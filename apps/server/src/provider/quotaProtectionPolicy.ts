// oxlint-disable-next-line effecttsgo/node-builtin-import -- Account keys and request ids must be synchronous and stable across restarts.
import * as NodeCrypto from "node:crypto";
import type {
  QuotaProtectionPolicy,
  QuotaProtectionRequest,
  QuotaProtectionState,
  QuotaProtectionWindow,
  RunId,
  ServerProvider,
  ServerProviderUsageWindow,
  ThreadId,
} from "@t3tools/contracts";
import { antigravityQuotaPool, quotaWindowMatchesModel } from "@t3tools/shared/usageLimits";

const digest = (...parts: readonly unknown[]) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function quotaOwner(provider: ServerProvider) {
  const { auth, driver, usageLimits } = provider;
  if (auth.status === "unauthenticated") return undefined;
  const identity = auth.email
    ? ["email", auth.email.trim().toLowerCase()]
    : usageLimits?.credentialFingerprint
      ? ["credential", usageLimits.credentialFingerprint]
      : undefined;
  return identity && digest(driver, auth.endpoint, identity);
}

export function quotaIdentity(provider: ServerProvider) {
  const owner = quotaOwner(provider);
  return owner && digest(owner, provider.auth.workspaceId);
}

// One subscription can be connected more than once. Compare observations per pool, not
// the timestamp of a sparse event that only updated one of the other pools.
export function sharedObservations(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  const groups = new Map<string, ServerProvider[]>();
  for (const p of providers) {
    const key = quotaIdentity(p);
    if (
      !key ||
      !p.enabled ||
      p.usageLimits?.needsUsageAccess ||
      p.usageLimits?.unavailable?.reason === "unsupported"
    )
      continue;
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  const merged = new Map<ServerProvider, ServerProvider>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const latest = new Map<string, ServerProviderUsageWindow>();
    let checkedAt = "";
    for (const p of group) {
      const limits = p.usageLimits;
      if (!limits) continue;
      for (const w of limits.windows) {
        const observedAt = w.observedAt ?? limits.checkedAt;
        const at = Date.parse(observedAt);
        const unconfirmed =
          w.unconfirmed || (limits.probeFailedAt && Date.parse(limits.probeFailedAt) >= at);
        const prior = latest.get(w.id);
        if (prior?.observedAt) {
          const previous = Date.parse(prior.observedAt);
          if (previous > at) continue;
          if (previous === at) {
            if (Boolean(prior.unconfirmed) !== Boolean(unconfirmed)) {
              if (unconfirmed) continue;
            } else if (prior.usedPercent >= w.usedPercent) continue;
          }
        }
        latest.set(w.id, { ...w, observedAt, ...(unconfirmed ? { unconfirmed: true } : {}) });
        if (!checkedAt || at > Date.parse(checkedAt)) checkedAt = observedAt;
      }
    }
    if (!checkedAt) continue;
    const windows = Array.from(latest.values(), ({ observedAt, ...window }) =>
      observedAt === checkedAt ? window : { ...window, observedAt },
    );
    const incompleteQuota = group.some(
      ({ usageLimits }) =>
        !usageLimits ||
        usageLimits.incomplete ||
        usageLimits.unavailable ||
        usageLimits.probeFailedAt,
    );
    for (const p of group)
      merged.set(p, {
        ...p,
        usageLimits: {
          ...p.usageLimits,
          incomplete: incompleteQuota ? true : undefined,
          unavailable: undefined,
          probeFailedAt: undefined,
          windows,
          checkedAt,
        },
      });
  }
  return merged.size ? providers.map((p) => merged.get(p) ?? p) : providers;
}

export type WindowInfo = Pick<QuotaProtectionWindow, "id" | "label" | "kind">;
export interface SavedPolicy {
  revision: number;
  policy: QuotaProtectionPolicy;
  windows: readonly WindowInfo[];
}

export interface Target {
  runId: RunId;
  threadId: ThreadId;
  model: string;
  waitingFor: string | null;
  assignedTo?: string | null;
}

const maxAge = 5 * 60_000;
export const cycle = (window: QuotaProtectionWindow) =>
  digest(window.id, window.kind, window.resetsAt);
export type HasGrant = (run: string, token: string) => boolean;

export function quotaState(
  provider: ServerProvider,
  accountKey: string,
  saved: SavedPolicy | undefined,
  now: number,
  granted: HasGrant,
  includeEmpty = false,
): QuotaProtectionState | undefined {
  const limits = provider.usageLimits;
  const known = quotaIdentity(provider) === accountKey;
  const observed = known
    ? (limits?.windows.filter(
        (w) =>
          (w.kind !== "other" || provider.driver === "antigravity") &&
          !(
            provider.driver === "codex" &&
            w.id === "individual" &&
            limits.windows.some((entry) => entry.id === "primary" || entry.id === "secondary")
          ),
      ) ?? [])
    : [];
  const catalog = new Map(observed.map((w) => [w.id, { id: w.id, kind: w.kind, label: w.label }]));
  // A failed or partial probe cannot drop a previously protected pool.
  if (saved) {
    const partial =
      !observed.length || limits?.incomplete || limits?.probeFailedAt || limits?.unavailable;
    for (const w of saved.windows) {
      if (catalog.has(w.id)) continue;
      // A successful agy report may omit a whole model family. A different plan can
      // legitimately remove just one window of a family that is still reported.
      const missingPool =
        provider.driver === "antigravity" &&
        !observed.some((item) => antigravityQuotaPool(item.id) === antigravityQuotaPool(w.id));
      if (partial || missingPool) catalog.set(w.id, w);
    }
  }
  if (catalog.size === 0 && !includeEmpty) return undefined;
  const windows = Array.from(catalog.values(), (info): QuotaProtectionWindow => {
    const value = observed.find((w) => w.id === info.id);
    const at = Date.parse(value?.observedAt ?? limits?.checkedAt ?? "");
    const reset = Date.parse(value?.resetsAt ?? "");
    const fresh =
      value &&
      !value.unconfirmed &&
      limits?.unavailable?.reason !== "unsupported" &&
      !limits?.needsUsageAccess &&
      (!limits?.probeFailedAt || Date.parse(limits.probeFailedAt) < at) &&
      at > now - maxAge &&
      at <= now + 60_000 &&
      (!value.resetsAt || reset > now) &&
      value.usedPercent >= 0 &&
      value.usedPercent <= 100;
    const window = {
      ...info,
      ...(fresh ? { remaining: Number((100 - value.usedPercent).toFixed(8)) } : {}),
      ...(value?.resetsAt && reset > now ? { resetsAt: value.resetsAt } : {}),
      exempt: false,
    };
    return { ...window, exempt: Boolean(fresh && window.resetsAt && granted("", cycle(window))) };
  });
  return {
    accountKey,
    revision: saved?.revision ?? 0,
    windows,
    requests: [],
    policy: {
      enabled: saved?.policy.enabled ?? false,
      mode: saved?.policy.mode ?? "ask",
      windows: windows.map(
        ({ id }) =>
          (saved?.windows.some((w) => w.id === id && w.kind === catalog.get(id)?.kind)
            ? saved.policy.windows.find((w) => w.id === id)
            : undefined) ?? { id, enabled: true, threshold: 20 },
      ),
    },
  };
}

export function quotaDecision(
  provider: ServerProvider,
  state: QuotaProtectionState,
  model: string,
  granted: HasGrant,
  target?: Target,
) {
  const { accountKey, policy, revision, windows } = state;
  const assigned = target?.waitingFor ?? target?.assignedTo;
  const changed = !!assigned && assigned !== accountKey;
  const unresolved = quotaIdentity(provider) !== accountKey;
  if (!changed && !policy.enabled && !(unresolved && target?.waitingFor)) return;
  const hits: { window?: QuotaProtectionWindow; token: string; hard: boolean }[] = [];
  let unknown = false;
  let unmapped = false;
  let matched = false;
  for (const w of windows) {
    const matches = quotaWindowMatchesModel(provider, w, model, windows);
    if (matches) matched = true;
    const rule = policy.windows.find((r) => r.id === w.id);
    if (!rule?.enabled || matches === false) continue;
    if (matches === undefined) {
      unmapped = true;
      continue;
    }
    // A failed refresh makes the balance unknown, but cannot undo a confirmed limit
    // before its reset. A fresh nonzero reading or the reset ends that restriction.
    const hard =
      w.remaining === 0 ||
      (w.remaining === undefined &&
        !!w.resetsAt &&
        provider.usageLimits?.windows.find((item) => item.id === w.id)?.usedPercent === 100);
    if (!hard && (w.exempt || (w.remaining !== undefined && w.remaining > rule.threshold)))
      continue;
    const token = digest(cycle(w), w.remaining === undefined, model, policy.mode);
    if (!hard && !unresolved && target && granted(target.runId, token)) continue;
    if (w.remaining === undefined) unknown = true;
    hits.push({ window: w, token, hard });
  }
  const unknownPool = unmapped && !matched && !changed;
  if (unknownPool) {
    const token = digest("unmapped", model, policy.mode);
    if (!target || unresolved || !granted(target.runId, token)) {
      unknown = true;
      hits.push({ token, hard: false });
    }
  }
  if (!changed && !hits.length && !(unresolved && target?.waitingFor)) return;
  const hard = hits.some((h) => h.hard);
  const blocked = changed || hard || (unresolved && !!target?.waitingFor) || policy.mode !== "warn";
  const canContinue = !changed && !hard && !unresolved && policy.mode === "ask";
  const reasons = changed ? [] : hits.flatMap(({ window }) => (window ? [window.id] : [])).sort();
  const phase = !blocked ? "notice" : target?.waitingFor ? "waiting" : "running";
  const request: QuotaProtectionRequest | undefined = target && {
    id: digest(
      provider.instanceId,
      accountKey,
      revision,
      target.runId,
      phase,
      changed,
      hard,
      unresolved,
      hits.map((h) => h.token).sort(),
    ),
    runId: target.runId,
    threadId: target.threadId,
    model,
    phase,
    reasons,
    ...(unknownPool ? { unknownPool: true as const } : {}),
    canContinue,
    canExempt: canContinue && !unknown && hits.every((h) => !!h.window?.resetsAt),
  };
  return { blocked, request, hits, unknown };
}
