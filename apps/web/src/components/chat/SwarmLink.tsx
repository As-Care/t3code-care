import type { RunId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { InlineButton } from "../ui/button";

export function SwarmLink({
  threadRef,
  sourceThreadId,
  runId,
  command = false,
  automatic = false,
}: {
  threadRef: ScopedThreadRef;
  sourceThreadId: ThreadId;
  runId: RunId;
  command?: boolean;
  automatic?: boolean;
}) {
  const gt = useGT();
  const projection = useQuietThreadProjection({
    ...threadRef,
    threadId: sourceThreadId,
  })?.projection;
  const providers = useEnvironmentProviders();
  const run = projection?.runs.find((entry) => entry.id === runId);
  if (run?.status === "rolled_back") return null;
  if (command) {
    const driver =
      projection?.providerThreads.find((entry) => entry.id === run?.providerThreadId)?.driver ??
      providers
        .get(threadRef.environmentId)
        ?.find((entry) => entry.instanceId === run?.providerInstanceId)?.driver;
    if (automatic ? driver !== undefined && driver !== "codex" : driver !== "antigravity")
      return null;
  }
  return (
    <div className="my-1.5 px-1 text-sm">
      <InlineButton
        onClick={() =>
          useRightPanelStore.getState().openSwarm(threadRef, sourceThreadId, runId, run?.ordinal)
        }
      >
        <span aria-hidden="true">🐝</span>
        <span className="ms-1 text-info-foreground">{gt`Open the Swarm UI`}</span>
      </InlineButton>
    </div>
  );
}
