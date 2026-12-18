import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import {
  QUOTA_COPY,
  displayQuotaProtection,
  quotaTone,
} from "@t3tools/client-runtime/state/quotaProtection";
import { deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  CalendarClockIcon,
  CalendarPlusIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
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
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { memo, use, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import {
  composerTargetKey,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { draftModelSelectionApplies, threadHasStarted } from "../../lib/chatThreadActions";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "../../providerInstances";
import { useProject, useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deriveLockedProvider,
  getStartedThreadModelChangeBlockReason,
  resolveComposerProviderSelection,
} from "../ChatView.logic";
import { cancelHeldComposerSend } from "../chat/preparingComposerImages";
import { ProviderInstanceIcon, resolveProviderIconDriverKind } from "../chat/ProviderInstanceIcon";
import { useApplyThreadModelPick } from "../chat/useApplyThreadModelPick";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";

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

const DriverFilterSchema = Schema.Literals([
  "all",
  "antigravity",
  "codex",
  "claudeAgent",
  "sub2api",
]);
type DriverFilter = typeof DriverFilterSchema.Type;

const ViewModeSchema = Schema.Literals(["cards", "list"]);
type ViewMode = typeof ViewModeSchema.Type;

export const ACCOUNTS_QUOTA_PREFERENCES_STORAGE_KEY = "t3code:accounts-quota-overview:v1";

export const AccountsQuotaPreferencesSchema = Schema.Struct({
  driverFilter: DriverFilterSchema,
  sortByRemaining: Schema.Boolean,
  showEmail: Schema.Boolean,
  viewMode: ViewModeSchema,
  expandedByKey: Schema.Record(Schema.String, Schema.Boolean),
  subscriptionExpiresAtByKey: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type AccountsQuotaPreferences = typeof AccountsQuotaPreferencesSchema.Type;

export const DEFAULT_ACCOUNTS_QUOTA_PREFERENCES: AccountsQuotaPreferences = {
  driverFilter: "all",
  sortByRemaining: false,
  showEmail: false,
  viewMode: "cards",
  expandedByKey: {},
  subscriptionExpiresAtByKey: {},
};

const DAY_MS = 24 * 60 * 60_000;
const EXPIRING_SOON_MS = 7 * DAY_MS;
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseSubscriptionExpiryMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const parsed = new Date(year, month - 1, day, 23, 59, 59, 999);
    if (
      parsed.getFullYear() !== year ||
      parsed.getMonth() !== month - 1 ||
      parsed.getDate() !== day
    ) {
      return null;
    }
    return parsed.getTime();
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatSubscriptionDateYmd(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (DATE_ONLY_PATTERN.test(trimmed)) return trimmed;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatSubscriptionShortDate(value: string, now: number): string {
  const ymd = formatSubscriptionDateYmd(value);
  if (!ymd) return "";
  const currentYear = new Date(now).getFullYear();
  return ymd.startsWith(`${currentYear}-`) ? ymd.slice(5) : ymd;
}

export function addMonthsToDateYmd(baseMs: number, months: number): string {
  const base = new Date(baseMs);
  const year = base.getFullYear();
  const monthIndex = base.getMonth() + months;
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const maxDay = new Date(targetYear, targetMonth + 1, 0).getDate();
  const targetDay = Math.min(base.getDate(), maxDay);
  return `${targetYear}-${pad2(targetMonth + 1)}-${pad2(targetDay)}`;
}

export interface ResolvedAccountSubscription {
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly activeStart: string | null;
  readonly activeStartMs: number | null;
  readonly source: "auto" | "manual";
  readonly autoExpiresAt: string | null;
  readonly remainingMs: number;
  readonly remainingDays: number;
  readonly status: "healthy" | "expiring" | "expired";
  readonly remainingFraction: number | null;
}

export function resolveAccountSubscription(input: {
  readonly provider: Pick<ServerProvider, "auth" | "usageLimits">;
  readonly manualExpiresAt: string | null | undefined;
  readonly now: number;
}): ResolvedAccountSubscription | null {
  const { provider, manualExpiresAt, now } = input;
  const autoExpiresAt =
    provider.auth.subscriptionExpiresAt ?? provider.usageLimits?.sub2api?.expiresAt ?? null;
  const autoActiveStart = provider.auth.subscriptionActiveStart ?? null;
  const manualTrimmed = manualExpiresAt?.trim() || null;
  const manualMs = parseSubscriptionExpiryMs(manualTrimmed);
  const useManual = manualTrimmed !== null && manualMs !== null;
  const expiresAt = useManual ? manualTrimmed : autoExpiresAt;
  const expiresAtMs = useManual ? manualMs : parseSubscriptionExpiryMs(autoExpiresAt);
  if (!expiresAt || expiresAtMs === null) return null;

  const source = useManual ? "manual" : "auto";
  const activeStart = source === "auto" ? autoActiveStart : null;
  const parsedStartMs = activeStart ? Date.parse(activeStart) : Number.NaN;
  const activeStartMs =
    Number.isFinite(parsedStartMs) && parsedStartMs < expiresAtMs ? parsedStartMs : null;
  const remainingMs = expiresAtMs - now;
  const remainingDays = remainingMs <= 0 ? 0 : Math.ceil(remainingMs / DAY_MS);
  const status =
    remainingMs <= 0 ? "expired" : remainingMs <= EXPIRING_SOON_MS ? "expiring" : "healthy";
  const remainingFraction =
    activeStartMs !== null
      ? Math.min(1, Math.max(0, remainingMs / (expiresAtMs - activeStartMs)))
      : null;

  return {
    expiresAt,
    expiresAtMs,
    activeStart,
    activeStartMs,
    source,
    autoExpiresAt,
    remainingMs,
    remainingDays,
    status,
    remainingFraction,
  };
}

export function setAccountManualSubscriptionExpiry(
  preferences: AccountsQuotaPreferences,
  key: string,
  expiresAt: string | null,
): AccountsQuotaPreferences {
  const trimmed = expiresAt?.trim() || null;
  if (trimmed !== null && parseSubscriptionExpiryMs(trimmed) === null) {
    return preferences;
  }
  const nextMap = { ...preferences.subscriptionExpiresAtByKey };
  if (trimmed === null) {
    delete nextMap[key];
  } else {
    nextMap[key] = trimmed;
  }
  return {
    ...preferences,
    subscriptionExpiresAtByKey: nextMap,
  };
}

export function isAccountCardExpanded(
  preferences: Pick<AccountsQuotaPreferences, "expandedByKey">,
  key: string,
): boolean {
  return preferences.expandedByKey[key] ?? true;
}

export function toggleAccountCardExpanded(
  preferences: AccountsQuotaPreferences,
  key: string,
): AccountsQuotaPreferences {
  return {
    ...preferences,
    expandedByKey: {
      ...preferences.expandedByKey,
      [key]: !isAccountCardExpanded(preferences, key),
    },
  };
}

export function setAllAccountCardsExpanded(
  preferences: AccountsQuotaPreferences,
  keys: ReadonlyArray<string>,
  expanded: boolean,
): AccountsQuotaPreferences {
  if (keys.length === 0) return preferences;
  const nextExpandedByKey = { ...preferences.expandedByKey };
  for (const key of keys) {
    nextExpandedByKey[key] = expanded;
  }
  return {
    ...preferences,
    expandedByKey: nextExpandedByKey,
  };
}

export function resolveEffectiveDriverFilter(
  stored: DriverFilter,
  counts: {
    readonly antigravity: number;
    readonly codex: number;
    readonly claudeAgent: number;
    readonly sub2api: number;
  },
): DriverFilter {
  if (stored === "all") return "all";
  return counts[stored] > 0 ? stored : "all";
}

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

export function resolveAccountSwitchModelSelection(input: {
  readonly targetEntry: ProviderInstanceEntry;
  readonly settings: UnifiedSettings;
  readonly currentSelection: ModelSelection | null;
  readonly currentDriver: ProviderDriverKind | null;
  readonly draftSelectionForTarget?: ModelSelection | undefined;
  readonly stickySelectionForTarget?: ModelSelection | undefined;
  readonly stickyOptionsByModel?: Readonly<Record<string, ModelSelection["options"]>> | undefined;
}): ModelSelection | null {
  const {
    targetEntry,
    settings,
    currentSelection,
    currentDriver,
    draftSelectionForTarget,
    stickySelectionForTarget,
    stickyOptionsByModel,
  } = input;
  const options = getAppModelOptionsForInstance(settings, targetEntry).filter(
    (option) =>
      !option.isUnavailable &&
      !(targetEntry.driverKind === "antigravity" && option.slug === ANTIGRAVITY_DEFAULT_MODEL),
  );
  if (options.length === 0) return null;

  const sameDriver = currentDriver !== null && currentDriver === targetEntry.driverKind;
  const candidateModels = [
    draftSelectionForTarget?.model,
    sameDriver ? currentSelection?.model : undefined,
    stickySelectionForTarget?.model,
  ];
  let resolvedModel: string | null = null;
  for (const candidate of candidateModels) {
    if (!candidate) continue;
    const match = resolveSelectableModel(targetEntry.driverKind, candidate, options);
    if (match) {
      resolvedModel = match;
      break;
    }
  }
  resolvedModel ??= options.find((option) => option.isDefault)?.slug ?? options[0]?.slug ?? null;
  if (!resolvedModel) return null;

  const rememberedOptions = stickyOptionsByModel?.[resolvedModel];
  const pickOptions =
    rememberedOptions !== undefined && rememberedOptions.length > 0
      ? rememberedOptions
      : draftSelectionForTarget?.model === resolvedModel &&
          draftSelectionForTarget.options !== undefined &&
          draftSelectionForTarget.options.length > 0
        ? draftSelectionForTarget.options
        : sameDriver &&
            currentSelection?.model === resolvedModel &&
            currentSelection.options !== undefined &&
            currentSelection.options.length > 0
          ? currentSelection.options
          : stickySelectionForTarget?.model === resolvedModel &&
              stickySelectionForTarget.options !== undefined &&
              stickySelectionForTarget.options.length > 0
            ? stickySelectionForTarget.options
            : undefined;

  return pickOptions !== undefined && pickOptions.length > 0
    ? { instanceId: targetEntry.instanceId, model: resolvedModel, options: [...pickOptions] }
    : { instanceId: targetEntry.instanceId, model: resolvedModel };
}

interface ActiveRouteChatContext {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly isLocalDraftThread: boolean;
  readonly isReadOnly: boolean;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly composerDraft: ComposerThreadDraftState | null;
  readonly currentSelection: ModelSelection | null;
  readonly currentDriver: ProviderDriverKind | null;
  readonly hasStartedSession: boolean;
  readonly activeRuntimeProviderInstanceId: ProviderInstanceId | null;
  readonly serverThreadModelSelection: ModelSelection | null;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly supportsProviderSwitchingViaHandoff: boolean;
}

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("local");

function useActiveRouteChatContext(
  presentations: ReadonlyMap<
    EnvironmentId,
    { readonly serverConfig: { readonly providers: ReadonlyArray<ServerProvider> } | null }
  >,
): {
  readonly target: AccountsQuotaDialogTarget | null;
  readonly activeChat: ActiveRouteChatContext | null;
} {
  const routeTarget = useThreadRouteTarget();
  const serverThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const serverThread = useQuietThreadShell(serverThreadRef);
  const serverProjection = useQuietThreadProjection(serverThreadRef)?.projection ?? null;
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

  if (activeEnvironmentId === null) {
    return { target: null, activeChat: null };
  }

  const providers = presentations.get(activeEnvironmentId)?.serverConfig?.providers ?? [];
  const entries = providerInstanceEntriesFor(providers, settings, activeProjectId);
  const started = routeTarget?.kind === "server" && threadHasStarted(serverThread);
  const composerApplies = draftModelSelectionApplies(composerDraft, started);
  const composerProvider = composerApplies ? (composerDraft?.activeProvider ?? null) : null;
  const serverRuntime =
    serverProjection === null ? null : deriveThreadStructureRuntime(serverProjection);
  const runtimeProvider =
    serverRuntime?.providerInstanceId ?? serverThread?.runtime?.providerInstanceId ?? null;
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

  const activeInstanceId =
    selectedProviderEntry?.instanceId ??
    runtimeProvider ??
    threadModelProvider ??
    composerProvider ??
    null;

  const currentSelection =
    (activeInstanceId !== null && composerApplies
      ? composerDraft?.modelSelectionByProvider[activeInstanceId]
      : undefined) ??
    serverThread?.modelSelection ??
    null;
  const currentDriver =
    (activeInstanceId !== null
      ? providers.find((provider) => provider.instanceId === activeInstanceId)?.driver
      : undefined) ??
    selectedProviderEntry?.driverKind ??
    null;

  const target: AccountsQuotaDialogTarget = {
    environmentId: activeEnvironmentId,
    providerInstanceId: activeInstanceId,
  };

  const hasLoadedTarget =
    (routeTarget?.kind === "server" && serverThread !== null && serverThread !== undefined) ||
    (routeTarget?.kind === "draft" && draftThread !== null);

  if (!hasLoadedTarget || composerDraftTarget === null) {
    return { target, activeChat: null };
  }

  const sideThreadKind = serverThread ? sideThreadKindOf(serverThread.source) : null;
  const isReadOnly = sideThreadKind !== null && sideThreadComposer(sideThreadKind) === "read-only";
  const supportsProviderSwitchingViaHandoff =
    routeTarget?.kind === "server" ? threadSupportsProviderHandoff(serverProjection) : true;

  return {
    target,
    activeChat: {
      environmentId: activeEnvironmentId,
      composerDraftTarget,
      isLocalDraftThread: routeTarget?.kind === "draft",
      isReadOnly,
      entries,
      providers,
      settings,
      composerDraft,
      currentSelection,
      currentDriver,
      hasStartedSession:
        routeTarget?.kind === "server" &&
        (serverRuntime !== null || (serverThread?.runtime ?? null) !== null),
      activeRuntimeProviderInstanceId: runtimeProvider,
      serverThreadModelSelection: serverThread?.modelSelection ?? null,
      lockedProvider,
      supportsProviderSwitchingViaHandoff,
    },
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

function subscriptionBadgeClasses(status: ResolvedAccountSubscription["status"]): string {
  if (status === "expired") return "border-error/40 bg-error/12 text-error-foreground";
  if (status === "expiring") return "border-warning/40 bg-warning/12 text-warning-foreground";
  return "border-success/35 bg-success/10 text-success-foreground";
}

function subscriptionBarClasses(status: ResolvedAccountSubscription["status"]): string {
  if (status === "expired") return "bg-error";
  if (status === "expiring") return "bg-warning";
  return "bg-success";
}

function formatSubscriptionRemainingLabel(
  subscription: ResolvedAccountSubscription,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  if (subscription.status === "expired") return gt`Expired`;
  if (subscription.remainingMs < DAY_MS) {
    return gt`${{ duration: formatDuration(subscription.remainingMs, m) }} left`;
  }
  return gt`${{ days: subscription.remainingDays }}d left`;
}

function formatSubscriptionTooltip(
  subscription: ResolvedAccountSubscription,
  now: number,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  const endDate = formatSubscriptionDateYmd(subscription.expiresAt);
  const startDate = subscription.activeStart
    ? formatSubscriptionDateYmd(subscription.activeStart)
    : null;
  const remaining =
    subscription.status === "expired"
      ? gt`Expired`
      : gt`${{ duration: formatDuration(Math.max(0, subscription.expiresAtMs - now), m) }} left`;
  const rangeLine = startDate ? `${startDate} → ${endDate}` : gt`Expires ${{ date: endDate }}`;
  const sourceLabel = subscription.source === "auto" ? gt`Auto-detected` : gt`Manually set`;
  return `${gt`Subscription validity`}\n${rangeLine} · ${remaining}\n${sourceLabel}`;
}

function AccountSubscriptionReadOnlyBadge(props: {
  readonly subscription: ResolvedAccountSubscription;
  readonly now: number;
}) {
  const { subscription, now } = props;
  const gt = useGT();
  const m = useMessages();
  const remainingLabel = formatSubscriptionRemainingLabel(subscription, gt, m);
  const tooltip = formatSubscriptionTooltip(subscription, now, gt, m);

  return (
    <SharedTooltipTrigger
      label={<span className="whitespace-pre-line">{tooltip}</span>}
      render={
        <span
          data-account-subscription-badge={subscription.status}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-3xs font-medium tabular-nums",
            subscriptionBadgeClasses(subscription.status),
          )}
        />
      }
    >
      <CalendarClockIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-85" />
      <span>{remainingLabel}</span>
    </SharedTooltipTrigger>
  );
}

function AccountSubscriptionControl(props: {
  readonly displayName: string;
  readonly subscription: ResolvedAccountSubscription | null;
  readonly manualExpiresAt: string | null;
  readonly now: number;
  readonly onSave: (expiresAt: string | null) => void;
}) {
  const { displayName, subscription, manualExpiresAt, now, onSave } = props;
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [draftDate, setDraftDate] = useState("");

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setDraftDate(
        formatSubscriptionDateYmd(manualExpiresAt ?? subscription?.expiresAt) ||
          addMonthsToDateYmd(now, 1),
      );
    }
  };

  const applyDate = (nextDate: string | null) => {
    onSave(nextDate);
    setOpen(false);
  };

  const isDraftValid = parseSubscriptionExpiryMs(draftDate) !== null;
  const remainingLabel = subscription
    ? formatSubscriptionRemainingLabel(subscription, gt, m)
    : null;
  const shortDate = subscription ? formatSubscriptionShortDate(subscription.expiresAt, now) : "";
  const fullEndDate = subscription ? formatSubscriptionDateYmd(subscription.expiresAt) : "";
  const fullStartDate = subscription?.activeStart
    ? formatSubscriptionDateYmd(subscription.activeStart)
    : null;
  const tooltip = subscription
    ? formatSubscriptionTooltip(subscription, now, gt, m)
    : gt`Set subscription expiration date`;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        label={<span className="whitespace-pre-line">{tooltip}</span>}
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                data-account-subscription-control={subscription ? subscription.status : "unset"}
                aria-label={gt`Subscription validity for ${{ account: displayName }}`}
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-3xs font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  subscription
                    ? cn(subscriptionBadgeClasses(subscription.status), "hover:brightness-105")
                    : "border-dashed border-border/65 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
                )}
              />
            }
          />
        }
      >
        {subscription ? (
          <>
            <CalendarClockIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-85" />
            <span>{remainingLabel}</span>
            {shortDate ? (
              <>
                <span aria-hidden="true" className="opacity-50">
                  ·
                </span>
                <span className="opacity-90">{shortDate}</span>
              </>
            ) : null}
            {subscription.remainingFraction !== null ? (
              <span
                aria-hidden="true"
                className="ms-0.5 h-1 w-6 overflow-hidden rounded-full bg-current/20"
              >
                <span
                  className="block h-full rounded-full bg-current"
                  style={{
                    width: `${subscription.remainingFraction > 0 ? Math.max(8, Math.round(subscription.remainingFraction * 100)) : 0}%`,
                  }}
                />
              </span>
            ) : null}
          </>
        ) : (
          <>
            <CalendarPlusIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-75" />
            <span>
              <T>Set validity</T>
            </span>
          </>
        )}
      </SharedTooltipTrigger>

      <PopoverPopup side="top" align="start" sideOffset={6} padding="none" width="sm">
        <div className="flex flex-col gap-2.5 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              <T>Subscription validity</T>
            </span>
            {subscription ? (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                {subscription.source === "auto" ? <T>Auto</T> : <T>Manual</T>}
              </span>
            ) : null}
          </div>

          {subscription ? (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2 tabular-nums">
              <div className="flex items-center justify-between gap-2 text-2xs">
                <span
                  className={cn(
                    "font-semibold",
                    subscription.status === "expired"
                      ? "text-error-foreground"
                      : subscription.status === "expiring"
                        ? "text-warning-foreground"
                        : "text-success-foreground",
                  )}
                >
                  {remainingLabel}
                </span>
                <span className="text-muted-foreground">{fullEndDate}</span>
              </div>
              {subscription.remainingFraction !== null && fullStartDate ? (
                <>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        subscriptionBarClasses(subscription.status),
                      )}
                      style={{
                        width: `${Math.round(subscription.remainingFraction * 100)}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-3xs text-muted-foreground">
                    <span>{fullStartDate}</span>
                    <span>{fullEndDate}</span>
                  </div>
                </>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">
              <T>Expiration date</T>
              <input
                type="date"
                value={draftDate}
                onChange={(event) => setDraftDate(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && isDraftValid) {
                    event.preventDefault();
                    applyDate(draftDate);
                  }
                }}
                className="mt-1 h-7 w-full rounded-md border border-border/70 bg-background px-2 text-xs text-foreground outline-none focus:border-ring focus:ring-1 focus:ring-inset focus:ring-ring"
              />
            </label>
          </div>

          <div className="flex items-center gap-1">
            {(
              [
                { months: 1, label: gt`+1 mo` },
                { months: 3, label: gt`+3 mo` },
                { months: 12, label: gt`+1 yr` },
              ] as const
            ).map((preset) => (
              <button
                key={preset.months}
                type="button"
                onClick={() => applyDate(addMonthsToDateYmd(now, preset.months))}
                className="flex-1 cursor-pointer rounded-md border border-border/60 bg-background/70 px-1.5 py-1 text-3xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2 pt-0.5">
            {manualExpiresAt ? (
              <Button size="xs" variant="ghost-muted" onClick={() => applyDate(null)}>
                {subscription?.autoExpiresAt ? <T>Reset to auto</T> : <T>Clear</T>}
              </Button>
            ) : (
              <span />
            )}
            <Button
              size="xs"
              variant="default"
              disabled={!isDraftValid}
              onClick={() => applyDate(draftDate)}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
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

function AccountUseButton(props: {
  readonly displayName: string;
  readonly isActive: boolean;
  readonly disabledReason: string | null;
  readonly onClick: () => void;
}) {
  const { displayName, isActive, disabledReason, onClick } = props;
  const gt = useGT();

  if (isActive) {
    return (
      <Button
        size="xs"
        variant="outline"
        disabled
        aria-label={gt`${{ account: displayName }} is in use`}
      >
        {gt({ context: "button, account is currently active in the open chat" })`In use`}
      </Button>
    );
  }

  const label = gt({ context: "button, switches the current chat to this account" })`Use`;
  if (disabledReason !== null) {
    return (
      <SharedTooltipTrigger label={disabledReason} render={<span className="inline-flex" />}>
        <Button
          size="xs"
          variant="outline"
          disabled
          aria-label={gt`Use ${{ account: displayName }}`}
        >
          {label}
        </Button>
      </SharedTooltipTrigger>
    );
  }

  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Use ${{ account: displayName }}`}
      onClick={onClick}
    >
      {label}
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
  readonly manualSubscriptionExpiresAt: string | null;
  readonly showUseButton: boolean;
  readonly useDisabledReason: string | null;
  readonly onToggleExpanded: (key: string) => void;
  readonly onSetManualSubscriptionExpiry: (key: string, expiresAt: string | null) => void;
  readonly onRefreshOne: (entry: QuotaAccountEntry) => void;
  readonly onUseAccount: (entry: QuotaAccountEntry) => void;
  readonly onOpenSettings: (entry: QuotaAccountEntry) => void;
}) {
  const {
    entry,
    viewMode,
    now,
    showEmail,
    isActive,
    isExpanded,
    manualSubscriptionExpiresAt,
    showUseButton,
    useDisabledReason,
    onToggleExpanded,
    onSetManualSubscriptionExpiry,
    onRefreshOne,
    onUseAccount,
    onOpenSettings,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const { provider } = entry;
  const protection = displayQuotaProtection(provider);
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
  const subscription = resolveAccountSubscription({
    provider,
    manualExpiresAt: manualSubscriptionExpiresAt,
    now,
  });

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
                    {!isExpanded && subscription ? (
                      <AccountSubscriptionReadOnlyBadge subscription={subscription} now={now} />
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
                    {subscription ? (
                      <AccountSubscriptionReadOnlyBadge subscription={subscription} now={now} />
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
        {!isExpanded && viewMode === "list" && showUseButton ? (
          <AccountUseButton
            displayName={entry.displayName}
            isActive={isActive}
            disabledReason={useDisabledReason}
            onClick={() => onUseAccount(entry)}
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
              <AccountSubscriptionControl
                displayName={entry.displayName}
                subscription={subscription}
                manualExpiresAt={manualSubscriptionExpiresAt}
                now={now}
                onSave={(expiresAt) => onSetManualSubscriptionExpiry(entry.key, expiresAt)}
              />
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
                onClick={() => onOpenSettings(entry)}
              >
                <SettingsIcon aria-hidden="true" className="size-3.5" />
              </Button>
              {showUseButton ? (
                <AccountUseButton
                  displayName={entry.displayName}
                  isActive={isActive}
                  disabledReason={useDisabledReason}
                  onClick={() => onUseAccount(entry)}
                />
              ) : null}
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
  const m = useMessages();
  const navigate = useNavigate();
  const registry = use(RegistryContext);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const applyThreadModelPick = useApplyThreadModelPick();
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const stickyModelSelectionByProvider = useComposerDraftStore(
    (store) => store.stickyModelSelectionByProvider,
  );
  const stickyOptionsByModelByProvider = useComposerDraftStore(
    (store) => store.stickyOptionsByModelByProvider,
  );

  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const [search, setSearch] = useState("");
  const [preferences, setPreferences] = useLocalStorage(
    ACCOUNTS_QUOTA_PREFERENCES_STORAGE_KEY,
    DEFAULT_ACCOUNTS_QUOTA_PREFERENCES,
    AccountsQuotaPreferencesSchema,
  );
  const { sortByRemaining, showEmail, viewMode } = preferences;
  const setDriverFilter = (next: DriverFilter) =>
    setPreferences((current) => ({ ...current, driverFilter: next }));
  const setSortByRemaining = (updater: (current: boolean) => boolean) =>
    setPreferences((current) => ({
      ...current,
      sortByRemaining: updater(current.sortByRemaining),
    }));
  const setShowEmail = (updater: (current: boolean) => boolean) =>
    setPreferences((current) => ({
      ...current,
      showEmail: updater(current.showEmail),
    }));
  const setViewMode = (next: ViewMode) =>
    setPreferences((current) => ({ ...current, viewMode: next }));
  const refreshingAll = useAccountsQuotaDialogStore((state) => state.refreshingAll);

  const { target: routeAccountTarget, activeChat } = useActiveRouteChatContext(presentations);
  const activeTarget = explicitTarget ?? routeAccountTarget;
  const activeTargetKey =
    activeTarget && activeTarget.providerInstanceId !== null
      ? `${activeTarget.environmentId}:${activeTarget.providerInstanceId}`
      : null;

  const resolveAccountUseState = (entry: QuotaAccountEntry) => {
    if (activeChat === null) {
      return {
        modelSelection: null as ModelSelection | null,
        disabledReason: null as string | null,
      };
    }
    if (entry.environmentId !== activeChat.environmentId) {
      return {
        modelSelection: null,
        disabledReason: gt`Belongs to another environment`,
      };
    }
    if (activeChat.isReadOnly) {
      return {
        modelSelection: null,
        disabledReason: gt`This conversation is read-only`,
      };
    }
    if (!entry.connected) {
      return {
        modelSelection: null,
        disabledReason: gt`Environment is disconnected`,
      };
    }
    const providerEntry = activeChat.entries.find(
      (candidate) => candidate.instanceId === entry.provider.instanceId,
    );
    if (!providerEntry || !isProviderInstancePickerReady(providerEntry)) {
      return {
        modelSelection: null,
        disabledReason: gt`Account is not ready to use`,
      };
    }
    const modelSelection = resolveAccountSwitchModelSelection({
      targetEntry: providerEntry,
      settings: activeChat.settings,
      currentSelection: activeChat.currentSelection,
      currentDriver: activeChat.currentDriver,
      draftSelectionForTarget:
        activeChat.composerDraft?.modelSelectionByProvider[entry.provider.instanceId],
      stickySelectionForTarget: stickyModelSelectionByProvider[entry.provider.instanceId],
      stickyOptionsByModel: stickyOptionsByModelByProvider[entry.provider.instanceId],
    });
    if (modelSelection === null) {
      return {
        modelSelection: null,
        disabledReason: gt`No available models for this account`,
      };
    }
    if (!activeChat.supportsProviderSwitchingViaHandoff && activeChat.lockedProvider !== null) {
      if (entry.provider.driver !== activeChat.lockedProvider) {
        return {
          modelSelection,
          disabledReason: gt`Start a new chat to switch providers`,
        };
      }
      if (activeChat.activeRuntimeProviderInstanceId !== null) {
        const currentProvider = activeChat.providers.find(
          (snapshot) => snapshot.instanceId === activeChat.activeRuntimeProviderInstanceId,
        );
        if (
          currentProvider?.continuation?.groupKey &&
          entry.provider.continuation?.groupKey &&
          currentProvider.continuation.groupKey !== entry.provider.continuation.groupKey
        ) {
          return {
            modelSelection,
            disabledReason: gt`Start a new chat to switch providers`,
          };
        }
      }
    }
    if (activeChat.serverThreadModelSelection !== null) {
      const blockReason = getStartedThreadModelChangeBlockReason(
        {
          hasStartedSession: activeChat.hasStartedSession,
          supportsProviderSwitchingViaHandoff: activeChat.supportsProviderSwitchingViaHandoff,
          currentModelSelection: activeChat.serverThreadModelSelection,
          currentProviderInstanceId: activeChat.activeRuntimeProviderInstanceId,
          nextModelSelection: modelSelection,
        },
        m,
      );
      if (blockReason) {
        return {
          modelSelection,
          disabledReason: blockReason.title,
        };
      }
    }
    return { modelSelection, disabledReason: null };
  };

  const handleUseAccount = (entry: QuotaAccountEntry) => {
    if (activeChat === null) return;
    const { modelSelection, disabledReason } = resolveAccountUseState(entry);
    if (disabledReason !== null || modelSelection === null) {
      if (disabledReason) {
        toastManager.add({
          type: "warning",
          title: disabledReason,
        });
      }
      return;
    }
    cancelHeldComposerSend(composerTargetKey(activeChat.composerDraftTarget));
    setComposerDraftModelSelection(activeChat.composerDraftTarget, modelSelection, {
      explicit: true,
      replaceOptions: true,
    });
    setStickyComposerModelSelection(modelSelection);
    if (!activeChat.isLocalDraftThread) {
      void applyThreadModelPick(activeChat.composerDraftTarget);
    }
    onClose();
  };

  const handleOpenProvidersSettings = (entry?: QuotaAccountEntry) => {
    onClose();
    void navigate({
      to: "/settings/providers",
      ...(entry
        ? {
            search: {
              environmentId: entry.environmentId,
              instanceId: entry.provider.instanceId,
            },
          }
        : {}),
    });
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

  const autoRefreshedStaleRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes stale protected quotas from the server when opening the overview
  useEffect(() => {
    if (autoRefreshedStaleRef.current || allEntries.length === 0) return;
    autoRefreshedStaleRef.current = true;
    for (const entry of allEntries) {
      const protection = entry.provider.quotaProtection;
      if (protection && quotaTone(protection) === "unknown" && canRefreshEntry(entry)) {
        void triggerRefreshOne(entry);
      }
    }
  });

  const activeEntryKey =
    activeTargetKey !== null && allEntries.some((entry) => entry.key === activeTargetKey)
      ? activeTargetKey
      : null;

  const toggleExpanded = (key: string) => {
    setPreferences((current) => toggleAccountCardExpanded(current, key));
  };

  const setManualSubscriptionExpiry = (key: string, expiresAt: string | null) => {
    setPreferences((current) => setAccountManualSubscriptionExpiry(current, key, expiresAt));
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

  const driverFilter = resolveEffectiveDriverFilter(preferences.driverFilter, {
    antigravity: antigravityCount,
    codex: codexCount,
    claudeAgent: claudeCount,
    sub2api: sub2ApiCount,
  });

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

  const hasAnyExpanded = sortedEntries.some((entry) =>
    isAccountCardExpanded(preferences, entry.key),
  );
  const toggleAllExpandedLabel = hasAnyExpanded ? gt`Collapse all` : gt`Expand all`;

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
          <Button size="xs" variant="default" onClick={() => handleOpenProvidersSettings()}>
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

        <SharedTooltipTrigger
          label={toggleAllExpandedLabel}
          render={
            <button
              type="button"
              disabled={sortedEntries.length === 0}
              aria-label={toggleAllExpandedLabel}
              onClick={() =>
                setPreferences((current) =>
                  setAllAccountCardsExpanded(
                    current,
                    sortedEntries.map((entry) => entry.key),
                    !hasAnyExpanded,
                  ),
                )
              }
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/60 bg-background/70 text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            />
          }
        >
          {hasAnyExpanded ? (
            <ChevronsDownUpIcon aria-hidden="true" className="size-3.5" />
          ) : (
            <ChevronsUpDownIcon aria-hidden="true" className="size-3.5" />
          )}
        </SharedTooltipTrigger>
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
            {sortedEntries.map((entry) => {
              const isActive = entry.key === activeEntryKey;
              const useDisabledReason = isActive
                ? null
                : resolveAccountUseState(entry).disabledReason;
              return (
                <AccountQuotaItem
                  onClose={onClose}
                  key={entry.key}
                  entry={entry}
                  viewMode={viewMode}
                  now={now}
                  showEmail={showEmail}
                  isActive={isActive}
                  isExpanded={isAccountCardExpanded(preferences, entry.key)}
                  manualSubscriptionExpiresAt={
                    preferences.subscriptionExpiresAtByKey[entry.key] ?? null
                  }
                  showUseButton={activeChat !== null}
                  useDisabledReason={useDisabledReason}
                  onToggleExpanded={toggleExpanded}
                  onSetManualSubscriptionExpiry={setManualSubscriptionExpiry}
                  onRefreshOne={triggerRefreshOne}
                  onUseAccount={handleUseAccount}
                  onOpenSettings={handleOpenProvidersSettings}
                />
              );
            })}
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
          {open ? (
            <AccountsQuotaOverview
              presentation="popover"
              explicitTarget={null}
              onClose={() => {
                setOpen(false);
                if (isMobile) setOpenMobile(false);
              }}
            />
          ) : null}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
