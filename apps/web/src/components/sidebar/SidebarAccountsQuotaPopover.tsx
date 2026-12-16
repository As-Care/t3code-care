import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { QUOTA_COPY, quotaTone } from "@t3tools/client-runtime/state/quotaProtection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ClockIcon,
  EyeIcon,
  EyeOffIcon,
  GaugeIcon,
  LayoutGridIcon,
  ListIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { memo, use, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { draftModelSelectionApplies, threadHasStarted } from "../../lib/chatThreadActions";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveLockedProvider, resolveComposerProviderSelection } from "../ChatView.logic";
import { ProviderInstanceIcon, resolveProviderIconDriverKind } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

import { openQuotaProtection } from "../usage/QuotaProtectionDialog";
import {
  ProtectionIcon,
  ProtectionTooltip,
  ProtectionTick,
  protectionHint,
  protectionMark,
} from "../usage/QuotaProtectionIndicator";

export interface AccountsQuotaDialogTarget {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
}

interface AccountsQuotaDialogState {
  readonly open: boolean;
  readonly openSeq: number;
  readonly target: AccountsQuotaDialogTarget | null;
  readonly ownerWindow: Window | null;
  readonly refreshingAll: boolean;
  readonly refreshes: ReadonlyMap<string, Promise<unknown>>;
}

const useAccountsQuotaDialogStore = create<AccountsQuotaDialogState>(() => ({
  open: false,
  openSeq: 0,
  target: null,
  ownerWindow: null,
  refreshingAll: false,
  refreshes: new Map(),
}));

export function openAccountsQuotaDialog(options?: {
  readonly target?: AccountsQuotaDialogTarget | null;
  readonly ownerWindow?: Window | null;
}): void {
  const ownerWindow = options?.ownerWindow ?? (typeof window !== "undefined" ? window : null);
  useAccountsQuotaDialogStore.setState((state) => ({
    open: true,
    openSeq: state.openSeq + 1,
    target: options?.target ?? null,
    ownerWindow,
  }));
}

function closeAccountsQuotaDialog(): void {
  useAccountsQuotaDialogStore.setState((state) =>
    state.open ? { open: false, target: null } : state,
  );
}

interface QuotaAccountEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly connected: boolean;
  readonly displayName: string;
  readonly email: string | null;
  readonly planLabel: string | null;
  readonly topModels: ReadonlyArray<string>;
  readonly primaryScore: number;
}

interface QuotaSummaryWindow {
  readonly id: string;
  readonly periodLabel: string;
  readonly remaining: number;
}

interface QuotaSummaryBucket {
  readonly key: string;
  readonly groupLabel: string | null;
  readonly dotClass: string;
  readonly windows: ReadonlyArray<QuotaSummaryWindow>;
}

type DriverFilter = "all" | "antigravity" | "codex" | "claudeAgent" | "sub2api";
type ViewMode = "cards" | "list";

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return email;
  if (local.length <= 2) return `${local[0] ?? "*"}***@${domain}`;
  if (local.length <= 4) return `${local.slice(0, 1)}***${local.slice(-1)}@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-2)}@${domain}`;
}

const CODEX_COMPACT_PLAN_LABELS: Record<string, string> = {
  "ChatGPT Plus Subscription": "GPT Plus",
  "ChatGPT Pro 100 Subscription": "GPT 100Pro",
  "ChatGPT Pro 200 Subscription": "GPT 200Pro",
  "ChatGPT Pro 500 Subscription": "GPT 500Pro",
  "ChatGPT Go Subscription": "GPT Go",
  "ChatGPT Free Subscription": "GPT Free",
  "ChatGPT Business Premium Subscription": "GPT Business Premium",
  "ChatGPT Business Subscription": "GPT Business",
  "ChatGPT Enterprise Subscription": "GPT Enterprise",
  "ChatGPT Edu Subscription": "GPT Edu",
  "ChatGPT Subscription": "GPT",
  ChatGPT: "GPT",
  chatgpt: "GPT",
};

function formatCompactPlanLabel(
  driver: ServerProvider["driver"],
  rawPlanLabel: string | null,
): string | null {
  if (!rawPlanLabel) return null;
  if (driver !== "codex") return rawPlanLabel;
  const mapped = CODEX_COMPACT_PLAN_LABELS[rawPlanLabel];
  if (mapped) return mapped;
  const proMatch = /^ChatGPT Pro (\d+)\s+Subscription$/i.exec(rawPlanLabel);
  // oxlint-disable-next-line t3code/no-untranslated-copy -- product plan tier name
  if (proMatch?.[1]) return `GPT ${proMatch[1]}Pro`;
  const genericMatch = /^ChatGPT(?:\s+(.+?))?(?:\s+Subscription)?$/i.exec(rawPlanLabel);
  if (genericMatch) {
    const tier = genericMatch[1]?.trim();
    return tier ? `GPT ${tier}` : "GPT";
  }
  return rawPlanLabel;
}

