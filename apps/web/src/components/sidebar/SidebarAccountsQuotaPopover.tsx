import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ClockIcon,
  EyeIcon,
  EyeOffIcon,
  GaugeIcon,
  LayoutGridIcon,
  ListIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
} from "lucide-react";
import { memo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

interface QuotaAccountEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly displayName: string;
  readonly email: string | null;
  readonly planLabel: string | null;
  readonly topModels: ReadonlyArray<string>;
  readonly primaryScore: number;
}

type DriverFilter = "all" | "antigravity" | "codex";
type ViewMode = "cards" | "list";

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return email;
  if (local.length <= 2) return `${local[0] ?? "*"}***@${domain}`;
  if (local.length <= 4) return `${local.slice(0, 1)}***${local.slice(-1)}@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-2)}@${domain}`;
}

function windowDotClass(window: ServerProviderUsageWindow, index: number): string {
  const lower = window.label.toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt")) return "bg-warning";
  if (lower.includes("gemini")) return "bg-info";
  return index % 2 === 0 ? "bg-info" : "bg-warning";
}

function percentTextClass(remaining: number): string {
  if (remaining <= 15) return "text-error-foreground";
  if (remaining <= 30) return "text-warning-foreground";
  return "text-success-foreground";
}

function barFillClass(remaining: number): string {
  if (remaining <= 15) return "bg-error";
  if (remaining <= 30) return "bg-warning";
  return "bg-success";
}

function compactWindowLabel(window: ServerProviderUsageWindow): string {
  return window.label
    .replace(/\bModels?\b/gi, "")
    .replace(/\band\b/gi, "/")
    .replace(/\s*·\s*/g, " ")
    .replace(/\b5-hour\b/gi, "5H")
    .replace(/\s+/g, " ")
    .trim();
}

function computePrimaryScore(provider: ServerProvider): number {
  const windows = provider.usageLimits?.windows ?? [];
  if (windows.length === 0) return -1;
  const sessionWindows = windows.filter(
    (window) => window.kind === "session" || /5h|5-hour/i.test(window.label),
  );
  const targets = sessionWindows.length > 0 ? sessionWindows : windows;
  const sum = targets.reduce((total, window) => total + remainingPercent(window), 0);
  return sum / targets.length;
}

function pickRepresentativeModels(provider: ServerProvider): ReadonlyArray<string> {
  const names: string[] = [];
  for (const model of provider.models) {
    const clean = model.name.trim();
    if (!clean || names.includes(clean)) continue;
    names.push(clean);
    if (names.length >= 3) break;
  }
  return names;
}

function formatCheckedAgo(
  checkedAt: string | undefined,
  now: number,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  if (!checkedAt) return gt`Not checked yet`;
  const elapsed = now - Date.parse(checkedAt);
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return gt`Just now`;
  return gt`${{ duration: formatDuration(elapsed, m) }} ago`;
}

function QuotaWindowTile(props: {
  readonly window: ServerProviderUsageWindow;
  readonly index: number;
  readonly now: number;
}) {
  const { window, index, now } = props;
  const m = useMessages();
  const left = remainingPercent(window);
  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const countdown =
    Number.isFinite(resetsAtMs) && resetsAtMs > now ? formatDuration(resetsAtMs - now, m) : null;

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
      {/* Row 1: full model / quota window name */}
      <div className="flex min-w-0 items-center gap-1.5 text-2xs">
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", windowDotClass(window, index))}
        />
        <span className="min-w-0 flex-1 truncate font-semibold text-foreground">
          {compactWindowLabel(window)}
        </span>
      </div>
      {/* Row 2: reset countdown on the left, remaining percentage on the right */}
      <div className="flex items-center justify-between gap-2 text-2xs tabular-nums">
        <span className="inline-flex min-w-0 items-center gap-1 truncate text-3xs text-muted-foreground">
          {countdown ? (
            <>
              <ClockIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-75" />
              <span className="truncate">{countdown}</span>
            </>
          ) : (
            <span>
              <T>Reset</T>
            </span>
          )}
        </span>
        <span className={cn("shrink-0 font-semibold", percentTextClass(left))}>{left}%</span>
      </div>
      {/* Row 3: progress bar */}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-[width] duration-200", barFillClass(left))}
          style={{ width: `${left}%` }}
        />
      </div>
    </div>
  );
}

