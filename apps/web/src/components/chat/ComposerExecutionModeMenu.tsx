import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { RuntimeMode } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { memo, use, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  RuntimeModeLimitsTargetContext,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import type { RuntimeModeOption } from "./ComposerFooterControls";
import { focusRequestedPermission, useComposerMenuProps } from "./composerEventScope";
import { resolveRuntimeModeOption } from "./runtimeModeConfig";

function ExecutionModePopupBody(props: {
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  readonly onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  useProviderRuntimeModeLimits(use(RuntimeModeLimitsTargetContext), "picker");
  return (
    <div data-composer-execution-mode-menu className="flex w-76 flex-col gap-1 p-1.5">
      <div className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
        <T>How should agent actions be approved?</T>
      </div>
      <MenuPrimitive.RadioGroup
        aria-label={gt`Execution mode`}
        value={props.runtimeMode}
        onValueChange={(value: RuntimeMode) => {
          if (value !== props.runtimeMode) {
            props.onRuntimeModeChange(value);
          }
        }}
        className="flex flex-col gap-0.5"
      >
        {props.runtimeModeOptions.map((option) => {
          const OptionIcon = option.icon;
          const isSelected = option.mode === props.runtimeMode;
          const isFullAccess = option.mode === "full-access";
          return (
            <MenuPrimitive.RadioItem
              key={option.mode}
              value={option.mode}
              disabled={option.disabledReason !== undefined}
              label={option.label}
              closeOnClick
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors data-disabled:cursor-not-allowed data-disabled:opacity-45 data-highlighted:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                isSelected && "bg-accent/55",
              )}
            >
              <OptionIcon
                aria-hidden="true"
                className={cn(
                  "mt-0.5 size-4 shrink-0",
                  isFullAccess ? "text-warning-foreground" : "text-foreground/80",
                )}
              />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span
                  className={cn(
                    "text-sm leading-5 font-medium",
                    isFullAccess ? "text-warning-foreground" : "text-foreground",
                  )}
                >
                  {option.label}
                </span>
                <span
                  className={cn(
                    "text-xs leading-4",
                    isFullAccess ? "text-warning-foreground/80" : "text-muted-foreground",
                  )}
                >
                  {option.disabledReason ?? option.description}
                </span>
              </div>
              {isSelected ? (
                <CheckIcon aria-hidden="true" className="mt-1 size-4 shrink-0 text-foreground/85" />
              ) : null}
            </MenuPrimitive.RadioItem>
          );
        })}
      </MenuPrimitive.RadioGroup>
    </div>
  );
}

/**
 * Always-visible execution / approval mode menu mounted next to the composer attach button.
 * Reuses the active provider's native runtimeMode options so both Antigravity and Codex work.
 */
export const ComposerExecutionModeMenu = memo(function ComposerExecutionModeMenu(props: {
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  readonly disabled?: boolean;
  readonly onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (props.runtimeModeOptions.length === 0) return null;

  const activeOption =
    props.runtimeModeOptions.find((option) => option.mode === props.runtimeMode) ??
    resolveRuntimeModeOption("approval-required", messages);
  const ActiveIcon = activeOption.icon;
  const isFullAccess = activeOption.mode === "full-access";

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusRequestedPermission(isOpen, triggerRef.current)}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  ref={triggerRef}
                  disabled={props.disabled}
                  data-composer-shortcut="composer.mode"
                  data-composer-execution-mode={activeOption.mode}
                  size="sm"
                  className={cn(
                    "rounded-full bg-muted/65 px-2.5 text-xs hover:bg-muted data-popup-open:bg-muted @max-[40rem]/composer-footer:size-7 @max-[40rem]/composer-footer:px-0",
                    isFullAccess &&
                      "bg-warning/15 text-warning-foreground hover:bg-warning/20 data-popup-open:bg-warning/20",
                  )}
                  aria-label={gt`Permissions: ${{ mode: activeOption.label }}`}
                />
              }
            />
          }
        >
          <ComposerControlIcon
            icon={ActiveIcon}
            size="sm"
            className={isFullAccess ? "text-warning-foreground" : "text-current"}
          />
          <span className="max-w-32 truncate @max-[40rem]/composer-footer:hidden">
            {activeOption.label}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3 opacity-60 @max-[40rem]/composer-footer:hidden"
          />
        </TooltipTrigger>
        <TooltipPopup side="top">
          {gt`Permissions: ${{ mode: activeOption.label }}. ${{ description: activeOption.description }}`}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" side="top" sideOffset={8} {...composerFloatingLayerProps}>
        <ExecutionModePopupBody
          runtimeMode={props.runtimeMode}
          runtimeModeOptions={props.runtimeModeOptions}
          onRuntimeModeChange={props.onRuntimeModeChange}
        />
      </MenuPopup>
    </Menu>
  );
});