function windowDotClass(
  window: ServerProviderUsageWindow,
  index: number,
  driver?: ServerProvider["driver"],
): string {
  if (driver === "codex") return "bg-info";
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

function compactWindowLabel(
  window: ServerProviderUsageWindow,
  driver?: ServerProvider["driver"],
): string {
  const cleaned = window.label
    .replace(/\bModels?\b/gi, "")
    .replace(/\band\b/gi, "/")
    .replace(/\s*·\s*/g, " ")
    .replace(/\b5-hour\b/gi, "5H")
    .replace(/\s+/g, " ")
    .trim();
  if (
    driver === "codex" &&
    !window.id.startsWith("sub2api:") &&
    cleaned &&
    !/^gpt\b/i.test(cleaned)
  ) {
    return `GPT ${cleaned}`;
  }
  return cleaned;
}

function compactBucketGroupLabel(rawGroup: string): string {
  return rawGroup
    .replace(/\bModels?\b/gi, "")
    .replace(/\s+and\s+/gi, "/")
    .replace(/\s+&\s+/gi, "/")
    .replace(/\s+/g, " ")
    .trim();
}

function formatCodexSummaryPeriodLabel(window: ServerProviderUsageWindow): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- server-authored Codex quota window label
  if (window.kind === "session" || /5h|5-hour|session/i.test(window.label)) return "Session";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- server-authored Codex quota window label
  if (window.kind === "weekly" || /week|7d/i.test(window.label)) return "Weekly";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- server-authored Codex quota window label
  if (window.kind === "monthly" || /month/i.test(window.label)) return "Monthly";
  return window.label.trim();
}