export const SidebarAccountsQuotaPopover = memo(function SidebarAccountsQuotaPopover() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [driverFilter, setDriverFilter] = useState<DriverFilter>("all");
  const [sortByRemaining, setSortByRemaining] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("cards");
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);

  const triggerRefreshAll = () => {
    const connectedIds: EnvironmentId[] = [];
    for (const [environmentId, presentation] of presentations) {
      if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
        connectedIds.push(environmentId);
      }
    }
    if (connectedIds.length === 0) return;
    setRefreshingAll(true);
    void Promise.allSettled(
      connectedIds.map((environmentId) =>
        refreshProviders({
          environmentId,
          input: { limitsOnly: true, fresh: true },
        }),
      ),
    ).then(() => {
      setRefreshingAll(false);
    });
  };

  const triggerRefreshOne = (
    key: string,
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
  ) => {
    if (refreshingKey !== null) return;
    setRefreshingKey(key);
    void refreshProviders({
      environmentId,
      input: { instanceId, limitsOnly: true, fresh: true },
    }).then(() => {
      setRefreshingKey(null);
    });
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      triggerRefreshAll();
    }
  };

  const handleOpenProvidersSettings = () => {
    setOpen(false);
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/settings/providers" });
  };

  const allEntries: QuotaAccountEntry[] = [];
  for (const [environmentId, presentation] of presentations) {
    const providers = presentation.serverConfig?.providers ?? [];
    for (const provider of providers) {
      if (!provider.enabled) continue;
      const isPrimaryQuotaDriver =
        provider.driver === "antigravity" ||
        provider.driver === "codex" ||
        (provider.usageLimits !== undefined && provider.usageLimits.windows.length > 0);
      if (!isPrimaryQuotaDriver) continue;
      const driverLabel = providerClients.get(provider.driver)?.label ?? String(provider.driver);
      const displayName = provider.displayName?.trim() || driverLabel;
      const email = provider.auth.email?.trim() || null;
      const planLabel = provider.auth.label?.trim() || provider.auth.type?.trim() || null;
      allEntries.push({
        key: `${environmentId}:${provider.instanceId}`,
        environmentId,
        provider,
        displayName,
        email,
        planLabel,
        topModels: pickRepresentativeModels(provider),
        primaryScore: computePrimaryScore(provider),
      });
    }
  }

  const antigravityCount = allEntries.filter(
    (entry) => entry.provider.driver === "antigravity",
  ).length;
  const codexCount = allEntries.filter((entry) => entry.provider.driver === "codex").length;

  const query = search.trim().toLowerCase();
  const filteredEntries = allEntries.filter((entry) => {
    if (driverFilter === "antigravity" && entry.provider.driver !== "antigravity") return false;
    if (driverFilter === "codex" && entry.provider.driver !== "codex") return false;
    if (!query) return true;
    const driverLabel =
      providerClients.get(entry.provider.driver)?.label ?? String(entry.provider.driver);
    return (
      entry.displayName.toLowerCase().includes(query) ||
      (entry.email?.toLowerCase().includes(query) ?? false) ||
      driverLabel.toLowerCase().includes(query) ||
      String(entry.provider.instanceId).toLowerCase().includes(query)
    );
  });

  const sortedEntries = sortByRemaining
    ? [...filteredEntries].sort((left, right) => right.primaryScore - left.primaryScore)
    : filteredEntries;

  return (
    <SidebarMenuItem className="ms-auto shrink-0">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  data-sidebar-accounts-quota-trigger="true"
                  aria-label={gt`Account quota overview`}
                  size="icon"
                />
              }
            />
          }
          label={gt`Account quota overview`}
        >
          <GaugeIcon aria-hidden="true" />
        </SharedTooltipTrigger>

        <PopoverPopup side="top" align="end" sideOffset={10} padding="none">
          <div
            data-sidebar-accounts-quota-popover="true"
            className="flex max-h-[min(78vh,640px)] w-[680px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden"
          >
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    <T>Accounts & quota overview</T>
                  </span>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-2xs font-semibold text-muted-foreground tabular-nums">
                    {allEntries.length}
                  </span>
                </div>
                <span className="text-xs text-muted-foreground">
                  <T>Live 5h and weekly remaining quotas across your connected accounts</T>
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={refreshingAll}
                  onClick={triggerRefreshAll}
                >
                  <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                  <span>{refreshingAll ? <T>Refreshing…</T> : <T>Refresh all</T>}</span>
                </Button>
                <Button size="xs" variant="default" onClick={handleOpenProvidersSettings}>
                  <PlusIcon aria-hidden="true" className="size-3.5" />
                  <span>
                    <T>Manage accounts</T>
                  </span>
                </Button>
              </div>
            </div>

            {/* Filter & controls bar */}
            <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-muted/25 px-4 py-2">
              <div className="relative min-w-44 flex-1">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={gt`Search account name or email`}
                  className="h-7 w-full rounded-md border border-border/70 bg-background/80 pr-2.5 pl-8 text-xs text-foreground outline-none placeholder:text-muted-foreground/75 focus:border-ring focus:ring-1 focus:ring-inset focus:ring-ring"
                />
              </div>

              <div className="flex items-center gap-1 rounded-md border border-border/60 bg-background/70 p-0.5 text-2xs">
                <button
                  type="button"
                  onClick={() => setDriverFilter("all")}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                    driverFilter === "all"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {gt`All ${{ count: allEntries.length }}`}
                </button>
                {antigravityCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => setDriverFilter("antigravity")}
                    className={cn(
                      "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                      driverFilter === "antigravity"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {`Antigravity ${antigravityCount}`}
                  </button>
                ) : null}
                {codexCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => setDriverFilter("codex")}
                    className={cn(
                      "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                      driverFilter === "codex"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {`Codex ${codexCount}`}
                  </button>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => setSortByRemaining((current) => !current)}
                className={cn(
                  "h-7 cursor-pointer rounded-md border px-2 text-2xs font-medium transition-colors",
                  sortByRemaining
                    ? "border-info/40 bg-info/15 text-info-foreground"
                    : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Most remaining first</T>
              </button>

              <button
                type="button"
                onClick={() => setShowEmail((current) => !current)}
                className={cn(
                  "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-2xs font-medium transition-colors",
                  showEmail
                    ? "border-info/40 bg-info/15 text-info-foreground"
                    : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground",
                )}
              >
                {showEmail ? (
                  <EyeIcon aria-hidden="true" className="size-3" />
                ) : (
                  <EyeOffIcon aria-hidden="true" className="size-3" />
                )}
                <span>{showEmail ? <T>Hide email</T> : <T>Show email</T>}</span>
              </button>

              <div className="flex items-center gap-0.5 rounded-md border border-border/60 bg-background/70 p-0.5">
                <button
                  type="button"
                  aria-label={gt`Card view`}
                  onClick={() => setViewMode("cards")}
                  className={cn(
                    "grid size-6 cursor-pointer place-items-center rounded transition-colors",
                    viewMode === "cards"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <LayoutGridIcon aria-hidden="true" className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={gt`List view`}
                  onClick={() => setViewMode("list")}
                  className={cn(
                    "grid size-6 cursor-pointer place-items-center rounded transition-colors",
                    viewMode === "list"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <ListIcon aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            </div>

            {/* Accounts grid / list */}
            <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
              {sortedEntries.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
                  <span className="text-sm font-medium text-foreground">
                    <T>No matching accounts</T>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <T>
                      Enable Antigravity or Codex accounts in Provider settings to see quotas here.
                    </T>
                  </span>
                </div>
              ) : (
                <div
                  className={cn(
                    "grid gap-3",
                    viewMode === "cards" ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
                  )}
                >
                  {sortedEntries.map((entry) => {
                    const { provider } = entry;
                    const driverLabel =
                      providerClients.get(provider.driver)?.label ?? String(provider.driver);
                    const windows = provider.usageLimits?.windows ?? [];
                    const notice = provider.usageLimits
                      ? limitsNotice(provider.usageLimits, m)
                      : null;
                    const isRefreshingThis = refreshingAll || refreshingKey === entry.key;
                    const emailDisplay = entry.email
                      ? showEmail
                        ? entry.email
                        : maskEmail(entry.email)
                      : null;

                    return (
                      <div
                        key={entry.key}
                        className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-muted/25 p-3"
                      >
                        {/* Card header */}
                        <div className="flex items-start gap-2.5">
                          <ProviderInstanceIcon
                            driverKind={provider.driver}
                            displayName={entry.displayName}
                            accentColor={provider.accentColor}
                            showBadge={Boolean(provider.displayName)}
                            indicatorBackground="var(--popover)"
                            className="mt-0.5 size-7 shrink-0"
                            iconClassName="size-4 text-foreground/85"
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-semibold text-foreground">
                                {entry.displayName}
                              </span>
                              <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-border/60">
                                {driverLabel}
                              </span>
                            </div>
                            {emailDisplay ? (
                              <span className="truncate text-2xs text-muted-foreground">
                                {emailDisplay}
                              </span>
                            ) : null}
                            <div className="flex flex-wrap items-center gap-1">
                              {entry.planLabel ? (
                                <span className="rounded bg-info/15 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
                                  {entry.planLabel}
                                </span>
                              ) : null}
                              {entry.topModels.slice(0, 2).map((modelName) => (
                                <span
                                  key={modelName}
                                  className="max-w-28 truncate rounded bg-background/70 px-1.5 py-0.5 text-3xs text-muted-foreground ring-1 ring-border/50"
                                >
                                  {modelName}
                                </span>
                              ))}
                            </div>
                          </div>
                        </div>

                        {/* Quota windows 2x2 grid */}
                        {windows.length > 0 ? (
                          <div
                            className={cn(
                              "grid gap-1.5",
                              windows.length === 1 ? "grid-cols-1" : "grid-cols-2",
                            )}
                          >
                            {windows.map((window, index) => (
                              <QuotaWindowTile
                                key={window.id}
                                window={window}
                                index={index}
                                now={now}
                              />
                            ))}
                          </div>
                        ) : (
                          <div className="rounded-lg border border-dashed border-border/60 px-2.5 py-2 text-2xs text-muted-foreground">
                            {notice ?? <T>Quota data unavailable. Click refresh to check.</T>}
                          </div>
                        )}

                        {/* Card footer */}
                        <div className="flex items-center justify-between gap-2 pt-0.5 text-2xs text-muted-foreground">
                          <span className="truncate">
                            {formatCheckedAgo(provider.usageLimits?.checkedAt, now, gt, m)}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={isRefreshingThis}
                              aria-label={gt`Refresh ${{ account: entry.displayName }}`}
                              onClick={() =>
                                triggerRefreshOne(
                                  entry.key,
                                  entry.environmentId,
                                  provider.instanceId,
                                )
                              }
                            >
                              <RefreshCwIcon
                                aria-hidden="true"
                                className={cn("size-3.5", isRefreshingThis && "opacity-50")}
                              />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Configure ${{ account: entry.displayName }}`}
                              onClick={handleOpenProvidersSettings}
                            >
                              <SettingsIcon aria-hidden="true" className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
