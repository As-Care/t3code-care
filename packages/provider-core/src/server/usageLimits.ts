import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (
    update.windows.length === 0 ||
    previous?.needsUsageAccess ||
    previous?.unavailable?.reason === "unsupported"
  ) {
    return previous;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  const changed = new Set<string>();
  const reported = Date.parse(input.checkedAt);
  const failedAt = Date.parse(previous?.probeFailedAt ?? "");
  for (const window of update.windows) {
    if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0) continue;
    const existing = merged.get(window.id);
    if (
      existing &&
      previous &&
      (Date.parse(existing.observedAt ?? previous.checkedAt) > reported ||
        (window.resetsAt !== undefined &&
          Date.parse(window.resetsAt) <= reported &&
          existing.resetsAt !== undefined &&
          Date.parse(existing.resetsAt) > reported))
    )
      continue;
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined &&
      existing?.resetsAt !== undefined &&
      Date.parse(existing.resetsAt) > reported
        ? { resetsAt: existing.resetsAt }
        : {}),
      // A percent-only update cannot tell whether Codex's primary window is 5h or weekly.
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? {
            windowDurationMins: existing.windowDurationMins,
            kind: existing.kind,
            label: existing.label,
          }
        : {}),
    };
    // The first native report after a failed probe confirms just the window it names,
    // even when the percentage is unchanged. Repeated token ticks remain no-ops.
    const confirmed =
      previous &&
      existing &&
      reported > failedAt &&
      Date.parse(existing.observedAt ?? previous.checkedAt) <= failedAt;
    if (existing === undefined || confirmed || !usageWindowEquals(existing, next)) {
      merged.set(window.id, next);
      changed.add(window.id);
    }
  }
  if (changed.size === 0) {
    return previous;
  }
  const checkedAt =
    previous && Date.parse(previous.checkedAt) > reported ? previous.checkedAt : input.checkedAt;
  for (const [id, window] of merged) {
    const observedAt = changed.has(id)
      ? input.checkedAt
      : (window.observedAt ?? previous?.checkedAt);
    if (observedAt !== undefined && observedAt !== checkedAt && observedAt !== window.observedAt) {
      merged.set(id, { ...window, observedAt });
    }
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  return {
    ...makeUsageLimits({ checkedAt, windows: merged.values() }),
    ...(previous?.probeFailedAt ? { probeFailedAt: previous.probeFailedAt } : {}),
    ...(previous?.incomplete ? { incomplete: true } : {}),
    ...(previous?.credentialFingerprint
      ? { credentialFingerprint: previous.credentialFingerprint }
      : {}),
    ...(previous?.externalUsage ? { externalUsage: previous.externalUsage } : {}),
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  if (
    !published ||
    !probed ||
    published.unavailable ||
    probed.needsUsageAccess ||
    published.needsUsageAccess ||
    (published.credentialFingerprint &&
      probed.credentialFingerprint &&
      published.credentialFingerprint !== probed.credentialFingerprint)
  )
    return probed;
  if (probed.unavailable?.reason === "probeFailed") {
    return published.probeFailedAt &&
      Date.parse(published.probeFailedAt) >= Date.parse(probed.checkedAt)
      ? published
      : { ...published, probeFailedAt: probed.checkedAt };
  }
  if (probed.unavailable) return probed;
  const at = Date.parse(probed.checkedAt);
  const next =
    published.probeFailedAt && Date.parse(published.probeFailedAt) > at
      ? { ...probed, probeFailedAt: published.probeFailedAt }
      : probed;
  if (Date.parse(published.checkedAt) <= at) return next;
  // A full read may overlap a newer native report for only one of the windows.
  const newer = published.windows.filter(
    (window) => Date.parse(window.observedAt ?? published.checkedAt) > at,
  );
  const windows = [
    ...newer,
    ...probed.windows
      .filter((window) => !newer.some((item) => item.id === window.id))
      .map((window) => ({ ...window, observedAt: window.observedAt ?? probed.checkedAt })),
  ];
  return { ...next, checkedAt: published.checkedAt, windows: sortWindows(windows) };
}

/** What a provider reports when its limits need the user's usage access first. */
const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.Effect<ServerProviderUsageLimits, E, R> =>
  Effect.flatMap(usageAccess, (allowed) => (allowed ? read : needsUsageAccessLimits));