function formatSummaryPeriodLabel(
  window: ServerProviderUsageWindow,
  rawPeriod: string,
  gt: ReturnType<typeof useGT>,
): string {
  if (window.kind === "session" || /5h|5-hour/i.test(window.label)) return "5h";
  if (window.kind === "weekly" || /week|7d/i.test(window.label)) return gt`7d`;
  if (window.kind === "monthly" || /month/i.test(window.label)) return gt`Monthly`;
  return rawPeriod
    .replace(/\bModels?\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeQuotaBuckets(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  driver: ServerProvider["driver"],
  gt: ReturnType<typeof useGT>,
): ReadonlyArray<QuotaSummaryBucket> {
  if (windows.length === 0) return [];
  if (driver === "codex" && !windows.some((window) => window.id.startsWith("sub2api:"))) {
    return [
      {
        key: "gpt",
        groupLabel: "GPT",
        dotClass: "bg-info",
        windows: windows.map((window) => ({
          id: window.id,
          periodLabel: formatCodexSummaryPeriodLabel(window),
          remaining: remainingPercent(window),
        })),
      },
    ];
  }
  const hasGroups = windows.some((window) => window.label.includes("·"));
  if (!hasGroups) {
    return [
      {
        key: "default",
        groupLabel: null,
        dotClass: "bg-info",
        windows: windows.map((window) => ({
          id: window.id,
          periodLabel: formatSummaryPeriodLabel(window, window.label, gt),
          remaining: remainingPercent(window),
        })),
      },
    ];
  }

  const buckets = new Map<string, { dotClass: string; windows: QuotaSummaryWindow[] }>();
  for (const [index, window] of windows.entries()) {
    const parts = window.label.split("·").map((part) => part.trim());
    const rawGroup = parts.length >= 2 && parts[0] ? parts[0] : window.label;
    const rawPeriod = parts.length >= 2 ? parts.slice(1).join(" ") : window.label;
    const groupLabel = compactBucketGroupLabel(rawGroup);
    const item: QuotaSummaryWindow = {
      id: window.id,
      periodLabel: formatSummaryPeriodLabel(window, rawPeriod, gt),
      remaining: remainingPercent(window),
    };
    const existing = buckets.get(groupLabel);
    if (existing) {
      existing.windows.push(item);
    } else {
      buckets.set(groupLabel, {
        dotClass: windowDotClass(window, index),
        windows: [item],
      });
    }
  }

  return Array.from(buckets, ([groupLabel, value]) => ({
    key: groupLabel.toLowerCase(),
    groupLabel,
    dotClass: value.dotClass,
    windows: value.windows,
  }));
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

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("local");

function useActiveRouteAccountTarget(
  presentations: ReadonlyMap<
    EnvironmentId,
    { readonly serverConfig: { readonly providers: ReadonlyArray<ServerProvider> } | null }
  >,
): AccountsQuotaDialogTarget | null {
  const routeTarget = useThreadRouteTarget();
  const serverThread = useQuietThreadShell(
    routeTarget?.kind === "server" ? routeTarget.threadRef : null,
  );
  const draftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const composerDraftTarget =
    routeTarget?.kind === "server"
      ? routeTarget.threadRef
      : routeTarget?.kind === "draft"
        ? routeTarget.draftId
        : null;
  const composerDraft = useComposerDraftStore((store) =>
    composerDraftTarget ? store.getComposerDraft(composerDraftTarget) : null,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const activeEnvironmentId =
    routeTarget?.kind === "server"
      ? (serverThread?.environmentId ?? routeTarget.threadRef.environmentId)
      : routeTarget?.kind === "draft"
        ? (draftThread?.environmentId ?? null)
        : null;
  const activeProjectId = serverThread?.projectId ?? draftThread?.projectId ?? null;
  const activeProject = useProject(
    activeEnvironmentId && activeProjectId
      ? scopeProjectRef(activeEnvironmentId, activeProjectId)
      : null,
  );
  const settings = useEnvironmentSettings(
    activeEnvironmentId ?? primaryEnvironmentId ?? FALLBACK_ENVIRONMENT_ID,
  );

  if (activeEnvironmentId === null) return null;

  const providers = presentations.get(activeEnvironmentId)?.serverConfig?.providers ?? [];
  const entries = providerInstanceEntriesFor(providers, settings, activeProjectId);
  const started = routeTarget?.kind === "server" && threadHasStarted(serverThread);
  const composerApplies = draftModelSelectionApplies(composerDraft, started);
  const composerProvider = composerApplies ? (composerDraft?.activeProvider ?? null) : null;
  const runtimeProvider = serverThread?.runtime?.providerInstanceId ?? null;
  const threadModelProvider = serverThread?.modelSelection.instanceId ?? null;
  const projectDefaultInstanceId = activeProject
    ? (resolveProjectSettings(settings, activeProject.id, activeProject).settings
        .defaultModelSelection?.instanceId ?? null)
    : null;
  const lockedProvider =
    routeTarget?.kind === "server"
      ? deriveLockedProvider({
          thread: serverThread,
          selectedProvider: composerProvider,
          threadProvider: threadModelProvider ?? projectDefaultInstanceId,
          providers,
        })
      : null;

  const { selectedProviderEntry } = resolveComposerProviderSelection({
    entries,
    candidateInstanceIds: [
      composerProvider,
      runtimeProvider,
      threadModelProvider,
      projectDefaultInstanceId,
    ],
    lockedProvider,
    lockedInstanceId: runtimeProvider ?? threadModelProvider,
  });

  return {
    environmentId: activeEnvironmentId,
    providerInstanceId:
      selectedProviderEntry?.instanceId ??
      runtimeProvider ??
      threadModelProvider ??
      composerProvider ??
      null,
  };
}

function ActiveAccountBadge() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-info/45 bg-info/15 px-1.5 py-0.5 text-3xs font-semibold text-info-foreground">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
      <T>In use</T>
    </span>
  );
}

function AccountPlanTag(props: { readonly planLabel: string }) {
  return (
    <span className="shrink-0 rounded bg-info/15 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
      {props.planLabel}
    </span>
  );
}

function AccountMetadataTags(props: {
  readonly planLabel: string | null;
  readonly topModels: ReadonlyArray<string>;
  readonly className?: string;
}) {
  const { planLabel, topModels, className } = props;
  if (!planLabel && topModels.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      {planLabel ? <AccountPlanTag planLabel={planLabel} /> : null}
      {topModels.slice(0, 3).map((modelName) => (
        <span
          key={modelName}
          className="max-w-36 truncate rounded bg-background/70 px-1.5 py-0.5 text-3xs text-muted-foreground ring-1 ring-border/50"
        >
          {modelName}
        </span>
      ))}
    </div>
  );
}

function AccountRefreshButton(props: {
  readonly displayName: string;
  readonly disabled: boolean;
  readonly refreshing: boolean;
  readonly onClick: () => void;
}) {
  const { displayName, disabled, refreshing, onClick } = props;
  const gt = useGT();
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      disabled={disabled}
      aria-busy={refreshing}
      aria-label={gt`Refresh ${{ account: displayName }}`}
      onClick={onClick}
    >
      <RefreshIcon size="sm" refreshing={refreshing} />
    </Button>
  );
}

function QuotaInlineSummary(props: {
  readonly protection: ServerProvider["quotaProtection"];
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly driver: ServerProvider["driver"];
  readonly notice: string | null;
  readonly alignEnd?: boolean;
}) {
  const { windows, driver, notice, alignEnd = false } = props;
  const gt = useGT();
  const m = useMessages();
  const buckets = summarizeQuotaBuckets(windows, driver, gt);

  if (buckets.length === 0) {
    return (
      <span className="truncate text-2xs text-muted-foreground">
        {notice ?? gt`Quota unavailable`}
      </span>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-1.5 text-2xs tabular-nums",
        alignEnd && "justify-end",
      )}
    >
      {buckets.map((bucket) => (
        <span
          key={bucket.key}
          className={cn(
            "inline-flex flex-wrap items-center gap-1.5",
            bucket.groupLabel !== null &&
              "rounded-md border border-border/55 bg-background/65 px-1.5 py-0.5",
          )}
        >
          {bucket.groupLabel !== null ? (
            <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
              <span
                aria-hidden="true"
                className={cn("size-1.5 shrink-0 rounded-full", bucket.dotClass)}
              />
              <span>{bucket.groupLabel}</span>
            </span>
          ) : null}
          <span className="inline-flex flex-wrap items-center gap-1">
            {bucket.windows.map((item, windowIndex) => {
              const mark = protectionMark(props.protection, item.id, m);
              return (
                <ProtectionTooltip key={item.id} text={mark?.text}>
                  <span className="inline-flex items-center gap-1">
                    {windowIndex > 0 ? (
                      <span aria-hidden="true" className="text-muted-foreground/45">
                        ·
                      </span>
                    ) : null}
                    <span className="text-muted-foreground">{item.periodLabel}</span>
                    <span
                      className={cn(
                        "font-semibold",
                        mark?.textClass ?? percentTextClass(item.remaining),
                      )}
                    >
                      {mark?.tone === "unknown" ? "-" : item.remaining + "%"}
                    </span>
                  </span>
                </ProtectionTooltip>
              );
            })}
          </span>
        </span>
      ))}
    </div>
  );
}

