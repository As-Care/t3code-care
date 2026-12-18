import { useAtomValue } from "@effect/atom-react";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  QUOTA_COPY,
  displayQuotaProtection,
  quotaModelTone,
} from "@t3tools/client-runtime/state/quotaProtection";
import { quotaWindowMatchesModel, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, sub2ApiSummary } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import { memo, type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { openQuotaProtection } from "../usage/QuotaProtectionDialog";
import {
  ProtectionIcon,
  ProtectionTooltip,
  ProtectionTick,
  protectionHint,
  protectionMark,
} from "../usage/QuotaProtectionIndicator";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// Keeps the spin visible past IntersectionObserver's async start frame when the RPC settles fast.
export const MIN_REFRESH_SPIN_MS = 600;

export const COMPOSER_QUOTA_PILL_LAYOUT_STORAGE_KEY = "t3code:composer-quota-pill-layout:v1";
export const ComposerQuotaPillLayoutSchema = Schema.Literals(["inline", "stacked"]);
export type ComposerQuotaPillLayout = typeof ComposerQuotaPillLayoutSchema.Type;
export const DEFAULT_COMPOSER_QUOTA_PILL_LAYOUT: ComposerQuotaPillLayout = "inline";

export function useComposerQuotaPillLayout() {
  return useLocalStorage(
    COMPOSER_QUOTA_PILL_LAYOUT_STORAGE_KEY,
    DEFAULT_COMPOSER_QUOTA_PILL_LAYOUT,
    ComposerQuotaPillLayoutSchema,
  );
}

export function contextBottomBarToneClass(usedPercent: number): string {
  if (usedPercent >= 85) return "bg-error/50";
  if (usedPercent >= 70) return "bg-warning/45";
  if (usedPercent >= 50) return "bg-info/35";
  return "bg-muted-foreground/30";
}

export function awaitRefreshWithMinimumSpin<T>(
  request: Promise<T>,
  options?: {
    readonly minDurationMs?: number;
    readonly registerTimer?: (timer: ReturnType<typeof setTimeout>) => () => void;
    readonly reducedMotion?: boolean;
  },
): Promise<PromiseSettledResult<T>> {
  const minDurationMs = options?.minDurationMs ?? MIN_REFRESH_SPIN_MS;
  const reducedMotion =
    options?.reducedMotion ??
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  const minSpinDelay =
    reducedMotion || minDurationMs <= 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          let unregister = () => {};
          const timer = setTimeout(() => {
            unregister();
            resolve();
          }, minDurationMs);
          unregister = options?.registerTimer?.(timer) ?? (() => {});
        });

  return Promise.allSettled([request, minSpinDelay]).then(([requestResult]) => requestResult);
}

interface WindowGroup {
  readonly key: string;
  readonly label: string;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
}

function splitWindowGroup(window: ServerProviderUsageWindow): {
  readonly groupLabel: string;
  readonly shortLabel: string;
} {
  const parts = window.label.split("·").map((part) => part.trim());
  if (parts.length >= 2 && parts[0]) {
    return {
      groupLabel: parts[0],
      shortLabel: parts.slice(1).join(" · "),
    };
  }
  return {
    groupLabel: window.label,
    shortLabel: window.label,
  };
}

function groupProviderWindows(
  provider: ServerProvider | undefined,
  fallbackLabel: string,
): ReadonlyArray<WindowGroup> {
  const windows = provider?.usageLimits?.windows ?? [];
  if (windows.length === 0) return [];
  const hasGroupedLabels = windows.some((window) => window.label.includes("·"));
  if (!hasGroupedLabels) {
    const driverLabel = provider
      ? (providerClients.get(provider.driver)?.label ?? String(provider.driver))
      : "";
    return [{ key: "default", label: driverLabel || fallbackLabel, windows }];
  }
  const map = new Map<string, ServerProviderUsageWindow[]>();
  for (const window of windows) {
    const { groupLabel } = splitWindowGroup(window);
    const list = map.get(groupLabel);
    if (list) {
      list.push(window);
    } else {
      map.set(groupLabel, [window]);
    }
  }
  return Array.from(map, ([label, grouped]) => ({
    key: label.toLowerCase(),
    label,
    windows: grouped,
  }));
}

function isThirdPartyModel(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    lower.includes("claude") ||
    lower.includes("gpt") ||
    lower.includes("openai") ||
    lower.includes("sonnet") ||
    lower.includes("opus") ||
    lower.includes("haiku") ||
    /\bo[134]\b/.test(lower)
  );
}

function selectActiveGroupKey(
  groups: ReadonlyArray<WindowGroup>,
  selectedModel: string,
): string | null {
  if (groups.length === 0) return null;
  if (groups.length === 1) return groups[0]?.key ?? null;
  if (isThirdPartyModel(selectedModel)) {
    const match = groups.find((group) => group.key.includes("claude") || group.key.includes("gpt"));
    if (match) return match.key;
  } else {
    const match = groups.find((group) => group.key.includes("gemini"));
    if (match) return match.key;
  }
  return groups[0]?.key ?? null;
}

function findSessionAndWeeklyWindows(windows: ReadonlyArray<ServerProviderUsageWindow>): {
  readonly session: ServerProviderUsageWindow | null;
  readonly weekly: ServerProviderUsageWindow | null;
} {
  let session: ServerProviderUsageWindow | null = null;
  let weekly: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    if (session === null && (window.kind === "session" || /5h|5-hour/i.test(window.label))) {
      session = window;
    } else if (weekly === null && (window.kind === "weekly" || /week/i.test(window.label))) {
      weekly = window;
    }
  }
  if (session === null && windows.length > 0 && windows[0] !== weekly) {
    session = windows[0] ?? null;
  }
  return { session, weekly };
}

