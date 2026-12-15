import { coordinator, swarmMessageHeader, swarmAssignments } from "@t3tools/shared/swarmMessage";
import type { OrchestrationV2SwarmBoard } from "@t3tools/contracts";

export type SwarmMember = OrchestrationV2SwarmBoard["members"][number];

export const swarmHint =
  /(?:^|\n)Run \/swarm board (?:\(default shortcut alt\+s\) )?to open the live board\.\s*$/i;

export { swarmCommand } from "@t3tools/shared/swarmMessage";

export { coordinator };

export function swarmTimeline(board: OrchestrationV2SwarmBoard, live = false) {
  const roster = new Map(board.members.map((member) => [member.name, member]));
  const ensure = (name: string) => {
    if (!roster.has(name)) {
      roster.set(name, {
        name,
        role: name === coordinator ? coordinator : "worker",
        state: "idle",
        model: "",
        group: "",
        task: "",
      });
    }
  };
  ensure(coordinator);
  for (const name of board.prior?.assigned ?? []) ensure(name);
  for (const name of board.prior?.done ?? []) ensure(name);
  for (const message of board.messages) ensure(message.agent);
  const events = board.messages.map((message) => {
    if (board.source) {
      const targets = message.target ? [message.target] : [];
      return {
        ...message,
        targets,
        mentions: targets,
        done: message.status === "completed",
        assignments: new Set(message.brief ? targets : []),
      };
    }
    const { targets, done } = swarmMessageHeader(message.text);
    if (message.agent === coordinator && message.brief) {
      for (const name of targets) {
        if (name.length <= 96 && roster.size < 96) ensure(name);
      }
    }
    const mentions = new Set<string>();
    for (const match of message.text.matchAll(/(?:^|[\s,，])@([\p{L}\p{N}_-]+)/gu)) {
      const name = match[1];
      if (!name || name === message.agent || !roster.has(name)) continue;
      mentions.add(name);
    }
    return {
      ...message,
      targets: [...targets].filter((name) => mentions.has(name)),
      mentions: [...mentions],
      done,
      assignments: new Set<string>(),
    };
  });
  const pending = new Set<string>();
  if (live) {
    for (const member of roster.values()) {
      if (member.state === "working") pending.add(member.name);
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (!board.source) event.assignments = swarmAssignments(pending, event);
  }
  return {
    members: [...roster.values()].sort(
      (a, b) => Number(b.name === coordinator) - Number(a.name === coordinator),
    ),
    events,
  };
}

export type SwarmEvent = ReturnType<typeof swarmTimeline>["events"][number];

export function swarmFrame(
  events: readonly SwarmEvent[],
  index: number,
  prior?: OrchestrationV2SwarmBoard["prior"],
) {
  const done = new Set(prior?.done);
  const assigned = new Set(prior?.assigned);
  const briefs = new Map<string, string>();
  const statuses = new Map<string, NonNullable<SwarmMember["status"]>>();
  const seen = new Set([coordinator, ...assigned, ...done]);
  const mentions = new Map<string, Set<string>>();
  const latest = new Map<string, SwarmEvent>();
  for (const event of events.slice(0, index + 1)) {
    const { agent, targets } = event;
    seen.add(agent);
    latest.set(agent, event);
    if (event.status) {
      const worker = event.brief && event.target ? event.target : agent;
      statuses.set(worker, event.status);
      assigned.add(worker);
      done.delete(worker);
    }
    if (event.done) done.add(agent);
    const outgoing = mentions.get(agent) ?? new Set<string>();
    for (const name of event.mentions) {
      seen.add(name);
      outgoing.add(name);
    }
    for (const name of targets) {
      latest.set(name, event);
      if (event.assignments.has(name)) {
        assigned.add(name);
        briefs.set(name, event.text);
        done.delete(name);
      }
    }
    mentions.set(agent, outgoing);
  }
  return { seen, done, assigned, briefs, mentions, latest, statuses, current: events[index] };
}

export type SwarmFrame = ReturnType<typeof swarmFrame>;

export function groupWorkers(
  workers: readonly SwarmMember[],
  key: (member: SwarmMember) => string,
) {
  const groups = new Map<string, SwarmMember[]>();
  for (const worker of workers) {
    const title = key(worker);
    const list = groups.get(title);
    if (list) list.push(worker);
    else groups.set(title, [worker]);
  }
  return groups;
}

export function swarmLayout(
  members: readonly SwarmMember[],
  hive: boolean,
  frame: SwarmFrame,
  latest: boolean,
  selected: string | null,
) {
  const workers = members.filter(
    (member) => member.name !== coordinator && (latest || frame.seen.has(member.name)),
  );
  const nodes = new Map<string, { x: number; y: number }>();
  const cells: { x: number; y: number; title: string; names: string[]; overflow: number }[] = [];
  nodes.set(coordinator, { x: 0, y: -12 });
  if (!hive) {
    const radius = Math.max(150, workers.length * 17);
    workers.forEach((worker, i) => {
      const angle = (i * 2 * Math.PI) / workers.length - Math.PI / 2;
      nodes.set(worker.name, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
    });
    return {
      nodes,
      cells,
      x: -radius - 56,
      y: -radius - 46,
      width: radius * 2 + 112,
      height: radius * 2 + 92,
    };
  }

  const groups = groupWorkers(workers, (member) => member.group);
  const chunks = [...groups];
  cells.push({ x: 0, y: 0, title: coordinator, names: [coordinator], overflow: 0 });
  // Flat-topped hexagons share edges. Keep extra rows within the panel's three columns.
  const slots =
    chunks.length === 2
      ? [
          [-1, 1],
          [1, 1],
        ]
      : [
          [0, -2],
          [-1, 1],
          [1, 1],
          [-1, -1],
          [1, -1],
          [0, 2],
        ];
  chunks.forEach(([title, group], i) => {
    const col = slots[i]?.[0] ?? ((i - 6) % 3) - 1;
    const row = slots[i]?.[1] ?? 4 + Math.floor((i - 6) / 3) * 2 - Math.abs(col);
    const x = col * 166;
    const y = row * 96;
    const names = group.map((worker) => worker.name);
    const priority = ({ name, state }: SwarmMember) => {
      if (name === selected) return 4;
      if (frame.current?.agent === name) return 3;
      if (frame.current?.targets.includes(name)) return 2;
      if (latest && state === "working" && !frame.done.has(name)) return 1;
      return 0;
    };
    const shown =
      group.length <= 5
        ? names
        : group
            .toSorted(
              (a, b) =>
                priority(b) - priority(a) ||
                (frame.latest.get(b.name)?.seq ?? 0) - (frame.latest.get(a.name)?.seq ?? 0),
            )
            .slice(0, 5)
            .map((member) => member.name);
    cells.push({ x, y, title, names, overflow: names.length - shown.length });
    shown.forEach((name, j) => {
      const count = shown.length;
      const first = count > 3 ? Math.ceil(count / 2) : count;
      const secondRow = j >= first;
      const columns = secondRow ? count - first : first;
      const offset = (secondRow ? j - first : j) - (columns - 1) / 2;
      const overflow = secondRow && shown.length < names.length;
      nodes.set(name, {
        x: x + offset * (columns === 3 || overflow ? 56 : 68) - (overflow ? 12 : 0),
        y: y + (count <= 3 ? 10 : secondRow ? 45 : -9),
      });
    });
  });
  const left = Math.min(...cells.map((c) => c.x)) - 112;
  const top = Math.min(...cells.map((c) => c.y)) - 99;
  return {
    nodes,
    cells,
    x: left,
    y: top,
    width: Math.max(...cells.map((c) => c.x)) + 112 - left,
    height: Math.max(...cells.map((c) => c.y)) + 99 - top,
  };
}
