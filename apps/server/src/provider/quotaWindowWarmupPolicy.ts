import {
  isProviderTextGenerationCapable,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { exhaustedUsageWindow, quotaWindowMatchesModel } from "@t3tools/shared/usageLimits";
import { quotaIdentity } from "./quotaProtectionPolicy.ts";

const MINUTE_MS = 60_000;
const FIVE_HOUR_MIN_MINS = 4 * 60;
const FIVE_HOUR_MAX_MINS = 6 * 60;
const CODEX_ROLLING_WINDOW_TOLERANCE_MS = 3 * MINUTE_MS;

const LIGHTWEIGHT_MODEL_PATTERN =
  /(?:^|[-_./])(nano|mini|flash|haiku|spark|hydrogen|lite|fast|small)(?:$|[-_./])/i;
const HEAVY_MODEL_PATTERN = /(?:^|[-_./])(opus|max|ultra|neon|heavy)(?:$|[-_./])/i;

export interface WarmupTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly accountKey: string;
  readonly windowId: string;
  readonly model: string;
}

export function isFiveHourSessionWindow(window: ServerProviderUsageWindow): boolean {
  if (window.kind !== "session") return false;
  if (window.windowDurationMins === undefined) return true;
  return (
    window.windowDurationMins >= FIVE_HOUR_MIN_MINS &&
    window.windowDurationMins <= FIVE_HOUR_MAX_MINS
  );
}

export function needsFiveHourWindowWarmup(input: {
  readonly driver: ServerProvider["driver"];
  readonly window: ServerProviderUsageWindow;
  readonly checkedAtMs: number;
  readonly nowMs: number;
}): boolean {
  const { driver, window, checkedAtMs, nowMs } = input;
  if (!isFiveHourSessionWindow(window) || window.unconfirmed) return false;

  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const hasFutureReset = Number.isFinite(resetsAtMs) && resetsAtMs > nowMs;

  if (!hasFutureReset) {
    return window.usedPercent <= 0 || Number.isFinite(resetsAtMs);
  }

  // Codex can report a rolling reset timestamp (~now + 5h) before the first turn locks the window.
  if (
    driver === "codex" &&
    window.usedPercent <= 0 &&
    window.windowDurationMins !== undefined &&
    Number.isFinite(checkedAtMs)
  ) {
    const durationMs = window.windowDurationMins * MINUTE_MS;
    if (resetsAtMs - checkedAtMs >= durationMs - CODEX_ROLLING_WINDOW_TOLERANCE_MS) {
      return true;
    }
  }

  return false;
}

function modelWeight(model: ServerProvider["models"][number]): number {
  const slug = model.slug;
  let score = 10;
  if (LIGHTWEIGHT_MODEL_PATTERN.test(slug)) score = 0;
  else if (HEAVY_MODEL_PATTERN.test(slug)) score = 20;
  if (model.isDefault) score -= 2;
  if (model.isLegacy) score += 30;
  if (model.isCustom) score += 40;
  return score;
}

export function selectWarmupModel(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
  nowMs: number,
): string | undefined {
  const candidates = provider.models.filter(
    (model) =>
      model.supportsTextGeneration !== false &&
      quotaWindowMatchesModel(provider, window, model.slug) === true &&
      exhaustedUsageWindow(provider, nowMs, model.slug) === undefined,
  );
  if (candidates.length === 0) return undefined;
  return candidates.toSorted(
    (left, right) => modelWeight(left) - modelWeight(right) || left.slug.localeCompare(right.slug),
  )[0]?.slug;
}

export function isProviderEligibleForWarmup(provider: ServerProvider): boolean {
  const limits = provider.usageLimits;
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    isProviderTextGenerationCapable(provider) &&
    limits !== undefined &&
    limits.probeFailedAt === undefined &&
    limits.unavailable === undefined &&
    limits.needsUsageAccess !== true &&
    limits.windows.length > 0
  );
}

export function warmupAttemptKey(accountKey: string, windowId: string): string {
  return `${accountKey}::${windowId}`;
}

export function collectWarmupTargets(
  provider: ServerProvider,
  nowMs: number,
): ReadonlyArray<WarmupTarget> {
  if (!isProviderEligibleForWarmup(provider)) return [];
  const limits = provider.usageLimits!;
  const checkedAtMs = Date.parse(limits.checkedAt);
  const accountKey = quotaIdentity(provider) ?? `instance:${provider.instanceId}`;
  const targets: WarmupTarget[] = [];
  for (const window of limits.windows) {
    if (
      !needsFiveHourWindowWarmup({
        driver: provider.driver,
        window,
        checkedAtMs,
        nowMs,
      })
    ) {
      continue;
    }
    const model = selectWarmupModel(provider, window, nowMs);
    if (!model) continue;
    targets.push({
      instanceId: provider.instanceId,
      driver: provider.driver,
      accountKey,
      windowId: window.id,
      model,
    });
  }
  return targets;
}
