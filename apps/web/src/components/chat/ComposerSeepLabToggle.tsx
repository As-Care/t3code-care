import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, SeepLabThreadState, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FlaskConicalIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { seepLabGetThreadState, seepLabSetThreadState } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const DRAFT_LAB_PREFIX_RE = /^\s*(?:lab\s*[:：]|实验：|进入实验：)\s*/i;

export function ComposerSeepLabToggle(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  runSyncKey: string;
  prompt: string;
  disabled: boolean;
  onPromptEdit: (edit: (prompt: string) => string) => void;
}) {
  const { environmentId, threadId, runSyncKey, prompt, disabled, onPromptEdit } = props;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const enabled = settings?.seepLabEnabled === true;
  const repoPath = settings?.seepLabRepoPath?.trim() ?? "";
  const canToggle = useAtomValue(seepLabSetThreadState.permissionAtom(environmentId));
  const writeState = useAtomCommand(seepLabSetThreadState);

  const [serverState, setServerState] = useState<{
    readonly key: string;
    readonly value: SeepLabThreadState;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const stateKey = threadId ? `${environmentId}:${threadId}` : null;
  const fetchKey = stateKey ? `${stateKey}:${runSyncKey}:${repoPath}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs in-memory server lab state for the active thread after thread/run/path changes
  useEffect(() => {
    if (!enabled || !threadId || !stateKey || !fetchKey) return;
    let cancelled = false;
    void runAtomCommand(
      registry,
      seepLabGetThreadState,
      { environmentId, input: { threadId } },
      { label: seepLabGetThreadState.label, reportFailure: false, reportDefect: false },
    ).then((result) => {
      if (cancelled || result._tag !== "Success") return;
      setServerState({ key: stateKey, value: result.value });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, environmentId, fetchKey, registry, stateKey, threadId]);

  if (!enabled) return null;

  const currentServerState = serverState?.key === stateKey ? serverState.value : null;
  const isDraft = threadId === null;
  const draftActive = isDraft && DRAFT_LAB_PREFIX_RE.test(prompt);
  const active = isDraft ? draftActive : currentServerState?.active === true;
  const configured = isDraft
    ? repoPath.length > 0
    : (currentServerState?.configured ?? repoPath.length > 0);

  const handleToggle = () => {
    if (disabled || busy) return;
    if (isDraft) {
      onPromptEdit((current) =>
        DRAFT_LAB_PREFIX_RE.test(current)
          ? current.replace(DRAFT_LAB_PREFIX_RE, "")
          : `lab: ${current}`,
      );
      return;
    }
    if (!canToggle) return;
    setBusy(true);
    void writeState({ environmentId, input: { threadId, active: !active } })
      .then((result) => {
        if (result._tag === "Success" && stateKey) {
          setServerState({ key: stateKey, value: result.value });
        }
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const tooltipText = !configured
    ? gt`Seep Lab mode is enabled, but no valid SYSTEM.md was found. Set the Seep repository path in Settings → Labs.`
    : active
      ? gt`Lab mode is active for this thread. Click to exit, or send "exit lab".`
      : gt`Enable Seep Lab mode for this thread (or prefix your message with "lab:").`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            size="sm"
            aria-pressed={active}
            aria-label={gt`Toggle Seep Lab mode`}
            disabled={disabled || busy || (!isDraft && !canToggle)}
            data-chat-seep-lab-toggle="true"
            data-seep-lab-active={active ? "true" : "false"}
            onClick={handleToggle}
            className={cn(active && "border-border bg-accent text-accent-foreground")}
          >
            <ComposerControlIcon
              icon={FlaskConicalIcon}
              className={cn(active && "text-foreground")}
            />
            <span data-composer-control-label>{gt({ context: "Seep Lab mode toggle" })`Lab`}</span>
          </ComposerControl>
        }
      />
      <TooltipPopup side="top">{tooltipText}</TooltipPopup>
    </Tooltip>
  );
}