function computeCacheHitRate(contextWindow: ContextWindowSnapshot | null): number | null {
  if (!contextWindow) return null;
  const lastIn = contextWindow.lastInputTokens;
  const lastCached = contextWindow.lastCachedInputTokens;
  if (lastIn != null && lastIn > 0 && lastCached != null && lastCached >= 0) {
    const denominator = lastCached > lastIn ? lastIn + lastCached : lastIn;
    return Math.min(100, Math.max(0, (lastCached / denominator) * 100));
  }
  const totalIn = contextWindow.inputTokens;
  const totalCached = contextWindow.cachedInputTokens;
  if (totalIn != null && totalIn > 0 && totalCached != null && totalCached >= 0) {
    const denominator = totalCached > totalIn ? totalIn + totalCached : totalIn;
    return Math.min(100, Math.max(0, (totalCached / denominator) * 100));
  }
  return null;
}

function computeThroughputTps(contextWindow: ContextWindowSnapshot | null): number | null {
  if (!contextWindow || contextWindow.durationMs == null || contextWindow.durationMs <= 0) {
    return null;
  }
  const output = contextWindow.lastOutputTokens ?? contextWindow.outputTokens;
  if (output == null || output <= 0) return null;
  return output / (contextWindow.durationMs / 1000);
}

const FIVE_HOURS_MS = 5 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;

export function formatCompactResetCountdown(remainingMs: number): string | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  if (totalMinutes < 1_440) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

export function computeResetProgressPercent(
  window: ServerProviderUsageWindow | null,
  nowMs: number,
): number | null {
  if (!window?.resetsAt) return null;
  const remainingMs = Date.parse(window.resetsAt) - nowMs;
  if (!Number.isFinite(remainingMs)) return null;
  const totalMs =
    window.windowDurationMins != null && window.windowDurationMins > 0
      ? window.windowDurationMins * 60_000
      : window.kind === "session" || /5h|5-hour/i.test(window.label)
        ? FIVE_HOURS_MS
        : window.kind === "weekly" || /week/i.test(window.label)
          ? SEVEN_DAYS_MS
          : window.kind === "monthly" || /month/i.test(window.label)
            ? THIRTY_DAYS_MS
            : null;
  if (totalMs === null || totalMs <= 0) return null;
  if (remainingMs <= 0) return 100;
  const elapsedFraction = 1 - Math.min(1, Math.max(0, remainingMs / totalMs));
  return Math.round(elapsedFraction * 100);
}

function quotaToneText(remaining: number): string {
  if (remaining <= 15) return "text-error-foreground";
  if (remaining <= 30) return "text-warning-foreground";
  return "text-success-foreground";
}

function ResetHourglass({ progress }: { readonly progress: number | null }) {
  const clipBaseId = useId();
  const topClipId = `${clipBaseId}-top`;
  const bottomClipId = `${clipBaseId}-bottom`;
  const elapsed = progress === null ? 0.5 : Math.min(1, Math.max(0, progress / 100));
  const topFraction = 1 - elapsed;
  const topSandHeight = topFraction * 4.2;
  const bottomSandHeight = elapsed * 4.2;

  return (
    <svg
      viewBox="0 0 10 12"
      aria-hidden="true"
      data-quota-reset-hourglass="true"
      className="h-3 w-2.5 shrink-0 text-muted-foreground/80"
    >
      <defs>
        <clipPath id={topClipId}>
          <polygon points="2.2,1.6 7.8,1.6 5,5.8" />
        </clipPath>
        <clipPath id={bottomClipId}>
          <polygon points="5,6.2 2.2,10.4 7.8,10.4" />
        </clipPath>
      </defs>
      <line
        x1="1.6"
        y1="1.1"
        x2="8.4"
        y2="1.1"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeOpacity="0.8"
      />
      <line
        x1="1.6"
        y1="10.9"
        x2="8.4"
        y2="10.9"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeOpacity="0.8"
      />
      <path
        d="M2.2 1.4 L7.8 1.4 L5.45 5.75 L5.45 6.25 L7.8 10.6 L2.2 10.6 L4.55 6.25 L4.55 5.75 Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="0.9"
        strokeLinejoin="round"
        strokeOpacity="0.6"
      />
      {topSandHeight > 0.15 ? (
        <rect
          x="1.8"
          y={5.8 - topSandHeight}
          width="6.4"
          height={topSandHeight}
          fill="currentColor"
          fillOpacity="0.85"
          clipPath={`url(#${topClipId})`}
        />
      ) : null}
      {bottomSandHeight > 0.15 ? (
        <rect
          x="1.8"
          y={10.4 - bottomSandHeight}
          width="6.4"
          height={bottomSandHeight}
          fill="currentColor"
          fillOpacity="0.85"
          clipPath={`url(#${bottomClipId})`}
        />
      ) : null}
    </svg>
  );
}

export function computeResetRemainingPercent(resetProgressPercent: number | null): number | null {
  if (resetProgressPercent === null || !Number.isFinite(resetProgressPercent)) return null;
  return Math.min(100, Math.max(0, Math.round(100 - resetProgressPercent)));
}

const COUNTDOWN_BAR_SEGMENTS = [0, 1, 2, 3, 4] as const;

