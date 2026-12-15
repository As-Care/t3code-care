// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW and positional reads keep provider files bounded and link-free.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type { OrchestrationV2GetSwarmResult, OrchestrationV2SwarmBoard } from "@t3tools/contracts";
import { coordinator, swarmAssignments, swarmMessageHeader } from "@t3tools/shared/swarmMessage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
// Display-only provider fields must not invalidate the roster used by the activity watchdog.
const displayText = Schema.optional(
  Schema.NullOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
);
const decodeMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ created_at: optionalText })),
);
export const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: displayText,
      members: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            conversation_id: Schema.optional(Schema.String),
            model: displayText,
            applied_model: displayText,
            desired_model: displayText,
            role: Schema.optional(Schema.String),
            killed: Schema.optional(Schema.Boolean),
            desired_state: Schema.optional(Schema.String),
            phase: Schema.optional(Schema.String),
            wake_mode: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

const decodePlan = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      goal: Schema.optional(Schema.Struct({ title: optionalText, line: optionalText })),
      tasks: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      threads: Schema.optional(
        Schema.Array(Schema.Struct({ title: Schema.String, tasks: Schema.Array(Schema.String) })),
      ),
    }),
  ),
);
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      seq: Schema.Int.check(Schema.isGreaterThan(0)),
      agent: Schema.String,
      text: Schema.String,
      time: optionalText,
      channel: optionalText,
      kind: optionalText,
    }),
  ),
);

type Message = OrchestrationV2SwarmBoard["messages"][number];

// Preserve task state when the message window slides. Only send the names,
// never the bodies of older messages or participants from another run.
function priorProgress(
  records: readonly Message[],
  retained: number,
  members: OrchestrationV2SwarmBoard["members"],
  live: boolean,
) {
  if (records.length <= retained) return {};
  const known = new Set(members.map((m) => m.name));
  const pending = new Set(members.filter((m) => live && m.state === "working").map((m) => m.name));
  const assigned = new Set<string>();
  const done = new Set<string>();
  for (const [index, record] of records.entries()) {
    const header = swarmMessageHeader(record.text);
    const targets = swarmAssignments(pending, { ...record, ...header });
    if (index < retained) continue;
    if (
      header.done &&
      record.agent !== coordinator &&
      known.has(record.agent) &&
      !assigned.has(record.agent)
    ) {
      done.add(record.agent);
    }
    for (const name of targets) {
      if (known.has(name)) assigned.add(name);
    }
  }
  return assigned.size || done.size ? { prior: { assigned: [...assigned], done: [...done] } } : {};
}

type File = Awaited<ReturnType<typeof antigravityManagedPath>>;

const BOARD_BYTES = 1024 * 1024;
const SNAPSHOT_BYTES = 256 * 1024;