function QuotaWindowTile(props: {
  readonly protection: ServerProvider["quotaProtection"];
  readonly window: ServerProviderUsageWindow;
  readonly driver: ServerProvider["driver"];
  readonly index: number;
  readonly now: number;
}) {
  const { window, driver, index, now } = props;
  const m = useMessages();
  const mark = protectionMark(props.protection, window.id, m);
  const left = mark?.tone === "unknown" ? null : remainingPercent(window);
  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const countdown =
    left !== null && Number.isFinite(resetsAtMs) && resetsAtMs > now
      ? formatDuration(resetsAtMs - now, m)
      : null;

  return (
    <ProtectionTooltip text={mark?.text}>
      <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-2xs">
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", windowDotClass(window, index, driver))}
          />
          <span className="min-w-0 flex-1 truncate font-semibold text-foreground">
            {compactWindowLabel(window, driver)}
          </span>
        </div>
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
          {left === null ? (
            <span>{m(QUOTA_COPY.unknown)}</span>
          ) : (
            <span
              className={cn("shrink-0 font-semibold", mark?.textClass ?? percentTextClass(left))}
            >
              {left}%
            </span>
          )}
        </div>
        <div className="relative h-1.5 w-full rounded-full bg-muted">
          {left !== null ? (
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-200",
                mark?.barClass ?? barFillClass(left),
              )}
              style={{ width: `${left}%` }}
            />
          ) : null}
          {mark && <ProtectionTick threshold={mark.threshold} />}
        </div>
      </div>
    </ProtectionTooltip>
  );
}

