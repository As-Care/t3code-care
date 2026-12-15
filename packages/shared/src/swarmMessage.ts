import type { OrchestrationV2Run, OrchestrationV2Subagent } from "@t3tools/contracts";

export function markCodexSwarmRun(
  runs: readonly OrchestrationV2Run[],
  child: OrchestrationV2Subagent,
) {
  if (
    child.driver !== "codex" ||
    !child.runId ||
    !child.childThreadId ||
    child.remoteChild ||
    child.childThreadId === child.threadId
  )
    return runs;
  const run = runs.find((entry) => entry.id === child.runId);
  if (
    !run ||
    run.hasSwarm ||
    run.status === "rolled_back" ||
    run.threadId !== child.threadId ||
    run.providerInstanceId !== child.providerInstanceId
  )
    return runs;
  return runs.map((entry) => (entry === run ? { ...run, hasSwarm: true as const } : entry));
}

export const swarmCommand = /^\s*\/\u2060?swarm(?=\s|$)/iu;

export const coordinator = "coordinator";

export function swarmMessageHeader(text: string) {
  const header = text.match(/^(?:\s*@[\p{L}\p{N}_-]+[,，]?)+/u)?.[0] ?? "";
  const targets = new Set<string>();
  for (const match of header.matchAll(/@([\p{L}\p{N}_-]+)/gu)) {
    if (match[1]) targets.add(match[1]);
  }
  return { targets, done: /^\s*[:：]?\s*\[done\]/i.test(text.slice(header.length)) };
}

// Walk backwards. A plain reply can be an acknowledgement, so only treat it as a
// new task if the worker reports completion later or is currently working.
export function swarmAssignments(
  pending: Set<string>,
  event: { agent: string; done: boolean; brief: boolean; targets: Iterable<string> },
) {
  const assignments = new Set<string>();
  if (event.agent !== coordinator) {
    if (event.done) pending.add(event.agent);
  } else if (!event.done) {
    for (const name of event.targets) {
      if (name === coordinator) continue;
      if (event.brief || pending.has(name)) assignments.add(name);
      pending.delete(name);
    }
  }
  return assignments;
}
