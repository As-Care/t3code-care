import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { memo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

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

function quotaToneText(remaining: number): string {
  if (remaining <= 15) return "text-error-foreground";
  if (remaining <= 30) return "text-warning-foreground";
  return "text-success-foreground";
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

/**
 * Obsidian-Prism inspired compact status pill + context vial popover.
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

  const [open, setOpen] = useState(false);
  const [manualGroupKey, setManualGroupKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const activeProvider = providers.find((provider) => provider.instanceId === selectedInstanceId);
  const activeModelObj = activeProvider?.models.find((model) => model.slug === selectedModel);
  const modelDisplayName = activeModelObj?.name ?? selectedModel;
  const accountDisplayName =
    activeProvider?.displayName?.trim() ||
    (activeProvider
      ? (providerClients.get(activeProvider.driver)?.label ?? String(activeProvider.driver))
      : String(selectedInstanceId));

  const windowGroups = groupProviderWindows(activeProvider, gt`Quota`);
  const defaultGroupKey = selectActiveGroupKey(windowGroups, selectedModel);
  const currentGroup =
    windowGroups.find((group) => group.key === manualGroupKey) ??
    windowGroups.find((group) => group.key === defaultGroupKey) ??
    windowGroups[0] ??
    null;

  const activeModelGroup =
    windowGroups.find((group) => group.key === defaultGroupKey) ?? windowGroups[0] ?? null;
  const { session: primarySessionWindow, weekly: primaryWeeklyWindow } =
    findSessionAndWeeklyWindows(activeModelGroup?.windows ?? []);

  const primary5hRemaining =
    primarySessionWindow !== null ? remainingPercent(primarySessionWindow) : null;
  const primaryWeeklyRemaining =
    primaryWeeklyWindow !== null ? remainingPercent(primaryWeeklyWindow) : null;

  const formatResetCountdown = (window: ServerProviderUsageWindow | null): string | null => {
    if (!window?.resetsAt) return null;
    const ms = Date.parse(window.resetsAt) - now;
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return formatDuration(ms, m);
  };

  const sessionCountdown = formatResetCountdown(primarySessionWindow);
  const weeklyCountdown = formatResetCountdown(primaryWeeklyWindow);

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
  const hasQuotaData = primary5hRemaining !== null || primaryWeeklyRemaining !== null;
  if (!hasContextData && !hasQuotaData) return null;

  const vialFillPct = Math.max(usedPct > 0 ? 6 : 0, Math.min(100, usedPct));
  const vialGradient =
    usedPct >= 90
      ? "linear-gradient(180deg, rgba(248,113,113,0.92) 0%, rgba(220,38,38,0.96) 100%)"
      : usedPct >= 70
        ? "linear-gradient(180deg, rgba(251,191,36,0.92) 0%, rgba(217,119,6,0.96) 100%)"
        : "linear-gradient(180deg, rgba(96,165,250,0.92) 0%, rgba(37,99,235,0.96) 100%)";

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
    if (refreshing) return;
    setRefreshing(true);
    void refreshProviders({
      environmentId,
      input: { instanceId: selectedInstanceId, limitsOnly: true, fresh: true },
    }).then(() => {
      setRefreshing(false);
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setManualGroupKey(null);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-composer-context-prism-pill="true"
            aria-label={gt`Context window and current account quota`}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-background/80 px-2.5 text-xs text-muted-foreground tabular-nums outline-none transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:border-border data-popup-open:bg-accent/80 data-popup-open:text-foreground"
          />
        }
      >
        {primary5hRemaining !== null ? (
          <span className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">5h</span>
            <span className={cn("font-semibold", quotaToneText(primary5hRemaining))}>
              {primary5hRemaining}%
            </span>
          </span>
        ) : null}
        {primary5hRemaining !== null && primaryWeeklyRemaining !== null ? (
          <span aria-hidden="true" className="text-muted-foreground/45">
            ·
          </span>
        ) : null}
        {primaryWeeklyRemaining !== null ? (
          <span className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">
              <T>7d</T>
            </span>
            <span className={cn("font-semibold", quotaToneText(primaryWeeklyRemaining))}>
              {primaryWeeklyRemaining}%
            </span>
          </span>
        ) : null}
        {(primary5hRemaining !== null || primaryWeeklyRemaining !== null) &&
        cacheHitRate !== null ? (
          <span aria-hidden="true" className="text-muted-foreground/45">
            ·
          </span>
        ) : null}
        {cacheHitRate !== null ? (
          <span className="inline-flex items-center gap-1">
            <span>
              <T>Cache</T>
            </span>
            <span className="font-medium text-foreground/90">{cacheHitRate.toFixed(1)}%</span>
          </span>
        ) : null}
        {(primary5hRemaining !== null ||
          primaryWeeklyRemaining !== null ||
          cacheHitRate !== null) &&
        hasContextData ? (
          <span aria-hidden="true" className="text-muted-foreground/45">
            ·
          </span>
        ) : null}
        {hasContextData ? (
          <span className="inline-flex items-center gap-1 font-medium text-foreground/90">
            <ContextRing percent={usedPct} />
            <span>
              {maxTokens !== null
                ? `${usedPct}%`
                : formatContextWindowTokens(usedTokens, formattingLocale)}
            </span>
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" sideOffset={10} padding="none">
        <div
          data-composer-context-prism-card="true"
          className="flex w-[372px] max-w-[calc(100vw-2rem)] gap-3.5 p-3.5 text-xs"
        >
          {/* Left column: Context Vial */}
          <div className="flex w-20 shrink-0 flex-col items-center justify-between rounded-xl border border-border/60 bg-muted/35 px-2 py-2.5">
            <div className="flex w-full items-baseline justify-between">
              <span className="text-3xs font-medium tracking-wide text-muted-foreground">CTX</span>
              <span className="text-xs font-semibold text-foreground tabular-nums">
                {maxTokens !== null ? `${usedPct}%` : "-"}
              </span>
            </div>

            <div className="my-2 flex items-center gap-1.5">
              <div className="relative h-32 w-8 overflow-hidden rounded-full border border-border/80 bg-background/80 shadow-inner">
                <div
                  className="absolute inset-x-0.5 bottom-0.5 rounded-b-full transition-[height] duration-300"
                  style={{
                    height: `calc(${vialFillPct}% - 4px)`,
                    background: vialGradient,
                  }}
                >
                  {vialFillPct > 4 ? (
                    <div className="h-1 w-full rounded-full bg-background/40" />
                  ) : null}
                </div>
                <div className="pointer-events-none absolute inset-y-2 left-1.5 w-1 rounded-full bg-background/25" />
              </div>
              <div className="flex h-32 flex-col justify-between py-2 text-3xs text-muted-foreground/80 tabular-nums">
                <span>
                  {maxTokens !== null
                    ? formatContextWindowTokens(Math.round(maxTokens * 0.75), formattingLocale)
                    : "75%"}
                </span>
                <span>
                  {maxTokens !== null
                    ? formatContextWindowTokens(Math.round(maxTokens * 0.5), formattingLocale)
                    : "50%"}
                </span>
                <span>
                  {maxTokens !== null
                    ? formatContextWindowTokens(Math.round(maxTokens * 0.25), formattingLocale)
                    : "25%"}
                </span>
              </div>
            </div>

            <span className="truncate text-3xs text-muted-foreground tabular-nums">
              {throughputTps !== null
                ? `${throughputTps.toFixed(1)} tok/s`
                : formatContextWindowTokens(usedTokens, formattingLocale)}
            </span>
          </div>

          {/* Right column: Current session & active account metrics */}
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                <T>Context window</T>
              </span>
              <div className="flex items-center gap-1">
                <span className="max-w-28 truncate rounded-full bg-info/15 px-2 py-0.5 text-3xs font-medium text-info-foreground">
                  {accountDisplayName}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={refreshing}
                  aria-label={gt`Refresh current account quota`}
                  onClick={handleRefreshCurrentAccount}
                >
                  <RefreshCwIcon
                    aria-hidden="true"
                    className={cn("size-3", refreshing && "opacity-50")}
                  />
                </Button>
              </div>
            </div>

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

              <span className="text-muted-foreground">
                <T>5h quota</T>
              </span>
              <span className="truncate text-right font-medium tabular-nums">
                {primary5hRemaining !== null ? (
                  <>
                    <span className={quotaToneText(primary5hRemaining)}>{primary5hRemaining}%</span>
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
                    <span className={quotaToneText(primaryWeeklyRemaining)}>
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

            {/* Active account quota breakdown (only this account's groups) */}
            {windowGroups.length > 0 && currentGroup !== null ? (
              <div className="flex flex-col gap-1.5">
                {windowGroups.length > 1 ? (
                  <div className="flex flex-wrap gap-1">
                    {windowGroups.map((group) => {
                      const active = group.key === currentGroup.key;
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
                  {currentGroup.windows.map((window) => {
                    const left = remainingPercent(window);
                    const countdown = formatResetCountdown(window);
                    const { shortLabel } = splitWindowGroup(window);
                    return (
                      <div key={window.id} className="flex items-center gap-2 text-2xs">
                        <span className="w-16 shrink-0 truncate text-muted-foreground">
                          {shortLabel}
                        </span>
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn("h-full rounded-full", quotaToneBar(left))}
                            style={{ width: `${left}%` }}
                          />
                        </div>
                        <span className="shrink-0 text-right tabular-nums">
                          <span className={cn("font-medium", quotaToneText(left))}>{left}%</span>
                          {countdown ? (
                            <span className="text-muted-foreground"> · {countdown}</span>
                          ) : null}
                        </span>
                      </div>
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
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