function AccountQuotaItem(props: {
  readonly onClose: () => void;
  readonly entry: QuotaAccountEntry;
  readonly viewMode: ViewMode;
  readonly now: number;
  readonly showEmail: boolean;
  readonly isActive: boolean;
  readonly isExpanded: boolean;
  readonly onToggleExpanded: (key: string) => void;
  readonly onRefreshOne: (entry: QuotaAccountEntry) => void;
  readonly onOpenSettings: () => void;
}) {
  const {
    entry,
    viewMode,
    now,
    showEmail,
    isActive,
    isExpanded,
    onToggleExpanded,
    onRefreshOne,
    onOpenSettings,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const { provider } = entry;
  const protection = provider.quotaProtection;
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(entry.environmentId),
  );
  const isSub2Api = provider.auth.type === "sub2api";
  const driverLabel = isSub2Api
    ? "Sub2API"
    : (providerClients.get(provider.driver)?.label ?? String(provider.driver));
  const iconDriverKind = resolveProviderIconDriverKind(provider.driver, isSub2Api);
  const windows = provider.usageLimits?.windows ?? [];
  const notice = provider.usageLimits ? limitsNotice(provider.usageLimits, m) : null;
  const isRefreshingThis = useAccountsQuotaDialogStore((state) => state.refreshes.has(entry.key));
  const refreshDisabled = !entry.connected || !provider.enabled || !canRefresh || isRefreshingThis;
  const emailDisplay = entry.email ? (showEmail ? entry.email : maskEmail(entry.email)) : null;

  const containerToneClass = isActive
    ? "border-info/60 bg-info/8 ring-1 ring-info/40 shadow-md shadow-info/20"
    : "border-border/70 bg-muted/25 hover:border-border";

  const handleRefreshOne = () => onRefreshOne(entry);
  const collapsedCodexPlanLabel =
    !isExpanded && provider.driver === "codex" && !isSub2Api ? entry.planLabel : null;

  return (
    <div
      data-account-active={isActive ? "true" : "false"}
      data-account-expanded={isExpanded ? "true" : "false"}
      className={cn(
        "@container/account flex flex-col gap-2.5 rounded-xl border transition-colors",
        viewMode === "list" ? "p-2.5" : cn("p-3", !isExpanded && "min-h-30"),
        containerToneClass,
      )}
    >
      <div className={cn("flex gap-2", viewMode === "list" ? "items-center" : "items-start")}>
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-label={
            isExpanded
              ? gt`Collapse ${{ account: entry.displayName }}`
              : gt`Expand ${{ account: entry.displayName }}`
          }
          onClick={() => onToggleExpanded(entry.key)}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            viewMode === "list"
              ? "flex-wrap items-center justify-between gap-x-3 gap-y-1.5"
              : "items-start gap-2.5",
          )}
        >
          {viewMode === "list" ? (
            <>
              <div className="flex min-w-0 items-center gap-2">
                <ChevronDownIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                    !isExpanded && "-rotate-90",
                  )}
                />
                <ProviderInstanceIcon
                  driverKind={iconDriverKind}
                  displayName={entry.displayName}
                  accentColor={provider.accentColor}
                  showBadge={Boolean(provider.displayName)}
                  indicatorBackground="var(--popover)"
                  className="size-6 shrink-0"
                  iconClassName="size-3.5 text-foreground/85"
                />
                <div className="flex min-w-0 flex-col">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">
                      {entry.displayName}
                    </span>
                    {isActive ? <ActiveAccountBadge /> : null}
                    <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-border/60 @max-[19rem]/account:hidden">
                      {driverLabel}
                    </span>
                    {collapsedCodexPlanLabel ? (
                      <AccountPlanTag planLabel={collapsedCodexPlanLabel} />
                    ) : null}
                  </div>
                  {emailDisplay ? (
                    <span className="truncate text-2xs text-muted-foreground">{emailDisplay}</span>
                  ) : null}
                </div>
              </div>
              {!isExpanded ? (
                <QuotaInlineSummary
                  protection={protection}
                  windows={windows}
                  driver={provider.driver}
                  notice={notice}
                  alignEnd
                />
              ) : null}
            </>
          ) : (
            <>
              <ProviderInstanceIcon
                driverKind={iconDriverKind}
                displayName={entry.displayName}
                accentColor={provider.accentColor}
                showBadge={Boolean(provider.displayName)}
                indicatorBackground="var(--popover)"
                className="mt-0.5 size-7 shrink-0"
                iconClassName="size-4 text-foreground/85"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {entry.displayName}
                  </span>
                  {isActive ? <ActiveAccountBadge /> : null}
                  <span className="ms-auto shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-border/60 @max-[19rem]/account:hidden">
                    {driverLabel}
                  </span>
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                      !isExpanded && "-rotate-90",
                    )}
                  />
                </div>
                {emailDisplay ? (
                  <span className="truncate text-2xs text-muted-foreground">{emailDisplay}</span>
                ) : null}
                {!isExpanded ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {collapsedCodexPlanLabel ? (
                      <AccountPlanTag planLabel={collapsedCodexPlanLabel} />
                    ) : null}
                    <QuotaInlineSummary
                      protection={protection}
                      windows={windows}
                      driver={provider.driver}
                      notice={notice}
                    />
                  </div>
                ) : (
                  <AccountMetadataTags planLabel={entry.planLabel} topModels={entry.topModels} />
                )}
              </div>
            </>
          )}
        </button>

        {protection ? (
          <SharedTooltipTrigger
            label={<span className="whitespace-pre-line">{protectionHint(provider, m)}</span>}
            render={
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={m(QUOTA_COPY.title) + " · " + entry.displayName}
                disabled={!entry.connected}
                onClick={() => {
                  props.onClose();
                  openQuotaProtection(
                    entry.environmentId,
                    provider.instanceId,
                    protection.accountKey,
                    protection.requests.length ? "requests" : "settings",
                  );
                }}
              />
            }
          >
            <ProtectionIcon tone={quotaTone(protection)} className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        {!isExpanded ? (
          <AccountRefreshButton
            displayName={entry.displayName}
            disabled={refreshDisabled}
            refreshing={isRefreshingThis}
            onClick={handleRefreshOne}
          />
        ) : null}
      </div>

      {isExpanded ? (
        <>
          {viewMode === "list" ? (
            <AccountMetadataTags
              planLabel={entry.planLabel}
              topModels={entry.topModels}
              className="pl-5"
            />
          ) : null}

          {windows.length > 0 && provider.usageLimits?.sub2api ? (
            <div className="rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5 text-2xs text-foreground tabular-nums">
              {notice}
            </div>
          ) : null}
          {windows.length > 0 ? (
            <div
              className={cn(
                "grid gap-1.5",
                windows.length === 1
                  ? "grid-cols-1"
                  : viewMode === "cards" || windows.length === 2
                    ? "grid-cols-1 sm:grid-cols-2"
                    : "grid-cols-2 sm:grid-cols-4",
              )}
            >
              {windows.map((window, index) => (
                <QuotaWindowTile
                  protection={protection}
                  key={window.id}
                  window={window}
                  driver={provider.driver}
                  index={index}
                  now={now}
                />
              ))}
            </div>
          ) : provider.usageLimits?.sub2api && notice ? (
            <div className="rounded-lg border border-border/60 bg-background/70 px-2.5 py-2 text-2xs text-foreground tabular-nums">
              {notice}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border/60 px-2.5 py-2 text-2xs text-muted-foreground">
              {notice ?? <T>Quota data unavailable. Click refresh to check.</T>}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-0.5 text-2xs text-muted-foreground">
            <span className="truncate">
              {formatCheckedAgo(provider.usageLimits?.checkedAt, now, gt, m)}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <AccountRefreshButton
                displayName={entry.displayName}
                disabled={refreshDisabled}
                refreshing={isRefreshingThis}
                onClick={handleRefreshOne}
              />
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Configure ${{ account: entry.displayName }}`}
                onClick={onOpenSettings}
              >
                <SettingsIcon aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function AccountsQuotaOverview(props: {
  readonly presentation: "dialog" | "popover";
  readonly explicitTarget: AccountsQuotaDialogTarget | null;
  readonly onClose: () => void;
}) {
  const { presentation, explicitTarget, onClose } = props;
  const anchored = presentation === "popover";
  const Title = anchored ? PopoverTitle : DialogTitle;
  const Description = anchored ? "p" : DialogDescription;
  const Close = anchored ? PopoverClose : DialogClose;
  const gt = useGT();
  const navigate = useNavigate();
  const registry = use(RegistryContext);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const [search, setSearch] = useState("");
  const [driverFilter, setDriverFilter] = useState<DriverFilter>("all");
  const [sortByRemaining, setSortByRemaining] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("cards");
  const refreshingAll = useAccountsQuotaDialogStore((state) => state.refreshingAll);

  const routeAccountTarget = useActiveRouteAccountTarget(presentations);
  const activeTarget = explicitTarget ?? routeAccountTarget;
  const activeTargetKey =
    activeTarget && activeTarget.providerInstanceId !== null
      ? `${activeTarget.environmentId}:${activeTarget.providerInstanceId}`
      : null;

  const handleOpenProvidersSettings = () => {
    onClose();
    void navigate({ to: "/settings/providers" });
  };

  const allEntries: QuotaAccountEntry[] = [];
  for (const [environmentId, presentation] of presentations) {
    const providers = presentation.serverConfig?.providers ?? [];
    for (const provider of providers) {
      if (!provider.enabled && !provider.quotaProtection?.requests.length) continue;
      const entryKey = `${environmentId}:${provider.instanceId}`;
      const isPrimaryQuotaDriver =
        provider.driver === "antigravity" ||
        provider.driver === "codex" ||
        provider.auth.type === "sub2api" ||
        provider.quotaProtection !== undefined ||
        (provider.usageLimits !== undefined &&
          (provider.usageLimits.windows.length > 0 || entryKey === activeTargetKey));
      if (!isPrimaryQuotaDriver) continue;
      const isSub2Api = provider.auth.type === "sub2api";
      const driverLabel = isSub2Api
        ? "Sub2API"
        : (providerClients.get(provider.driver)?.label ?? String(provider.driver));
      const displayName = provider.displayName?.trim() || driverLabel;
      const email = provider.auth.email?.trim() || null;
      const rawPlanLabel = provider.auth.label?.trim() || provider.auth.type?.trim() || null;
      const planLabel = formatCompactPlanLabel(provider.driver, rawPlanLabel);
      allEntries.push({
        key: entryKey,
        environmentId,
        provider,
        connected: presentation.connection.phase === "connected",
        displayName,
        email,
        planLabel,
        topModels: pickRepresentativeModels(provider),
        primaryScore: computePrimaryScore(provider),
      });
    }
  }

  const canRefreshEntry = (entry: QuotaAccountEntry) =>
    entry.connected &&
    entry.provider.enabled &&
    registry.get(serverEnvironment.refreshProviders.permissionAtom(entry.environmentId));

  const triggerRefreshOne = (entry: QuotaAccountEntry) => {
    if (!canRefreshEntry(entry)) return;
    const { key, environmentId, provider } = entry;
    const pending = useAccountsQuotaDialogStore.getState().refreshes.get(key);
    if (pending) return pending;

    const request = refreshProviders({
      environmentId,
      input: { instanceId: provider.instanceId, limitsOnly: true, fresh: true },
    }).finally(() => {
      useAccountsQuotaDialogStore.setState((state) => {
        const refreshes = new Map(state.refreshes);
        refreshes.delete(key);
        return { refreshes };
      });
    });
    useAccountsQuotaDialogStore.setState((state) => ({
      refreshes: new Map(state.refreshes).set(key, request),
    }));
    return request;
  };

  const triggerRefreshAll = () => {
    if (useAccountsQuotaDialogStore.getState().refreshingAll) return;
    useAccountsQuotaDialogStore.setState({ refreshingAll: true });
    void Promise.allSettled(allEntries.map(triggerRefreshOne)).then(() => {
      useAccountsQuotaDialogStore.setState({ refreshingAll: false });
    });
  };

  const activeEntryKey =
    activeTargetKey !== null && allEntries.some((entry) => entry.key === activeTargetKey)
      ? activeTargetKey
      : null;

  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string> | null>(null);
  const expanded = expandedKeys ?? new Set(activeEntryKey ? [activeEntryKey] : []);

  const toggleExpanded = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current ?? expanded);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const antigravityCount = allEntries.filter(
    (entry) => entry.provider.driver === "antigravity",
  ).length;
  const codexCount = allEntries.filter(
    (entry) => entry.provider.driver === "codex" && entry.provider.auth.type !== "sub2api",
  ).length;
  const claudeCount = allEntries.filter(
    (entry) => entry.provider.driver === "claudeAgent" && entry.provider.auth.type !== "sub2api",
  ).length;
  const sub2ApiCount = allEntries.filter((entry) => entry.provider.auth.type === "sub2api").length;

  const query = search.trim().toLowerCase();
  const filteredEntries = allEntries.filter((entry) => {
    if (driverFilter === "antigravity" && entry.provider.driver !== "antigravity") return false;
    if (
      driverFilter === "codex" &&
      (entry.provider.driver !== "codex" || entry.provider.auth.type === "sub2api")
    )
      return false;
    if (
      driverFilter === "claudeAgent" &&
      (entry.provider.driver !== "claudeAgent" || entry.provider.auth.type === "sub2api")
    )
      return false;
    if (driverFilter === "sub2api" && entry.provider.auth.type !== "sub2api") return false;
    if (!query) return true;
    const driverLabel =
      providerClients.get(entry.provider.driver)?.label ?? String(entry.provider.driver);
    return (
      entry.displayName.toLowerCase().includes(query) ||
      (entry.email?.toLowerCase().includes(query) ?? false) ||
      (entry.provider.auth.label?.toLowerCase().includes(query) ?? false) ||
      (entry.provider.auth.endpoint?.toLowerCase().includes(query) ?? false) ||
      driverLabel.toLowerCase().includes(query) ||
      String(entry.provider.instanceId).toLowerCase().includes(query)
    );
  });

  const sortedEntries = sortByRemaining
    ? [...filteredEntries].sort((left, right) => right.primaryScore - left.primaryScore)
    : activeEntryKey
      ? [...filteredEntries].sort((left, right) => {
          const leftActive = left.key === activeEntryKey ? 0 : 1;
          const rightActive = right.key === activeEntryKey ? 0 : 1;
          return leftActive - rightActive;
        })
      : filteredEntries;

  return (
    <div
      data-sidebar-accounts-quota-popover="true"
      className={cn(
        "flex min-h-0 flex-auto flex-col overflow-hidden",
        anchored &&
          "max-h-[calc(min(95dvh,var(--available-height,100dvh))-2px)] w-180 max-w-[calc(100vw-2rem)]",
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <Title>
              <T>Accounts & quota overview</T>
            </Title>
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-2xs font-semibold text-muted-foreground tabular-nums">
              {allEntries.length}
            </span>
          </div>
          <Description className={anchored ? "text-xs text-muted-foreground" : undefined}>
            <T>Live 5h and weekly remaining quotas across your connected accounts</T>
          </Description>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={refreshingAll || !allEntries.some(canRefreshEntry)}
            aria-busy={refreshingAll}
            onClick={triggerRefreshAll}
          >
            <RefreshIcon size="sm" refreshing={refreshingAll} />
            <span>{refreshingAll ? <T>Refreshing…</T> : <T>Refresh all</T>}</span>
          </Button>
          <Button size="xs" variant="default" onClick={handleOpenProvidersSettings}>
            <PlusIcon aria-hidden="true" className="size-3.5" />
            <span>
              <T>Manage accounts</T>
            </span>
          </Button>
          <Close
            aria-label={gt({ context: "button, closes the dialog" })`Close`}
            render={<Button size="icon-xs" variant="ghost-muted" />}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Close>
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
          {claudeCount > 0 ? (
            <button
              type="button"
              onClick={() => setDriverFilter("claudeAgent")}
              className={cn(
                "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                driverFilter === "claudeAgent"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {`Claude ${claudeCount}`}
            </button>
          ) : null}
          {sub2ApiCount > 0 ? (
            <button
              type="button"
              onClick={() => setDriverFilter("sub2api")}
              className={cn(
                "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                driverFilter === "sub2api"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
              {`Sub2API ${sub2ApiCount}`}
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
      <div className="min-h-0 flex-auto overflow-y-auto overscroll-contain p-3.5">
        {sortedEntries.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <span className="text-sm font-medium text-foreground">
              <T>No matching accounts</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Enable Antigravity or Codex accounts in Provider settings to see quotas here.</T>
            </span>
          </div>
        ) : (
          <div
            className={cn(
              "grid items-start gap-2.5",
              viewMode === "cards" ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
            )}
          >
            {sortedEntries.map((entry) => (
              <AccountQuotaItem
                onClose={onClose}
                key={entry.key}
                entry={entry}
                viewMode={viewMode}
                now={now}
                showEmail={showEmail}
                isActive={entry.key === activeEntryKey}
                isExpanded={expanded.has(entry.key)}
                onToggleExpanded={toggleExpanded}
                onRefreshOne={triggerRefreshOne}
                onOpenSettings={handleOpenProvidersSettings}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function AccountsQuotaDialogHost() {
  const ownerWindow = useOwnerWindow();
  const { open, openSeq, target, dialogOwnerWindow } = useAccountsQuotaDialogStore(
    useShallow((state) => ({
      open: state.open,
      openSeq: state.openSeq,
      target: state.target,
      dialogOwnerWindow: state.ownerWindow,
    })),
  );

  const isOpenHere = open && (dialogOwnerWindow === null || dialogOwnerWindow === ownerWindow);

  return (
    <Dialog
      open={isOpenHere}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeAccountsQuotaDialog();
      }}
    >
      <DialogPopup
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="-my-4 max-h-[95dvh] w-full max-w-none overflow-hidden sm:w-[min(740px,calc(100vw-2rem))]"
      >
        <AccountsQuotaOverview
          key={openSeq}
          presentation="dialog"
          explicitTarget={target}
          onClose={closeAccountsQuotaDialog}
        />
      </DialogPopup>
    </Dialog>
  );
}

export const SidebarAccountsQuotaPopover = memo(function SidebarAccountsQuotaPopover() {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [open, setOpen] = useState(false);

  return (
    <SidebarMenuItem className="ms-auto shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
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
        <PopoverPopup
          sizeToContent
          side="top"
          align="start"
          alignOffset={-72}
          sideOffset={10}
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          padding="none"
        >
          <AccountsQuotaOverview
            presentation="popover"
            explicitTarget={null}
            onClose={() => {
              setOpen(false);
              if (isMobile) setOpenMobile(false);
            }}
          />
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