function QuotaWindowInline(props: {
  readonly kind: "session" | "weekly";
  readonly label: ReactNode;
  readonly remaining: number;
  readonly toneClass: string;
  readonly countdown: string | null;
  readonly resetProgress: number | null;
}) {
  const { kind, label, remaining, toneClass, countdown, resetProgress } = props;
  const remainingTimePercent = computeResetRemainingPercent(resetProgress);

  return (
    <span data-quota-window-inline={kind} className="inline-flex items-center gap-1.5 leading-none">
      <span className="max-w-10 shrink-0 truncate text-2xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="inline-flex flex-col justify-center gap-1 @max-[34rem]/composer-footer:hidden">
        <span
          aria-hidden="true"
          data-quota-remaining-bar={kind}
          className={cn(
            "relative h-[3.5px] w-9 overflow-hidden rounded-full bg-muted-foreground/18",
            toneClass,
          )}
        >
          {remaining > 0 ? (
            <span
              className="block h-full rounded-full bg-current"
              style={{ width: `${Math.max(4, remaining)}%` }}
            />
          ) : null}
        </span>
        {countdown !== null && remainingTimePercent !== null ? (
          <span
            aria-hidden="true"
            data-quota-reset-bar={kind}
            data-quota-reset-remaining-percent={remainingTimePercent}
            className="flex h-[2.5px] w-9 items-center gap-0.5"
          >
            {COUNTDOWN_BAR_SEGMENTS.map((segmentIndex) => {
              const segmentFill = Math.min(
                100,
                Math.max(0, ((remainingTimePercent - segmentIndex * 20) / 20) * 100),
              );
              return (
                <span
                  key={segmentIndex}
                  className="h-full flex-1 overflow-hidden rounded-full bg-info/18"
                >
                  {segmentFill > 0 ? (
                    <span
                      className="block h-full rounded-full bg-info/80"
                      style={{ width: `${segmentFill}%` }}
                    />
                  ) : null}
                </span>
              );
            })}
          </span>
        ) : null}
      </span>
      <span className={cn("text-xs leading-none font-semibold", toneClass)}>{remaining}%</span>
    </span>
  );
}

function quotaToneBar(remaining: number): string {
  if (remaining <= 15) return "bg-error";
  if (remaining <= 30) return "bg-warning";
  return "bg-info";
}

function ContextRing({ percent }: { readonly percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);
  const strokeClass =
    clamped >= 90 ? "stroke-error" : clamped >= 70 ? "stroke-warning" : "stroke-info";
  return (
    <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 shrink-0 -rotate-90">
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        strokeWidth="2"
        className="stroke-muted-foreground/25"
      />
      {clamped > 0 ? (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className={strokeClass}
        />
      ) : null}
    </svg>
  );
}

const QUOTA_POOL_TONES = {
  session: {
    dotClass: "bg-sky-500 dark:bg-sky-400",
    labelClass: "text-sky-700 dark:text-sky-300",
    percentClass: "text-sky-700 dark:text-sky-300",
    trackClass: "border-sky-500/30 bg-sky-500/8 dark:border-sky-400/25 dark:bg-sky-400/10",
    fillGradient: "linear-gradient(180deg, rgb(56 189 248 / 0.92) 0%, rgb(2 132 199 / 0.96) 100%)",
  },
  weekly: {
    dotClass: "bg-violet-500 dark:bg-violet-400",
    labelClass: "text-violet-700 dark:text-violet-300",
    percentClass: "text-violet-700 dark:text-violet-300",
    trackClass:
      "border-violet-500/30 bg-violet-500/8 dark:border-violet-400/25 dark:bg-violet-400/10",
    fillGradient:
      "linear-gradient(180deg, rgb(167 139 250 / 0.92) 0%, rgb(109 40 217 / 0.96) 100%)",
  },
} as const;

function QuotaPoolTank(props: {
  readonly mark: ReturnType<typeof protectionMark>;
  readonly pool: "session" | "weekly";
  readonly label: string;
  readonly ariaLabel: string;
  readonly window: ServerProviderUsageWindow | null;
  readonly countdown: string | null;
}) {
  const { pool, label, ariaLabel, window, countdown, mark } = props;
  const tone = QUOTA_POOL_TONES[pool];
  const remaining = window !== null && mark?.tone !== "unknown" ? remainingPercent(window) : null;
  const fillPct = remaining !== null && remaining > 0 ? Math.max(6, Math.min(100, remaining)) : 0;

  return (
    <ProtectionTooltip text={mark?.text}>
      <div
        data-quota-pool={pool}
        aria-label={ariaLabel}
        className="flex min-w-0 flex-col items-center justify-between gap-1.5"
      >
        <div className="flex max-w-full items-center gap-1">
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", tone.dotClass)}
          />
          <span className={cn("truncate text-3xs font-semibold", tone.labelClass)}>{label}</span>
        </div>

        <div
          className={cn(
            "relative flex h-28 w-7 items-center justify-center overflow-hidden rounded-full border shadow-inner",
            remaining !== null
              ? tone.trackClass
              : "border-dashed border-border/70 bg-background/40",
          )}
        >
          {remaining !== null ? (
            <>
              {fillPct > 0 ? (
                <div
                  className="absolute inset-x-0.5 bottom-0.5 rounded-b-full transition-[height] duration-300"
                  style={{
                    height: `calc(${fillPct}% - 4px)`,
                    background: tone.fillGradient,
                  }}
                >
                  {fillPct > 4 ? <div className="h-1 w-full rounded-full bg-white/35" /> : null}
                </div>
              ) : null}
              <div className="pointer-events-none absolute inset-y-2 left-1.5 w-1 rounded-full bg-white/20" />
            </>
          ) : (
            <span aria-hidden="true" className="text-3xs text-muted-foreground/60">
              -
            </span>
          )}
          {mark && <ProtectionTick vertical threshold={mark.threshold} />}
        </div>

        <div className="flex w-full flex-col items-center gap-0.5 text-center">
          <span
            className={cn(
              "text-xs font-semibold tabular-nums",
              remaining === null
                ? "text-muted-foreground"
                : (mark?.textClass ??
                    (remaining <= 10 ? "text-error-foreground" : tone.percentClass)),
            )}
          >
            {remaining !== null ? `${remaining}%` : "-"}
          </span>
          <span className="max-w-full truncate text-3xs text-muted-foreground tabular-nums">
            {remaining === null ? "-" : (countdown ?? "-")}
          </span>
        </div>
      </div>
    </ProtectionTooltip>
  );
}

/**
 * Obsidian-Prism inspired compact status pill + dual quota pool popover.
 * Strictly reads ONLY the active thread's selected provider instance and model.
 */
