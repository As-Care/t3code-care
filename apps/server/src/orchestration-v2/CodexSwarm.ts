import {
  isOrchestrationV2WorkActive,
  ProviderDriverKind,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2SwarmBoard,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { coordinator, swarmCommand } from "@t3tools/shared/swarmMessage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

type Status = OrchestrationV2Subagent["status"];
type Activity = {
  sequence: number;
  parent_id: string;
  child_id: string;
  occurred_at: string;
  status: Status | null;
  title: string | null;
  model: string | null;
  task: string | null;
  body: string;
  clipped: number;
  snapshot: number;
  replied: number;
};

const cap = (s: string, limit: number) =>
  s.length > limit ? s.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : s;

// The current child row moves when Codex reuses an agent. Keep a compact history in
// the same transaction as that row, independent of the prunable orchestration log.
export const recordSwarmActivity = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: Extract<OrchestrationV2DomainEvent, { type: "subagent.updated" }>,
) {
  const agent = event.payload;
  const { threadId, childThreadId, providerInstanceId: instance, status } = agent;
  if (!childThreadId || threadId === childThreadId) return;
  let root = threadId;
  let run = agent.runId;
  if (run === null) {
    // Native grandchildren have no T3 run. Only follow a recorded parent on this account.
    if (!agent.swarmRootRunId) return;
    const [parent] = yield* sql<{ thread_id: ThreadId; run_id: RunId }>`
      SELECT thread_id, run_id FROM orchestration_v2_swarm_activity
      WHERE child_id = ${threadId} AND status IS NOT NULL AND instance_id = ${instance}
        AND run_id = ${agent.swarmRootRunId} ORDER BY sequence DESC LIMIT 1`;
    if (!parent) return;
    root = parent.thread_id;
    run = parent.run_id;
  }
  const [last] = yield* sql<Pick<Activity, "status" | "body" | "model" | "title" | "replied">>`
    SELECT status, body, model, title, replied FROM orchestration_v2_swarm_activity
    WHERE task_id = ${agent.id} AND run_id = ${run} AND thread_id = ${root}
      AND instance_id = ${instance} AND child_id = ${childThreadId}
    ORDER BY sequence DESC LIMIT 1`;
  let resumed = false;
  if (!last) {
    const [owner] = yield* sql<{ resumed: number }>`
      SELECT EXISTS (SELECT 1 FROM orchestration_v2_swarm_activity WHERE child_id = ${childThreadId}
        AND instance_id = ${instance} AND status IS NOT NULL) AS resumed
      FROM orchestration_v2_projection_runs WHERE run_id = ${run} AND thread_id = ${root}
        AND provider_instance_id = ${instance} AND status <> 'rolled_back'`;
    if (!owner) return;
    resumed = Boolean(owner.resumed);
  }
  const raw = isOrchestrationV2WorkActive(status) ? (agent.progress ?? "") : (agent.result ?? "");
  const body = cap(raw, isOrchestrationV2WorkActive(status) ? 512 : 12000);
  const model = cap(agent.executedModel ?? agent.model ?? "", 128);
  const title = cap(agent.title ?? "", 96);
  // A T3 child can finish without its coordinator ever accepting the result.
  const delivery = agent.completionDelivery?.state;
  const replied = Number(
    !!body &&
      !isOrchestrationV2WorkActive(status) &&
      (agent.origin === "provider_native"
        ? status === "completed"
        : delivery === "acknowledged" || delivery === "delivered" || last?.replied === 1),
  );
  if (
    last &&
    last.replied === replied &&
    last.status === status &&
    last.body === body &&
    last.model === model &&
    last.title === title
  )
    return;
  // A resumed native child carries its original assignment. Its new input arrives separately.
  const task =
    !last && agent.createdBy === "agent" && (!resumed || agent.origin === "app_owned")
      ? cap(agent.prompt, 4000)
      : null;
  const rows = yield* sql`
    INSERT INTO orchestration_v2_swarm_activity
      (event_id,thread_id,run_id,instance_id,parent_id,child_id,task_id,replied,occurred_at,status,title,model,task,body,clipped)
    VALUES (${event.id},${root},${run},${instance},${threadId},${childThreadId},${agent.id},${replied},${DateTime.formatIso(agent.updatedAt)},
      ${status},${title},${model},${task},${body},${Number(body !== raw || (task !== null && task !== agent.prompt))})
    ON CONFLICT(event_id) DO NOTHING RETURNING sequence`;
  if (!last && root === threadId && rows.length) {
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json,'$.hasSwarm',json('true'))
      WHERE run_id = ${run} AND thread_id = ${root} AND provider_instance_id = ${instance}
        AND json_type(payload_json,'$.hasSwarm') IS NULL`;
  }
});

// Only completed, addressed agent input is communication. Do not infer recipients
// from mentions in descriptions, command logs, progress or assistant prose.
export const recordSwarmMessage = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  message: OrchestrationV2ConversationMessage,
) {
  if (!message.text || !message.senderThreadId) return;
  const text = cap(message.text, 4000);
  yield* sql`
    INSERT INTO orchestration_v2_swarm_activity
      (event_id,thread_id,run_id,instance_id,parent_id,child_id,occurred_at,body,clipped)
    SELECT ${"message:" + message.id},thread_id,run_id,instance_id,parent_id,child_id,
           ${DateTime.formatIso(message.createdAt)},${text},${Number(text !== message.text)}
    FROM orchestration_v2_swarm_activity
    WHERE sequence = (
      SELECT sequence FROM orchestration_v2_swarm_activity
      WHERE child_id = ${message.threadId} AND status IS NOT NULL ORDER BY sequence DESC LIMIT 1
    ) AND parent_id = ${message.senderThreadId} AND status IN ('pending','running','waiting')
      AND (${message.runId} IS NULL OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs child
        WHERE child.run_id = ${message.runId} AND child.thread_id = ${message.threadId}
          AND child.provider_instance_id = orchestration_v2_swarm_activity.instance_id
          AND child.status <> 'rolled_back'
      ))
      AND (task IS NULL OR task <> ${text})
    ON CONFLICT(event_id) DO NOTHING`;
});

const memberState = (status: Status) =>
  status === "waiting"
    ? "waiting"
    : isOrchestrationV2WorkActive(status)
      ? "working"
      : status === "idle"
        ? "idle"
        : "stopped";

function buildBoard(
  run: OrchestrationV2Run,
  goal: string,
  rows: readonly Activity[],
  live: boolean,
): OrchestrationV2SwarmBoard {
  const names = new Map<string, string>([[run.threadId, coordinator]]);
  const used = new Set([coordinator]);
  const replies = new Set<string>();
  const members = new Map<string, OrchestrationV2SwarmBoard["members"][number]>();
  const messages: OrchestrationV2SwarmBoard["messages"][number][] = [];
  let truncated = rows.length > 300;
  members.set(coordinator, {
    name: coordinator,
    role: coordinator,
    model: run.modelSelection.model,
    state: live ? "working" : "idle",
    task: "",
    group: "",
  });
  for (const row of rows) {
    if (row.clipped) truncated = true;
    let name = names.get(row.child_id);
    if (!name) {
      if (names.size >= 96) {
        truncated = true;
        continue;
      }
      const label = row.title?.trim().split("/").at(-1)?.trim() || "agent-" + names.size;
      name = label;
      for (let n = 2; used.has(name); n++) name = label + "-" + n;
      used.add(name);
      names.set(row.child_id, name);
    }
    const parent = names.get(row.parent_id);
    if (!parent || parent === name) {
      truncated = true;
      continue;
    }
    const previous = members.get(name);
    const status = row.status ?? previous?.status;
    if (!status) {
      truncated = true;
      continue;
    }
    const brief = Boolean(!row.snapshot && row.task && isOrchestrationV2WorkActive(status));
    const sent = row.status === null || brief;
    if (isOrchestrationV2WorkActive(status)) replies.delete(name);
    const reply = !!row.replied && !replies.has(name);
    if (reply) replies.add(name);
    const task = cap(row.task || previous?.task || (sent ? row.body : ""), 1000);
    members.set(name, {
      name,
      role: "worker",
      parent,
      model: row.model || previous?.model || "",
      status,
      state: memberState(status),
      task,
      group: parent === coordinator ? "" : parent,
    });
    const text = brief ? row.task! : row.body;
    messages.push({
      seq: row.sequence,
      time: row.occurred_at,
      agent: sent ? parent : name,
      ...(sent ? { target: name } : reply ? { target: parent } : {}),
      ...(row.status ? { status: row.status } : {}),
      text,
      channel: "",
      brief,
    });
  }
  // Give the most recent results priority when many workers report long outputs.
  let remaining = 128000;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.text.length > remaining) {
      messages[i] = { ...message, text: remaining > 0 ? cap(message.text, remaining) : "" };
      truncated = true;
    }
    remaining -= messages[i]!.text.length;
  }
  return {
    source: ProviderDriverKind.make("codex"),
    title: "",
    goal,
    members: [...members.values()],
    messages,
    truncated,
  };
}

export const readCodexSwarm = Effect.fn("CodexSwarm.read")(function* (
  sql: SqlClient.SqlClient,
  run: OrchestrationV2Run,
  live: boolean,
  revision?: string,
) {
  const scope = sql`thread_id = ${run.threadId} AND run_id = ${run.id} AND instance_id = ${run.providerInstanceId}`;
  const [head] = yield* sql<{
    sequence: number;
  }>`SELECT sequence FROM orchestration_v2_swarm_activity
    WHERE ${scope} ORDER BY sequence DESC LIMIT 1`.pipe(NodeSqliteClient.readOnly);
  if (!head) return { live };
  const delivering =
    run.delegatedCompletion?.disposition === "open" && run.delegatedCompletion.delivery !== null;
  const key = `codex-${head.sequence}-${run.status}-${Number(delivering)}`;
  if (revision === key + "-active") return { live: true, revision };
  if (!live && revision === key + "-ended") return { live: false, revision };
  // Include the assignment and final state of quiet workers even if a noisy
  // worker has pushed them outside the recent activity window.
  const rows = yield* sql<Activity>`
    WITH scoped AS (
      SELECT sequence,child_id,status,row_number() OVER (ORDER BY sequence) AS ordinal FROM orchestration_v2_swarm_activity
      WHERE ${scope} AND sequence <= ${head.sequence}
    ), workers AS (
      SELECT min(sequence) AS first,max(sequence) AS last FROM scoped
      WHERE status IS NOT NULL GROUP BY child_id ORDER BY first LIMIT 96
    ), recent AS (SELECT sequence FROM scoped ORDER BY sequence DESC LIMIT 301)
    SELECT scoped.ordinal AS sequence,a.parent_id,a.child_id,a.occurred_at,a.status,a.title,a.model,a.task,
      a.body,a.clipped,a.replied,a.event_id LIKE 'snapshot:%' AS snapshot
    FROM scoped JOIN orchestration_v2_swarm_activity a USING(sequence)
    WHERE a.sequence IN (
      SELECT first FROM workers UNION SELECT last FROM workers UNION SELECT sequence FROM recent
    ) ORDER BY a.sequence`.pipe(NodeSqliteClient.readOnly);
  const [request] = yield* sql<{
    goal: string;
  }>`SELECT substr(json_extract(payload_json,'$.text'),1,2000) AS goal
    FROM orchestration_v2_projection_messages WHERE thread_id = ${run.threadId} AND message_id = ${run.userMessageId}`.pipe(
    NodeSqliteClient.readOnly,
  );
  const board = buildBoard(run, request?.goal?.replace(swarmCommand, "").trim() ?? "", rows, live);
  const active = board.members.some((m) => m.status && isOrchestrationV2WorkActive(m.status));
  const following = live || active || delivering;
  return { live: following, revision: key + (following ? "-active" : "-ended"), board };
});