async function readFile(file: File, tail = false) {
  if (!file) return "";
  const handle = await NodeFSP.open(
    file.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== file.info.ino || stat.dev !== file.info.dev) return "";
    if (!tail && stat.size > SNAPSHOT_BYTES) return "";
    // Include the previous byte so a complete first line at the limit survives.
    const clipped = stat.size > BOARD_BYTES;
    const buffer = Buffer.alloc(Math.min(stat.size, BOARD_BYTES + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
    const bytes = buffer.subarray(0, bytesRead);
    if (!clipped) return bytes.toString("utf8");
    const newline = bytes.indexOf(0x0a);
    return newline < 0 ? "" : bytes.toString("utf8", newline + 1);
  } finally {
    await handle.close();
  }
}

type SwarmRun = { readonly live: boolean; readonly start: number; readonly end: number | null };

function parseBoard(
  rosterText: string,
  planText: string,
  boardText: string,
  sessionId: string,
  metadataText: string,
  run: SwarmRun,
): OrchestrationV2SwarmBoard | undefined {
  // Antigravity reuses a conversation directory across runs. Metadata is UTC,
  // but the board uses the provider host's local clock with second precision.
  const start = Math.floor(run.start / 1000) * 1000;
  const end = run.end ?? Infinity;
  const metadata = Option.getOrUndefined(decodeMetadata(metadataText));
  const created = Date.parse(metadata?.created_at ?? "");
  if (created > end) return undefined;
  const roster = Option.getOrUndefined(decodeSwarmRoster(rosterText));
  const plan = Option.getOrUndefined(decodePlan(planText));
  if (
    roster?.members?.coordinator?.conversation_id &&
    roster.members.coordinator.conversation_id !== sessionId
  )
    return undefined;
  const groups = new Map<string, string>();
  for (const group of plan?.threads ?? []) {
    for (const task of group.tasks) groups.set(task, group.title.slice(0, 128));
  }
  const entries = Object.entries(roster?.members ?? {});
  let truncated =
    entries.length > 96 ||
    (!!planText && !plan) ||
    (!!rosterText && !roster) ||
    (!!metadataText && !metadata);
  const members = entries
    .filter(([name]) => {
      if (name.trim() && name.length <= 96) return true;
      truncated = true;
      return false;
    })
    .slice(0, 96)
    .map(([name, member]): OrchestrationV2SwarmBoard["members"][number] => ({
      name,
      role: (member.role ?? "worker").slice(0, 64),
      model: (member.applied_model || member.model || member.desired_model || "").slice(0, 128),
      state:
        member.killed ||
        member.phase === "KILLED" ||
        member.desired_state === "KILLED" ||
        member.phase === "STOPPED" ||
        member.desired_state === "STOPPED"
          ? "stopped"
          : member.wake_mode === "working" &&
              (member.desired_state === undefined || member.desired_state === "RUNNING") &&
              (member.phase === undefined || member.phase === "RUNNING")
            ? "working"
            : member.wake_mode === "mentions" || member.wake_mode === "anything"
              ? "waiting"
              : "idle",
      task:
        plan?.tasks && Object.hasOwn(plan.tasks, name)
          ? (plan.tasks[name] ?? "").slice(0, 512)
          : "",
      group: groups.get(name) ?? "",
    }));
  const records: Message[] = [];
  const sequences = new Set<number>();
  let shared = created < start;
  for (const line of boardText.split("\n").reverse()) {
    if (!line.trim()) continue;
    const record = Option.getOrUndefined(decodeMessage(line));
    if (!record || !record.agent.trim() || record.agent.length > 96) {
      truncated = true;
      continue;
    }
    const time = Date.parse(record.time?.replace(" ", "T") ?? "");
    if (time < start || time > end) {
      shared = true;
      continue;
    }
    if (sequences.has(record.seq)) continue;
    sequences.add(record.seq);
    records.push({
      seq: record.seq,
      agent: record.agent,
      time: (record.time ?? "").slice(0, 48),
      channel: (record.channel ?? "").slice(0, 96),
      brief: record.kind === "brief",
      text: record.text,
    });
  }
  const scoped = shared
    ? records.filter((m) => Number.isFinite(Date.parse(m.time.replace(" ", "T"))))
    : records;
  if (!scoped.length && (shared || !members.length)) return undefined;
  scoped.sort((a, b) => b.seq - a.seq);
  let remaining = 128_000;
  const messages: Message[] = [];
  for (const record of scoped) {
    if (messages.length >= 300 || remaining <= 0) {
      truncated = true;
      break;
    }
    const text = record.text.slice(0, Math.min(remaining, 16_000));
    remaining -= text.length;
    if (text.length !== record.text.length) {
      truncated = true;
      messages.push({ ...record, text: text + "…" });
    } else messages.push(record);
  }
  messages.reverse();
  if (shared) {
    // A shared plan may describe another run. Only live participants can
    // use the roster's current state, and no past run inherits that state.
    const names = new Set(["coordinator"]);
    for (const message of scoped) {
      names.add(message.agent);
      for (const match of message.text.matchAll(/(?:^|[\s,，])@([\p{L}\p{N}_-]+)/gu)) {
        if (match[1]) names.add(match[1]);
      }
    }
    const participants = members
      .filter((member) => names.has(member.name))
      .map((member): typeof member => ({
        ...member,
        state: run.live ? member.state : "idle",
        task: "",
        group: "",
        model: run.live ? member.model : "",
      }));
    return {
      title: "",
      goal: "",
      members: participants,
      ...priorProgress(scoped, messages.length, participants, run.live),
      messages,
      truncated: true,
    };
  }
  return {
    title: (roster?.title || plan?.goal?.title || "").slice(0, 256),
    goal: (plan?.goal?.line ?? "").slice(0, 1024),
    members,
    ...priorProgress(scoped, messages.length, members, run.live),
    messages,
    truncated: truncated || messages.some((message, index) => message.seq !== index + 1),
  };
}

class SwarmReadError extends Schema.TaggedError<SwarmReadError>()("SwarmReadError", {
  cause: Schema.Defect(),
}) {}

export const readAntigravitySwarm = Effect.fn("readAntigravitySwarm")(function* (
  profile: string,
  sessionId: string,
  run: SwarmRun,
  revision?: string,
) {
  const { live } = run;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(sessionId)) return { live: false };
  return yield* Effect.tryPromise({
    catch: (cause) => new SwarmReadError({ cause }),
    try: async (): Promise<OrchestrationV2GetSwarmResult> => {
      const root = await antigravityProfileRoot(profile);
      if (!root) return { live };
      const locate = (name: string) =>
        antigravityManagedPath(
          root,
          ["antigravity-acp", "brain", sessionId, ".system_generated", "swarm", name],
          "file",
        );
      const files = await Promise.all([
        locate("members.json"),
        locate("plan.json"),
        locate("board.jsonl"),
        locate("swarm.json"),
      ]);
      const current = [
        run.live,
        run.start,
        run.end,
        ...files.map((file) =>
          file ? `${file.info.ino}:${file.info.ctimeMs}:${file.info.size}` : "-",
        ),
      ].join("|");
      if (revision === current) return { live, revision };
      const [roster, plan, messages, metadata] = await Promise.all([
        readFile(files[0]),
        readFile(files[1]),
        readFile(files[2], true),
        readFile(files[3]),
      ]);
      const board = parseBoard(roster, plan, messages, sessionId, metadata, run);
      if (!board) return { live };
      const clipped = files.some(
        (file, index) => file && file.info.size > (index === 2 ? BOARD_BYTES : SNAPSHOT_BYTES),
      );
      return { live, revision: current, board: clipped ? { ...board, truncated: true } : board };
    },
  });
});