export const ComposerContextPrismPill = memo(function ComposerContextPrismPill(props: {
  readonly environmentId: EnvironmentId;
  readonly selectedInstanceId: ProviderInstanceId;
  readonly selectedModel: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly activeSubagentCount?: number;
}) {
  const {
    environmentId,
    selectedInstanceId,
    selectedModel,
    providers,
    contextWindow,
    activeSubagentCount = 0,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const accountKey = `${environmentId}:${selectedInstanceId}`;
  const [open, setOpen] = useState(false);
  const [pillLayout, setPillLayout] = useComposerQuotaPillLayout();
  const [manualGroupKey, setManualGroupKey] = useState<string | null>(null);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const refreshingRef = useRef<string | null>(null);
  const refreshTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending minimum-spin timers on unmount
  useEffect(() => {
    return () => {
      const timers = refreshTimersRef.current;
      if (!timers) return;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const refreshing = refreshingKey === accountKey;
  const currentRefreshError = refreshError?.key === accountKey ? refreshError.message : null;

  const activeProvider = providers.find((provider) => provider.instanceId === selectedInstanceId);
  const activeModelObj = activeProvider?.models.find((model) => model.slug === selectedModel);
  const modelDisplayName = activeModelObj?.name ?? selectedModel;
  const accountDisplayName =
    activeProvider?.displayName?.trim() ||
    (activeProvider
      ? (providerClients.get(activeProvider.driver)?.label ?? String(activeProvider.driver))
      : String(selectedInstanceId));

  const windowGroups = groupProviderWindows(activeProvider, gt`Quota`);
  const protection = displayQuotaProtection(activeProvider);
  const displayProvider =
    activeProvider && protection && protection !== activeProvider.quotaProtection
      ? { ...activeProvider, quotaProtection: protection }
      : activeProvider;
  const protectionTone = displayProvider ? quotaModelTone(displayProvider, selectedModel) : "off";
  const hint =
    activeProvider && protectionTone !== "off"
      ? protectionHint(activeProvider, m, selectedModel)
      : undefined;
  const defaultGroupKey =
    activeProvider && protectionTone !== "off"
      ? windowGroups.find((group) =>
          group.windows.some((window) =>
            quotaWindowMatchesModel(activeProvider, window, selectedModel),
          ),
        )?.key
      : selectActiveGroupKey(windowGroups, selectedModel);
  const currentGroup =
    windowGroups.find((group) => group.key === manualGroupKey) ??
    windowGroups.find((group) => group.key === defaultGroupKey) ??
    (protectionTone === "unknown" ? null : windowGroups[0]) ??
    null;

  const modelWindows = windowGroups.find((group) => group.key === defaultGroupKey)?.windows ?? [];
  const { session: primarySessionWindow, weekly: primaryWeeklyWindow } =
    findSessionAndWeeklyWindows(
      activeProvider && protectionTone !== "off"
        ? modelWindows.filter((window) =>
            quotaWindowMatchesModel(activeProvider, window, selectedModel),
          )
        : modelWindows,
    );
  const sessionMark =
    primarySessionWindow && protectionMark(protection, primarySessionWindow.id, m);
  const weeklyMark = primaryWeeklyWindow && protectionMark(protection, primaryWeeklyWindow.id, m);
  const customSessionLabel =
    primarySessionWindow &&
    primarySessionWindow.kind !== "session" &&
    !/5h|5-hour/i.test(primarySessionWindow.label)
      ? splitWindowGroup(primarySessionWindow).shortLabel
      : null;

  const primary5hRemaining =
    primarySessionWindow !== null && sessionMark?.tone !== "unknown"
      ? remainingPercent(primarySessionWindow)
      : null;
  const primaryWeeklyRemaining =
    primaryWeeklyWindow !== null && weeklyMark?.tone !== "unknown"
      ? remainingPercent(primaryWeeklyWindow)
      : null;

  const formatResetCountdown = (window: ServerProviderUsageWindow | null): string | null => {
    if (!window?.resetsAt) return null;
    const ms = Date.parse(window.resetsAt) - now;
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return formatDuration(ms, m);
  };

  const sessionCountdown = formatResetCountdown(primarySessionWindow);
  const weeklyCountdown = formatResetCountdown(primaryWeeklyWindow);
  const sessionCompactCountdown = primarySessionWindow?.resetsAt
    ? formatCompactResetCountdown(Date.parse(primarySessionWindow.resetsAt) - now)
    : null;
  const weeklyCompactCountdown = primaryWeeklyWindow?.resetsAt
    ? formatCompactResetCountdown(Date.parse(primaryWeeklyWindow.resetsAt) - now)
    : null;
  const sessionResetProgress =
    primary5hRemaining !== null ? computeResetProgressPercent(primarySessionWindow, now) : null;
  const weeklyResetProgress =
    primaryWeeklyRemaining !== null ? computeResetProgressPercent(primaryWeeklyWindow, now) : null;
  const { session: poolSessionWindow, weekly: poolWeeklyWindow } = findSessionAndWeeklyWindows(
    currentGroup?.windows ?? [],
  );
  const poolSessionCountdown = formatResetCountdown(poolSessionWindow);
  const poolWeeklyCountdown = formatResetCountdown(poolWeeklyWindow);
  const sessionPoolLabel =
    poolSessionWindow &&
    poolSessionWindow.kind !== "session" &&
    !/5h|5-hour/i.test(poolSessionWindow.label)
      ? splitWindowGroup(poolSessionWindow).shortLabel
      : gt`5h`;

  const maxTokens =
    contextWindow?.maxTokens != null && contextWindow.maxTokens > 0
      ? contextWindow.maxTokens
      : null;
  const usedTokens = contextWindow?.usedTokens ?? 0;
  const usedPct =
    contextWindow?.usedPercentage != null
      ? Math.round(Math.max(0, Math.min(100, contextWindow.usedPercentage)))
      : maxTokens !== null
        ? Math.round(Math.max(0, Math.min(100, (usedTokens / maxTokens) * 100)))
        : 0;
  const remainingPct = Math.max(0, 100 - usedPct);
  const cacheHitRate = computeCacheHitRate(contextWindow);
  const throughputTps = computeThroughputTps(contextWindow);

  const hasContextData = contextWindow !== null && usedTokens > 0;
  const relaySummary = sub2ApiSummary(activeProvider?.usageLimits, m);
  const hasQuotaData =
    relaySummary !== null || primary5hRemaining !== null || primaryWeeklyRemaining !== null;
  const hasDualQuotaRows =
    relaySummary === null && primary5hRemaining !== null && primaryWeeklyRemaining !== null;
  const useStackedLayout = pillLayout === "stacked";
  const showContextInPill =
    hasContextData && (useStackedLayout || !hasQuotaData || maxTokens === null);
  const hasAnyResetInfo =
    relaySummary === null &&
    ((primary5hRemaining !== null &&
      (sessionCompactCountdown !== null || sessionResetProgress !== null)) ||
      (primaryWeeklyRemaining !== null &&
        (weeklyCompactCountdown !== null || weeklyResetProgress !== null)));
  if (!hasContextData && !hasQuotaData && protectionTone === "off") return null;

  const cachedTokens =
    contextWindow?.lastCachedInputTokens ?? contextWindow?.cachedInputTokens ?? 0;
  const inputTokens = contextWindow?.lastInputTokens ?? contextWindow?.inputTokens ?? 0;
  const segmentTotal = Math.max(1, maxTokens ?? usedTokens);
  const cachedSegPct = Math.min(usedPct, (Math.max(0, cachedTokens) / segmentTotal) * 100);
  const freshInSegPct = Math.min(
    Math.max(0, usedPct - cachedSegPct),
    (Math.max(0, inputTokens - Math.min(inputTokens, cachedTokens)) / segmentTotal) * 100,
  );
  const outSegPct = Math.max(0, usedPct - cachedSegPct - freshInSegPct);

  const handleRefreshCurrentAccount = () => {
    if (!canRefresh || !activeProvider || refreshingRef.current === accountKey) return;
    const targetKey = accountKey;
    refreshingRef.current = targetKey;
    setRefreshingKey(targetKey);
    setRefreshError((current) => (current?.key === targetKey ? null : current));
    void awaitRefreshWithMinimumSpin(
      refreshProviders({
        environmentId,
        input: { instanceId: selectedInstanceId, limitsOnly: true, fresh: true },
      }),
      {
        registerTimer: (timer) => {
          const timers = refreshTimersRef.current ?? new Set<ReturnType<typeof setTimeout>>();
          refreshTimersRef.current = timers;
          timers.add(timer);
          return () => {
            timers.delete(timer);
          };
        },
      },
    ).then((refreshResult) => {
      if (refreshingRef.current === targetKey) {
        refreshingRef.current = null;
      }
      setRefreshingKey((current) => (current === targetKey ? null : current));
      if (
        refreshResult.status === "rejected" ||
        (refreshResult.status === "fulfilled" && refreshResult.value._tag === "Failure")
      ) {
        setRefreshError({ key: targetKey, message: gt`Refresh failed` });
      }
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setRefreshError(null);
        if (!nextOpen) {
          setManualGroupKey(null);
        }
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={120}
        closeDelay={180}
        render={
          <button
            type="button"
            data-composer-context-prism-pill="true"
            data-composer-quota-layout={pillLayout}
            aria-label={gt`Context window and current account quota`}
            aria-description={hint}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center border border-border/70 bg-background/80 text-xs whitespace-nowrap text-muted-foreground tabular-nums outline-none transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:border-border data-popup-open:bg-accent/80 data-popup-open:text-foreground",
              useStackedLayout
                ? hasDualQuotaRows
                  ? "min-h-9 gap-1.5 rounded-xl px-2.5 py-1 @max-[28rem]/composer-footer:min-h-7 @max-[28rem]/composer-footer:rounded-full @max-[28rem]/composer-footer:px-2 @max-[28rem]/composer-footer:py-0.5 @max-[23rem]/composer-footer:px-1.5"
                  : "h-7 gap-1.5 rounded-full px-2 @max-[23rem]/composer-footer:px-1.5"
                : "h-7 gap-2 rounded-full px-2.5 @max-[30rem]/composer-footer:gap-1.5 @max-[30rem]/composer-footer:px-2 @max-[23rem]/composer-footer:px-1.5",
            )}
          />
        }
      >
        {protectionTone !== "off" && <ProtectionIcon tone={protectionTone} className="size-3.5" />}
        {relaySummary ? (
          <span
            className={cn(
              "font-semibold",
              relaySummary.remainingUsd !== undefined && relaySummary.remainingUsd <= 0
                ? "text-error-foreground"
                : "text-foreground",
            )}
          >
            {relaySummary.compact}
          </span>
        ) : hasQuotaData ? (
          useStackedLayout ? (
            <span
              data-composer-quota-stacked={hasDualQuotaRows ? "true" : "false"}
              className={cn(
                hasDualQuotaRows
                  ? cn(
                      "inline-grid items-center gap-x-1.5 gap-y-0.5 text-2xs leading-3.5",
                      hasAnyResetInfo
                        ? "grid-cols-[max-content_max-content_max-content_max-content] @max-[34rem]/composer-footer:grid-cols-[max-content_max-content_max-content] @max-[28rem]/composer-footer:grid-cols-[max-content_max-content] @max-[28rem]/composer-footer:gap-x-1 @max-[28rem]/composer-footer:gap-y-0 @max-[28rem]/composer-footer:leading-3"
                        : "grid-cols-[max-content_max-content_max-content] @max-[34rem]/composer-footer:grid-cols-[max-content_max-content] @max-[28rem]/composer-footer:gap-x-1 @max-[28rem]/composer-footer:gap-y-0 @max-[28rem]/composer-footer:leading-3",
                    )
                  : "inline-flex items-center gap-1.5 text-end",
              )}
            >
              {primary5hRemaining !== null ? (
                <>
                  <span className="max-w-12 truncate text-start text-muted-foreground">
                    {customSessionLabel ?? "5h"}
                  </span>
                  <span
                    aria-hidden="true"
                    data-quota-remaining-bar="session"
                    className={cn(
                      "relative h-1 w-9 overflow-hidden rounded-full bg-muted-foreground/20 @max-[34rem]/composer-footer:hidden",
                      sessionMark?.textClass ?? quotaToneText(primary5hRemaining),
                    )}
                  >
                    {primary5hRemaining > 0 ? (
                      <span
                        className="block h-full rounded-full bg-current"
                        style={{ width: `${Math.max(4, primary5hRemaining)}%` }}
                      />
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      "text-end font-semibold",
                      sessionMark?.textClass ?? quotaToneText(primary5hRemaining),
                    )}
                  >
                    {primary5hRemaining}%
                  </span>
                  {hasAnyResetInfo && (hasDualQuotaRows || sessionCompactCountdown !== null) ? (
                    <span
                      data-quota-reset-countdown="session"
                      className="inline-flex items-center justify-start gap-1 text-start text-3xs text-muted-foreground/85 @max-[28rem]/composer-footer:hidden"
                    >
                      {sessionCompactCountdown !== null ? (
                        <>
                          <ResetHourglass progress={sessionResetProgress} />
                          <span>{sessionCompactCountdown}</span>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </>
              ) : null}
              {primaryWeeklyRemaining !== null ? (
                <>
                  <span className="text-start text-muted-foreground">
                    <T>7d</T>
                  </span>
                  <span
                    aria-hidden="true"
                    data-quota-remaining-bar="weekly"
                    className={cn(
                      "relative h-1 w-9 overflow-hidden rounded-full bg-muted-foreground/20 @max-[34rem]/composer-footer:hidden",
                      weeklyMark?.textClass ?? quotaToneText(primaryWeeklyRemaining),
                    )}
                  >
                    {primaryWeeklyRemaining > 0 ? (
                      <span
                        className="block h-full rounded-full bg-current"
                        style={{ width: `${Math.max(4, primaryWeeklyRemaining)}%` }}
                      />
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      "text-end font-semibold",
                      weeklyMark?.textClass ?? quotaToneText(primaryWeeklyRemaining),
                    )}
                  >
                    {primaryWeeklyRemaining}%
                  </span>
                  {hasAnyResetInfo && (hasDualQuotaRows || weeklyCompactCountdown !== null) ? (
                    <span
                      data-quota-reset-countdown="weekly"
                      className="inline-flex items-center justify-start gap-1 text-start text-3xs text-muted-foreground/85 @max-[28rem]/composer-footer:hidden"
                    >
                      {weeklyCompactCountdown !== null ? (
                        <>
                          <ResetHourglass progress={weeklyResetProgress} />
                          <span>{weeklyCompactCountdown}</span>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </>
              ) : null}
            </span>
          ) : (
            <span
              data-composer-quota-inline="true"
              className="inline-flex items-center gap-2 @max-[30rem]/composer-footer:gap-1.5"
            >
              {primary5hRemaining !== null ? (
                <QuotaWindowInline
                  kind="session"
                  label={customSessionLabel ?? "5h"}
                  remaining={primary5hRemaining}
                  toneClass={sessionMark?.textClass ?? quotaToneText(primary5hRemaining)}
                  countdown={sessionCompactCountdown}
                  resetProgress={sessionResetProgress}
                />
              ) : null}
              {hasDualQuotaRows ? (
                <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border/65" />
              ) : null}
              {primaryWeeklyRemaining !== null ? (
                <QuotaWindowInline
                  kind="weekly"
                  label={<T>7d</T>}
                  remaining={primaryWeeklyRemaining}
                  toneClass={weeklyMark?.textClass ?? quotaToneText(primaryWeeklyRemaining)}
                  countdown={weeklyCompactCountdown}
                  resetProgress={weeklyResetProgress}
                />
              ) : null}
            </span>
          )
        ) : null}
        {showContextInPill && hasQuotaData ? (
          useStackedLayout ? (
            hasDualQuotaRows ? (
              <span
                aria-hidden="true"
                className="h-5 w-px shrink-0 bg-border/70 @max-[28rem]/composer-footer:hidden"
              />
            ) : (
              <span
                aria-hidden="true"
                className="text-muted-foreground/45 @max-[28rem]/composer-footer:hidden"
              >
                ·
              </span>
            )
          ) : (
            <span
              aria-hidden="true"
              className="h-3.5 w-px shrink-0 bg-border/65 @max-[26rem]/composer-footer:hidden"
            />
          )
        ) : null}
        {cacheHitRate !== null ? (
          <span
            className={cn(
              "inline-flex items-center gap-1",
              useStackedLayout
                ? "@max-[44rem]/composer-footer:hidden"
                : "@max-[50rem]/composer-footer:hidden",
            )}
          >
            {!showContextInPill && hasQuotaData ? (
              <span aria-hidden="true" className="me-0.5 text-muted-foreground/45">
                ·
              </span>
            ) : null}
            <span>
              <T>Cache</T>
            </span>
            <span className="font-medium text-foreground/90">{cacheHitRate.toFixed(1)}%</span>
            {showContextInPill ? (
              <span aria-hidden="true" className="ms-0.5 text-muted-foreground/45">
                ·
              </span>
            ) : null}
          </span>
        ) : null}
        {showContextInPill ? (
          <span
            className={cn(
              "inline-flex items-center font-medium text-foreground/90",
              useStackedLayout && hasDualQuotaRows
                ? "flex-col justify-center gap-0.5 leading-none @max-[28rem]/composer-footer:flex-row @max-[28rem]/composer-footer:gap-1"
                : "gap-1",
              hasQuotaData && protectionTone !== "off" && "@max-[18rem]/composer-footer:hidden",
            )}
          >
            <ContextRing percent={usedPct} />
            <span
              className={cn(
                "@max-[22rem]/composer-footer:hidden",
                useStackedLayout &&
                  hasDualQuotaRows &&
                  "text-3xs leading-none @max-[28rem]/composer-footer:text-xs",
              )}
            >
              {maxTokens !== null
                ? `${usedPct}%`
                : formatContextWindowTokens(usedTokens, formattingLocale)}
            </span>
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" sideOffset={8} padding="none" initialFocus={false}>
        <div
          data-composer-context-prism-card="true"
          className="flex w-[412px] max-w-[calc(100vw-2rem)] gap-3.5 p-3.5 text-xs max-[410px]:flex-col"
        >
          {/* Left column: 5h & Weekly Quota Pools */}
          <div
            data-quota-pools-panel="true"
            className="flex w-32 shrink-0 flex-col justify-between gap-2 rounded-xl border border-border/60 bg-muted/35 p-2.5 max-[410px]:hidden"
          >
            <span className="truncate text-center text-3xs font-medium tracking-wide text-muted-foreground">
              {gt`Quota pools`}
            </span>
            <div className="grid flex-1 grid-cols-2 gap-2">
              <QuotaPoolTank
                pool="session"
                mark={poolSessionWindow && protectionMark(protection, poolSessionWindow.id, m)}
                label={sessionPoolLabel}
                ariaLabel={sessionPoolLabel === gt`5h` ? gt`5h quota pool` : sessionPoolLabel}
                window={poolSessionWindow}
                countdown={poolSessionCountdown}
              />
              <QuotaPoolTank
                pool="weekly"
                mark={poolWeeklyWindow && protectionMark(protection, poolWeeklyWindow.id, m)}
                label={gt`Weekly`}
                ariaLabel={gt`Weekly quota pool`}
                window={poolWeeklyWindow}
                countdown={poolWeeklyCountdown}
              />
            </div>
          </div>

          {/* Right column: Current session & active account metrics */}
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                <T>Context window</T>
              </span>
              <div className="flex min-w-0 items-center gap-1">
                <span className="max-w-28 truncate rounded-full bg-info/15 px-2 py-0.5 text-3xs font-medium text-info-foreground">
                  {accountDisplayName}
                </span>
                {protection && (
                  <ProtectionTooltip text={hint ?? m(QUOTA_COPY.title)}>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={m(QUOTA_COPY.title)}
                      onClick={() => {
                        setOpen(false);
                        setManualGroupKey(null);
                        openQuotaProtection(
                          environmentId,
                          selectedInstanceId,
                          protection.accountKey,
                          protection.requests.length ? "requests" : "settings",
                        );
                      }}
                    >
                      <ProtectionIcon tone={protectionTone} className="size-3.5" />
                    </Button>
                  </ProtectionTooltip>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={refreshing || !canRefresh || !activeProvider}
                  aria-busy={refreshing || undefined}
                  aria-label={gt`Refresh current account quota`}
                  onClick={handleRefreshCurrentAccount}
                >
                  <RefreshIcon size="xs" refreshing={refreshing} />
                </Button>
              </div>
            </div>
            {protectionTone === "unknown" && (
              <span role="status" className="text-3xs text-muted-foreground">
                {m(QUOTA_COPY.unknown)}
              </span>
            )}
            {currentRefreshError !== null ? (
              <span role="status" className="text-3xs text-error-foreground">
                {currentRefreshError}
              </span>
            ) : null}

            <div className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-semibold text-foreground tabular-nums">
                  {maxTokens !== null ? (
                    gt`${{ used: usedPct }}% used · ${{ remaining: remainingPct }}% left`
                  ) : hasContextData ? (
                    gt`${{ tokens: formatContextWindowTokens(usedTokens, formattingLocale) }} tokens`
                  ) : (
                    <T>No context used yet</T>
                  )}
                </span>
              </div>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {maxTokens !== null
                  ? `${formatContextWindowTokens(usedTokens, formattingLocale)} / ${formatContextWindowTokens(maxTokens, formattingLocale)} tok`
                  : hasContextData
                    ? `${usedTokens.toLocaleString()} tok`
                    : gt`Waiting for first turn`}
              </span>
              <div className="mt-0.5 flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                {cachedSegPct > 0 ? (
                  <div className="h-full bg-info" style={{ width: `${cachedSegPct}%` }} />
                ) : null}
                {freshInSegPct > 0 ? (
                  <div className="h-full bg-info/60" style={{ width: `${freshInSegPct}%` }} />
                ) : null}
                {outSegPct > 0 ? (
                  <div className="h-full bg-primary/70" style={{ width: `${outSegPct}%` }} />
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-y border-border/60 py-2 text-2xs">
              <span className="text-muted-foreground">
                <T>Current model</T>
              </span>
              <span className="truncate text-right font-medium text-foreground">
                {modelDisplayName}
              </span>

              <span className="text-muted-foreground">{customSessionLabel ?? <T>5h quota</T>}</span>
              <span className="truncate text-right font-medium tabular-nums">
                {primary5hRemaining !== null ? (
                  <>
                    <span className={sessionMark?.textClass ?? quotaToneText(primary5hRemaining)}>
                      {primary5hRemaining}%
                    </span>
                    {sessionCountdown ? (
                      <span className="text-muted-foreground"> · {sessionCountdown}</span>
                    ) : null}
                  </>
                ) : (
                  <span className="text-muted-foreground">-</span>
                )}
              </span>

              <span className="text-muted-foreground">
                <T>Weekly quota</T>
              </span>
              <span className="truncate text-right font-medium tabular-nums">
                {primaryWeeklyRemaining !== null ? (
                  <>
                    <span
                      className={weeklyMark?.textClass ?? quotaToneText(primaryWeeklyRemaining)}
                    >
                      {primaryWeeklyRemaining}%
                    </span>
                    {weeklyCountdown ? (
                      <span className="text-muted-foreground"> · {weeklyCountdown}</span>
                    ) : null}
                  </>
                ) : (
                  <span className="text-muted-foreground">-</span>
                )}
              </span>

              {throughputTps !== null ? (
                <>
                  <span className="text-muted-foreground">
                    <T>Throughput</T>
                  </span>
                  <span className="truncate text-right font-medium text-foreground tabular-nums">
                    {throughputTps.toFixed(1)} tok/s
                  </span>
                </>
              ) : null}

              {cacheHitRate !== null ? (
                <>
                  <span className="text-muted-foreground">
                    <T>Cache hit</T>
                  </span>
                  <span className="truncate text-right font-medium text-foreground tabular-nums">
                    {cacheHitRate.toFixed(1)}%
                  </span>
                </>
              ) : null}
            </div>

            {relaySummary ? (
              <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 text-2xs text-foreground tabular-nums">
                {relaySummary.detail}
              </div>
            ) : null}
            {/* Active account quota breakdown (only this account's groups) */}
            {windowGroups.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {windowGroups.length > 1 || !defaultGroupKey ? (
                  <div className="flex flex-wrap gap-1">
                    {windowGroups.map((group) => {
                      const active = group.key === currentGroup?.key;
                      return (
                        <button
                          key={group.key}
                          type="button"
                          onClick={() => setManualGroupKey(group.key)}
                          className={cn(
                            "cursor-pointer rounded-full px-2 py-0.5 text-3xs font-medium transition-colors",
                            active
                              ? "bg-info/15 text-info-foreground"
                              : "bg-muted text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {group.label}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <div className="flex flex-col gap-1">
                  {currentGroup?.windows.map((window) => {
                    const mark = protectionMark(protection, window.id, m);
                    const left = mark?.tone === "unknown" ? null : remainingPercent(window);
                    const countdown = left === null ? null : formatResetCountdown(window);
                    const { shortLabel } = splitWindowGroup(window);
                    return (
                      <ProtectionTooltip key={window.id} text={mark?.text}>
                        <div className="flex items-center gap-2 text-2xs">
                          <span className="w-16 shrink-0 truncate text-muted-foreground">
                            {shortLabel}
                          </span>
                          <div className="relative h-1.5 flex-1 rounded-full bg-muted">
                            {left !== null && (
                              <div
                                className={cn(
                                  "h-full rounded-full",
                                  mark?.barClass ?? quotaToneBar(left),
                                )}
                                style={{ width: `${left}%` }}
                              />
                            )}
                            {mark && <ProtectionTick threshold={mark.threshold} />}
                          </div>
                          <span className="shrink-0 text-right tabular-nums">
                            {left === null ? (
                              "-"
                            ) : (
                              <span
                                className={cn(
                                  "font-medium",
                                  mark?.textClass ?? quotaToneText(left),
                                )}
                              >
                                {left}%
                              </span>
                            )}
                            {countdown ? (
                              <span className="text-muted-foreground"> · {countdown}</span>
                            ) : null}
                          </span>
                        </div>
                      </ProtectionTooltip>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {activeSubagentCount > 0 ? (
              <div className="flex items-center">
                <span className="rounded-md bg-muted px-2 py-0.5 text-3xs text-muted-foreground tabular-nums">
                  {gt`Subagents · ${{ count: activeSubagentCount }}`}
                </span>
              </div>
            ) : null}

            <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-2xs">
              <span className="text-muted-foreground">
                <T>Footer bar style</T>
              </span>
              <div
                role="group"
                aria-label={gt`Footer bar style`}
                className="inline-flex items-center gap-0.5 rounded-md border border-border/60 bg-background/70 p-0.5 text-3xs"
              >
                <button
                  type="button"
                  aria-pressed={pillLayout === "inline"}
                  onClick={() => setPillLayout("inline")}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                    pillLayout === "inline"
                      ? "bg-info/15 text-info-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <T>Single row</T>
                </button>
                <button
                  type="button"
                  aria-pressed={pillLayout === "stacked"}
                  onClick={() => setPillLayout("stacked")}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                    pillLayout === "stacked"
                      ? "bg-info/15 text-info-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <T>Two rows</T>
                </button>
              </div>
            </div>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});

export const ComposerContextBottomBar = memo(function ComposerContextBottomBar(props: {
  readonly contextWindow: ContextWindowSnapshot | null;
}) {
  const { contextWindow } = props;
  const gt = useGT();
  const [pillLayout] = useComposerQuotaPillLayout();

  if (pillLayout !== "inline" || contextWindow === null) return null;
  const usedTokens = Math.max(0, contextWindow.usedTokens);
  const maxTokens =
    contextWindow.maxTokens != null && contextWindow.maxTokens > 0 ? contextWindow.maxTokens : null;
  if (usedTokens <= 0 || maxTokens === null) return null;

  const usedPct = Math.min(100, Math.max(0, Math.round((usedTokens / maxTokens) * 100)));
  const fillPct = usedPct > 0 ? Math.max(1.5, usedPct) : 0;
  const label = gt`Current context: ${{ used: usedPct }}%`;

  return (
    <div className="pointer-events-none absolute inset-x-px bottom-px z-20 flex h-4 items-end overflow-hidden rounded-b-2xl">
      <Tooltip trackCursorAxis="x" disableHoverablePopup>
        <TooltipTrigger
          delay={50}
          closeDelay={0}
          render={
            <div
              role="progressbar"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={usedPct}
              data-composer-context-bottom-bar="true"
              className="pointer-events-auto flex h-2 w-full items-end"
            />
          }
        >
          <div className="h-[3px] w-full bg-muted-foreground/10">
            <div
              className={cn(
                "h-full transition-[width,background-color] duration-300",
                usedPct < 100 && "rounded-r-full",
                contextBottomBarToneClass(usedPct),
              )}
              style={{ width: `${fillPct}%` }}
            />
          </div>
        </TooltipTrigger>
        <TooltipPopup side="top" align="center" sideOffset={6} instantPosition>
          {label}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
});
