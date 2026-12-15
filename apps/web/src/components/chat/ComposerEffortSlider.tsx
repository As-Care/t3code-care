import { Slider } from "@base-ui/react/slider";
import { selectableProviderOptionChoices } from "@t3tools/client-runtime/model-traits";
import type { ProviderDriverKind, SelectProviderOptionDescriptor } from "@t3tools/contracts";
import { DEFAULT_VARIANT_CHOICE_ID } from "@t3tools/shared/model";
import { InfinityIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const rank = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const modes = new Set(["default", DEFAULT_VARIANT_CHOICE_ID, "ultracode", "ultrathink"]);

function effortScale(descriptor: SelectProviderOptionDescriptor) {
  const choices = selectableProviderOptionChoices(descriptor);
  const levels = choices.filter(({ id }) => !modes.has(id) && id !== "persistent");
  // Some ACP agents list their levels high to low. Keep their custom levels in relative order.
  const known = levels.map(({ id }) => rank.indexOf(id)).filter((i) => i >= 0);
  if (known.length > 1 && known[0]! > known.at(-1)!) levels.reverse();
  const persistent = choices.find(({ id }) => id === "persistent");
  return { levels, persistent, steps: persistent ? [...levels, persistent] : levels };
}

function toneForStep(provider: ProviderDriverKind, id: string, fromEnd: number) {
  if (provider === "codex") {
    if (id === "persistent" || id === "ultra") return id;
    return "blue";
  }
  return fromEnd === 0 ? "persistent" : fromEnd === 1 ? "ultra" : "blue";
}

export function effortAccent(
  provider: ProviderDriverKind,
  descriptor: SelectProviderOptionDescriptor,
  value: string | null,
) {
  const { steps } = effortScale(descriptor);
  const index = steps.findIndex((step) => step.id === value);
  if (steps.length < 2 || index < 0) return undefined;
  const tone = toneForStep(provider, steps[index]!.id, steps.length - 1 - index);
  return tone === "blue" ? undefined : tone;
}

export function ComposerEffortSlider(props: {
  provider: ProviderDriverKind;
  descriptor: SelectProviderOptionDescriptor;
  value: string;
  onPick: (id: string) => void;
}) {
  const { provider, descriptor, value, onPick } = props;
  const { levels, persistent, steps } = effortScale(descriptor);
  const [previous, setPrevious] = useState<string | null>(null);
  // Only commit on release. Every model pick can write to an active remote thread.
  const [preview, setPreview] = useState<number | null>(null);
  if (steps.length < 2) return null;
  const last = steps.length - 1;
  const current = steps.findIndex((step) => step.id === value);
  const position = preview ?? current;
  const index = Math.round(position);
  const active = steps[index];
  const shown = active ?? descriptor.options.find((option) => option.id === value);
  const label = shown?.label ?? descriptor.label;
  const tone = active ? toneForStep(provider, active.id, last - index) : "blue";
  const merged = persistent && active === persistent;

  function pick(id: string) {
    if (id === value) return;
    if (id === persistent?.id && current >= 0) setPrevious(value);
    onPick(id);
  }

  return (
    <div
      className="composer-effort @container mx-auto flex min-w-40 max-w-76 flex-1 items-center gap-2 px-1 max-sm:order-last max-sm:max-w-none max-sm:basis-full"
      data-effort-tone={tone}
      data-sliding={preview !== null && !Number.isInteger(preview) ? "" : undefined}
    >
      <span
        aria-hidden
        className="grid max-w-1/3 shrink-0 overflow-hidden text-center text-xs font-medium motion-safe:transition-colors motion-safe:duration-200 @max-[14rem]:hidden"
      >
        {steps.map((step) => (
          <span
            key={step.id}
            className={cn(
              "col-start-1 row-start-1 truncate motion-safe:transition-[opacity,translate] motion-safe:duration-200 motion-safe:ease-drawer",
              step !== active && "opacity-0 motion-safe:translate-y-1",
            )}
          >
            {step.label}
          </span>
        ))}
        {!active && (
          <span className="col-start-1 row-start-1 truncate text-muted-foreground">{label}</span>
        )}
      </span>
      <div className="relative min-w-0 flex-1">
        <Slider.Root
          min={0}
          max={last}
          step={0.01}
          largeStep={1}
          value={Math.max(0, position)}
          thumbAlignment="edge"
          onValueChange={(next, details) => {
            if (details.reason === "drag") setPreview(next);
            if (details.reason === "track-press") setPreview(Math.round(next));
          }}
          onValueCommitted={(next, details) => {
            setPreview(null);
            if (details.event.type.endsWith("cancel")) return;
            // Arrow keys and assistive input should advance a full level, even with a fine drag step.
            const discrete = details.reason === "keyboard" || details.reason === "input-change";
            const step = discrete
              ? next > current
                ? Math.ceil(next)
                : Math.floor(next)
              : Math.round(next);
            const choice = steps[step];
            if (choice) pick(choice.id);
          }}
        >
          <Slider.Control
            // Without a provider default the thumb starts at zero. A tap there does not change its numeric value.
            onPointerUp={(event) => {
              if (
                current < 0 &&
                preview === null &&
                event.currentTarget.hasPointerCapture(event.pointerId)
              )
                pick(steps[0]!.id);
            }}
            className="relative flex h-7 w-full cursor-pointer touch-none items-center select-none"
          >
            <Slider.Track
              className="composer-effort-track h-5 w-full rounded-full bg-foreground/10 ring-1 ring-foreground/5 ring-inset forced-colors:border"
              style={{
                clipPath:
                  persistent && !merged
                    ? `inset(0 calc((100% - 1.5rem) / ${last}) 0 0 round 1rem)`
                    : "inset(0 round 1rem)",
              }}
            >
              <Slider.Indicator
                className={cn(
                  "composer-effort-fill overflow-hidden forced-colors:bg-[Highlight]",
                  !active && "opacity-0",
                )}
              >
                {tone !== "blue" && <span aria-hidden className="composer-effort-stars" />}
              </Slider.Indicator>
              <div
                aria-hidden
                className={cn(
                  "absolute inset-y-0 inset-x-2.5 flex items-center justify-between motion-safe:transition-opacity",
                  tone !== "blue" && "opacity-0",
                )}
              >
                {steps.map((step, i) => (
                  <span
                    key={step.id}
                    className={cn(
                      "size-1 rounded-full",
                      i <= position ? "bg-white/45" : "bg-foreground/25",
                    )}
                  />
                ))}
              </div>
            </Slider.Track>
            <Slider.Thumb
              aria-label={descriptor.label}
              aria-valuetext={label}
              className={cn(
                "composer-effort-thumb size-6 cursor-grab rounded-full border border-black/10 bg-white shadow-sm outline-none has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-inset active:cursor-grabbing",
                !active && "opacity-0 has-focus-visible:opacity-100",
              )}
            />
          </Slider.Control>
        </Slider.Root>
        {persistent && (
          <SharedTooltipTrigger
            label={persistent.label}
            render={
              <button
                type="button"
                aria-label={persistent.label}
                aria-pressed={value === persistent.id}
                className={cn(
                  "absolute end-0 top-1/2 z-2 flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-[scale,background-color,border-color,color] motion-safe:duration-200 motion-safe:hover:scale-105 motion-safe:active:scale-90",
                  merged
                    ? "border-black/10 bg-white shadow-sm"
                    : "border-border bg-popover text-muted-foreground hover:text-foreground",
                )}
                onClick={() =>
                  pick(
                    value === persistent.id
                      ? (levels.find((step) => step.id === previous) ?? levels.at(-1)!).id
                      : persistent.id,
                  )
                }
              />
            }
          >
            <InfinityIcon aria-hidden className="size-4" />
          </SharedTooltipTrigger>
        )}
      </div>
    </div>
  );
}
