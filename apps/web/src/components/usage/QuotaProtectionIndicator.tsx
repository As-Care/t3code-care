import {
  QUOTA_COPY,
  displayQuotaProtection,
  quotaTone,
  quotaThreshold,
  quotaWindowLabel,
  quotaModelTone,
} from "@t3tools/client-runtime/state/quotaProtection";
import type { QuotaProtectionState, ServerProvider } from "@t3tools/contracts";
import { quotaWindowMatchesModel } from "@t3tools/shared/usageLimits";
import { msg, useMessages } from "gt-react";
import { ShieldAlertIcon, ShieldCheckIcon, ShieldIcon, ShieldQuestionMarkIcon } from "lucide-react";
import { type ReactElement } from "react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cn } from "../../lib/utils";

const status = {
  off: msg("Protection off"),
  active: msg("Protection on"),
  near: msg("Near the threshold"),
  triggered: msg("Quota protection triggered"),
  unknown: QUOTA_COPY.unknown,
} as const;

type Tone = keyof typeof status;
const colors = {
  off: "text-muted-foreground",
  active: "text-info-foreground",
  near: "text-warning-foreground",
  triggered: "text-error-foreground",
  unknown: "text-muted-foreground",
} as const;

export function ProtectionIcon({ tone, className }: { tone: Tone; className?: string }) {
  const Icon =
    tone === "off"
      ? ShieldIcon
      : tone === "unknown"
        ? ShieldQuestionMarkIcon
        : tone === "active"
          ? ShieldCheckIcon
          : ShieldAlertIcon;
  return <Icon aria-hidden className={cn("shrink-0", colors[tone], className)} />;
}

export function protectionMark(
  state: QuotaProtectionState | undefined,
  id: string,
  m: ReturnType<typeof useMessages>,
) {
  if (!state?.policy.enabled) return null;
  const threshold = quotaThreshold(state, id);
  if (threshold === undefined) return null;
  const window = state.windows.find((window) => window.id === id);
  const tone = quotaTone(state, id);
  const label = window?.exempt && window.remaining !== 0 ? m(QUOTA_COPY.exempted) : m(status[tone]);
  return {
    threshold,
    tone,
    textClass:
      tone === "triggered" || tone === "near" || tone === "unknown" ? colors[tone] : undefined,
    barClass: tone === "triggered" ? "bg-error" : tone === "near" ? "bg-warning" : undefined,
    text: [label, m(QUOTA_COPY.threshold) + " " + threshold + "%"].join(" · "),
  };
}

export function ProtectionTick({
  threshold,
  vertical = false,
}: {
  threshold: number;
  vertical?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute rounded-full bg-info ring-1 ring-background forced-colors:outline",
        vertical ? "inset-x-0 h-0.5 translate-y-1/2" : "inset-y-[-2px] w-0.5 -translate-x-1/2",
      )}
      style={vertical ? { bottom: threshold + "%" } : { left: threshold + "%" }}
    />
  );
}

export function protectionHint(
  provider: ServerProvider,
  m: ReturnType<typeof useMessages>,
  model?: string,
) {
  const state = displayQuotaProtection(provider);
  if (!state) return m(QUOTA_COPY.unknown);
  const displayProvider =
    state === provider.quotaProtection ? provider : { ...provider, quotaProtection: state };
  const tone = model === undefined ? quotaTone(state) : quotaModelTone(displayProvider, model);
  return [
    tone === "triggered" ? m(status[tone]) : [m(QUOTA_COPY.title), m(status[tone])].join(" · "),
    ...state.windows.flatMap((window) => {
      if (model !== undefined && !quotaWindowMatchesModel(displayProvider, window, model))
        return [];
      const mark = protectionMark(state, window.id, m);
      return mark
        ? [
            [
              quotaWindowLabel(window, m),
              m(QUOTA_COPY.threshold) + " " + mark.threshold + "%",
              window.exempt && window.remaining !== 0 ? m(QUOTA_COPY.exempted) : null,
            ]
              .filter(Boolean)
              .join(" · "),
          ]
        : [];
    }),
  ].join("\n");
}

export function ProtectionTooltip({
  text,
  children,
}: {
  text: string | undefined;
  children: ReactElement;
}) {
  if (!text) return children;
  return <SharedTooltipTrigger className="whitespace-pre-line" label={text} render={children} />;
}
