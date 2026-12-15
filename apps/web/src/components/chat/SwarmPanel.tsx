import { useAtomValue } from "@effect/atom-react";
import {
  QUOTA_COPY,
  quotaAccounts,
  quotaAccountName,
  quotaRequestLabel,
} from "@t3tools/client-runtime/state/quotaProtection";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2SwarmBoard,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SkipBackIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { environmentPresentations, useEnvironmentPresentation } from "../../state/presentation";
import { useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import { openQuotaProtection } from "../usage/QuotaProtectionDialog";
import { ProtectionIcon } from "../usage/QuotaProtectionIndicator";
import { Bee, SwarmGraph } from "./SwarmGraph";
import {
  coordinator,
  groupWorkers,
  swarmFrame,
  swarmTimeline,
  type SwarmEvent,
  type SwarmMember,
} from "./swarm.logic";

type Tab = "overview" | "board" | "members" | "graph";
const tabs = ["overview", "board", "members", "graph"] as const;

const activityLabels = {
  idle: msg("Standing by"),
  pending: msg("Pending"),
  running: msg("Working"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  interrupted: msg("Interrupted"),
};

function eventTime(time: string) {
  if (!time.endsWith("Z")) return time;
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return time;
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .replace("T", " ");
}

function MessageHeading({ event }: { event: SwarmEvent }) {
  const gt = useGT();
  const m = useMessages();
  const agent = (name: string) =>
    name === coordinator
      ? gt({ context: "swarm coordinator handle in message header" })`coordinator`
      : name;
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs">
      <span className="truncate font-semibold text-foreground">{agent(event.agent)}</span>
      {event.targets.length > 0 && (
        <>
          <ArrowRightIcon className="size-3 shrink-0" />
          <span className="min-w-0 truncate">
            {event.targets.map((name) => "@" + agent(name)).join(" ")}
          </span>
        </>
      )}
      {event.status && (
        <span
          className={cn(
            "shrink-0 rounded-md px-1.5 py-0.5 text-2xs",
            event.status === "failed"
              ? "bg-destructive/10 text-destructive-foreground"
              : event.status === "completed"
                ? "bg-success/10 text-success-foreground"
                : "bg-muted text-muted-foreground",
          )}
        >
          {m(activityLabels[event.status])}
        </span>
      )}
      <span className="ms-auto shrink-0 text-2xs tabular-nums text-muted-foreground">
        #{event.seq} · {eventTime(event.time).slice(5, 16)}
      </span>
    </div>
  );
}

function MessageBody({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let start = 0;
  for (const match of text.matchAll(/(`[^`\n]+`|@[\p{L}\p{N}_-]+)/gu)) {
    if (parts.length >= 128) break;
    parts.push(
      text.slice(start, match.index),
      <code key={match.index} className="rounded bg-foreground/6 px-0.5 text-info-foreground">
        {match[0].replace(/^`|`$/g, "")}
      </code>,
    );
    start = match.index + match[0].length;
  }
  return (
    <p className="mt-1.5 text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
      {parts}
      {text.slice(start)}
    </p>
  );
}

function Avatar({ index }: { index: number }) {
  return (
    <span className="block size-8 shrink-0 rounded-lg bg-muted p-0.5">
      <Bee index={index} leader={index === 0} />
    </span>
  );
}

function Board({
  events,
  members,
  show,
}: {
  events: readonly SwarmEvent[];
  members: readonly SwarmMember[];
  show: (event: SwarmEvent) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const term = search.trim().toLowerCase();
  const matches = events.filter(
    (e) => !term || `#${e.seq} @${e.agent} ${e.channel} ${e.text}`.toLowerCase().includes(term),
  );
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <div className="flex-1">
          <Input
            size="compact"
            type="search"
            placeholder={gt`Search`}
            aria-label={gt`Search`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Button
          size="compact"
          variant="ghost"
          onClick={() => {
            const list = scroll.current;
            if (list) list.scrollTop = list.scrollHeight;
          }}
          disabled={!matches.length}
        >
          <ArrowDownIcon />
          {gt`Latest`}
        </Button>
      </div>
      <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2">
        {!matches.length && (
          <div className="p-4 text-center text-xs text-muted-foreground">{gt`No messages`}</div>
        )}
        {matches.map((event) => (
          <div key={event.seq} className="flex gap-2 border-b py-3 last:border-none">
            <Avatar index={members.findIndex((m) => m.name === event.agent)} />
            <div className="min-w-0 flex-1">
              <button
                type="button"
                className="block w-full cursor-pointer text-start text-muted-foreground hover:text-foreground"
                aria-expanded={expanded === event.seq}
                onClick={() => setExpanded(expanded === event.seq ? null : event.seq)}
              >
                <MessageHeading event={event} />
                <div className={cn("text-foreground", expanded !== event.seq && "line-clamp-4")}>
                  <MessageBody
                    text={
                      expanded === event.seq || event.text.length <= 640
                        ? event.text
                        : event.text.slice(0, 640) + "…"
                    }
                  />
                </div>
              </button>
              <div className="mt-1.5 flex items-center justify-between text-2xs text-muted-foreground">
                <span>{event.channel && "#" + event.channel}</span>
                <InlineButton tone="muted" onClick={() => show(event)}>
                  {gt`Show in graph`}
                  <ChevronRightIcon className="size-3" />
                </InlineButton>
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function Roster({
  members,
  events,
  prior,
  overview,
  goal,
  live,
  show,
}: {
  members: readonly SwarmMember[];
  events: readonly SwarmEvent[];
  prior: OrchestrationV2SwarmBoard["prior"];
  overview: boolean;
  goal: string;
  live: boolean;
  show: (name: string) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const [activeFilter, setFilter] = useState<string | null>(null);
  const filter = members.some((member) => member.name === activeFilter) ? activeFilter : null;
  const frame = swarmFrame(events, events.length - 1, prior);
  const m = useMessages();
  const statuses = {
    working: gt`Working`,
    waiting: gt`Waiting`,
    idle: gt`Standing by`,
    stopped: gt`Retired`,
  };
  const term = search.toLowerCase().trim();
  const filtered = members.filter((member) =>
    overview
      ? !filter || filter === member.name
      : !term ||
        `@${member.name} ${member.name === coordinator ? gt`Coordinator` : ""} ${member.task} ${member.model}`
          .toLowerCase()
          .includes(term),
  );
  const workers = filtered.filter((m) => m.name !== coordinator);
  const status = (member: SwarmMember) =>
    member.status
      ? m(activityLabels[member.status])
      : frame.done.has(member.name)
        ? gt`Completed`
        : !live && member.state !== "stopped"
          ? statuses.idle
          : statuses[member.state];
  const groups = groupWorkers(workers, (member) => {
    if (overview) return member.group || (member.parent ? gt`Members` : gt`Other`);
    if (member.status) return status(member);
    if (member.state === "stopped") return statuses.stopped;
    return live && member.state === "working" && !frame.done.has(member.name)
      ? gt({ context: "swarm member group" })`Active`
      : statuses.idle;
  });
  const row = (member: SwarmMember) => {
    const latest = frame.latest.get(member.name);
    const task = member.task || frame.briefs.get(member.name);
    const done = frame.done.has(member.name);
    return (
      <button
        key={member.name}
        type="button"
        onClick={() => show(member.name)}
        className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg p-2 text-start hover:bg-foreground/5"
      >
        <Avatar index={members.indexOf(member)} />
        <div className="min-w-0 flex-1 space-y-1 text-xs">
          <div className="flex items-center gap-2">
            <span className="truncate font-semibold">
              {member.name === coordinator ? gt`Coordinator` : "@" + member.name}
            </span>
            <span
              className={cn(
                "shrink-0 text-2xs",
                member.status === "failed"
                  ? "text-destructive-foreground"
                  : done
                    ? "text-success-foreground"
                    : live && member.state === "working"
                      ? "text-info-foreground"
                      : "text-muted-foreground",
              )}
            >
              {status(member)}
            </span>
            <span className="ms-auto min-w-0 truncate text-2xs text-muted-foreground">
              {member.model}
            </span>
          </div>
          {task && <p className="line-clamp-2 [overflow-wrap:anywhere]">{task}</p>}
          {latest && <p className="truncate text-muted-foreground">{latest.text}</p>}
        </div>
      </button>
    );
  };
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-xs">
      {overview ? (
        <>
          {goal && (
            <div className="space-y-1 rounded-xl border bg-muted/35 p-3">
              <h4 className="font-semibold text-muted-foreground">{gt`Goal`}</h4>
              <p className="leading-relaxed [overflow-wrap:anywhere]">{goal}</p>
            </div>
          )}
          <div className="flex items-center gap-2 rounded-lg border p-2.5">
            <span className="font-semibold">{gt`Tasks done`}</span>
            <progress
              className="h-1.5 min-w-0 flex-1 accent-success"
              max={Math.max(1, workers.length)}
              value={workers.filter((m) => frame.done.has(m.name)).length}
            />
            <span className="tabular-nums">
              {workers.filter((m) => frame.done.has(m.name)).length}/{workers.length}
            </span>
          </div>
          <h4 className="font-semibold">{gt({ context: "swarm work groups" })`Threads`}</h4>
        </>
      ) : (
        <Input
          size="compact"
          type="search"
          placeholder={gt`Search members`}
          aria-label={gt`Search members`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {!overview && filtered.filter((m) => m.name === coordinator).map(row)}
      {[...groups].map(([group, list]) => (
        <details
          key={group}
          open={overview || group !== statuses.stopped || groups.size === 1 || Boolean(term)}
          className="rounded-xl border bg-muted/20 p-1.5"
        >
          <summary className="cursor-pointer p-1.5 font-medium">
            {group}{" "}
            <span className="text-muted-foreground">
              {overview
                ? ` ${list.filter((m) => frame.done.has(m.name)).length}/${list.length}`
                : list.length}
            </span>
          </summary>
          {list.map(row)}
        </details>
      ))}
      {overview && (
        <>
          <h4 className="font-semibold">{gt`Members`}</h4>
          {members.filter((m) => m.name === coordinator).map(row)}
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              variant={!filter ? "secondary" : "ghost"}
              onClick={() => setFilter(null)}
            >{gt`All`}</Button>
            {members.slice(1).map((m, i) => (
              <button
                key={m.name}
                type="button"
                aria-pressed={filter === m.name}
                onClick={() => setFilter(filter === m.name ? null : m.name)}
                aria-label={m.name}
                className="flex w-14 cursor-pointer flex-col items-center rounded-lg p-1 hover:bg-muted aria-pressed:ring-inset aria-pressed:ring-2 aria-pressed:ring-info"
              >
                <Avatar index={i + 1} />
                <span className="mt-1 w-full truncate text-2xs">{m.name}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function PlaybackMenu({
  label,
  choices,
  value,
  change,
}: {
  label: string;
  choices: readonly string[];
  value: string;
  change: (value: string) => void;
}) {
  return (
    <Menu>
      <MenuTrigger render={<Button size="compact" variant="ghost-muted" aria-label={label} />}>
        {value}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup>
        <MenuRadioGroup value={value} onValueChange={change}>
          {choices.map((choice) => (
            <MenuRadioItem key={choice} value={choice} closeOnClick>
              {choice}
              <MenuRadioItemIndicator />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function SwarmView({
  board,
  live,
  refresh,
  refreshing,
  stale,
}: {
  board: OrchestrationV2SwarmBoard;
  live: boolean;
  stale: boolean;
  refresh: () => void;
  refreshing: boolean;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const { members, events } = swarmTimeline(board, live);
  const [tab, setTab] = useState<Tab>("graph");
  const [cursor, seek] = useState<number | null>(null);
  const [selected, select] = useState<string | null>(null);
  const [playRequested, play] = useState(false);
  const [hive, setHive] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [paced, setPaced] = useState(false);
  const last = events.length - 1;
  const following = cursor === null || last < 0;
  const index = following
    ? last
    : Math.max(
        0,
        events.findLastIndex((e) => e.seq <= cursor),
      );
  const current = events[index];
  const next = events[index + 1];
  const playing = playRequested && next !== undefined;
  const frame = swarmFrame(events, index, board.prior);
  const active = members.find((m) => m.name === selected && (following || frame.seen.has(m.name)));
  const detail = active ? frame.latest.get(active.name) : current;
  const labels = {
    overview: gt`Overview`,
    board: gt`Board`,
    members: gt`Members`,
    graph: gt`Graph`,
  };
  const jump = (to: number) => {
    seek(to >= last ? null : (events[Math.max(to, 0)]?.seq ?? null));
    play(false);
    select(null);
  };
  const show = (event: SwarmEvent) => {
    jump(events.indexOf(event));
    setTab("graph");
  };
  const showMember = (name: string) => {
    jump(last);
    select(name);
    setTab("graph");
  };
  const timestamp = (event?: SwarmEvent) => Date.parse(event?.time.replace(" ", "T") ?? "");
  const elapsed = Math.floor((timestamp(current) - timestamp(events[0])) / 1000);
  const delay = paced ? timestamp(next) - timestamp(current) : 1400;
  const nextSeq = next?.seq;
  const advance = useEffectEvent((seq: number) => {
    if (seq !== nextSeq || !playing) return;
    if (index + 1 >= last) {
      play(false);
      seek(null);
    } else {
      seek(nextSeq);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Appending messages must not restart the timer for the current step.
  useEffect(() => {
    if (!playing || nextSeq === undefined) return;
    const timer = view.setTimeout(
      () => advance(nextSeq),
      Math.min(6000, Math.max(550, delay || 1400)) / speed,
    );
    return () => view.clearTimeout(timer);
  }, [playing, nextSeq, view, delay, speed]);
  const paceLabels = [gt`Even pacing`, gt`Message timing`] as const;
  return (
    <div className="@container flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex items-center gap-2 px-3 pt-3 pb-1.5">
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {board.title || (board.source ? gt`Universal Swarm` : gt`Swarm`)}
        </h3>
        {!stale && (
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <i
              className={cn("size-2 rounded-full", live ? "bg-success" : "bg-muted-foreground/60")}
            />
            {live ? gt`Live` : gt({ context: "swarm status" })`Ended`}
          </span>
        )}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Refresh`}
          disabled={refreshing}
          onClick={refresh}
        >
          <RefreshCwIcon />
        </Button>
      </header>
      <nav className="flex shrink-0 items-center gap-4 overflow-x-auto border-b px-3 text-xs">
        {tabs.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            className="flex cursor-pointer items-center gap-1.5 border-b-2 border-transparent py-2 font-medium whitespace-nowrap text-muted-foreground hover:text-foreground aria-pressed:border-foreground aria-pressed:text-foreground"
            onClick={() => {
              play(false);
              setTab(key);
            }}
          >
            {labels[key]}
            {key === "board" || key === "members" ? (
              <span className="text-2xs text-muted-foreground">
                {key === "board" ? events.length : members.length}
              </span>
            ) : null}
          </button>
        ))}
      </nav>
      {board.truncated && (
        <p className="px-3 pt-2 text-2xs text-muted-foreground">{gt`Some swarm records were shortened or omitted.`}</p>
      )}
      {tab === "board" ? (
        <Board events={events} members={members} show={show} />
      ) : tab !== "graph" ? (
        <Roster
          key={tab}
          overview={tab === "overview"}
          goal={board.goal}
          prior={board.prior}
          members={members}
          events={events}
          live={live}
          show={showMember}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain p-2 @sm:gap-3 @sm:p-3">
          <div className="shrink-0 space-y-1.5">
            <div className="flex items-center gap-1">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`First message`}
                disabled={index <= 0}
                onClick={() => jump(0)}
              >
                <SkipBackIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Previous message`}
                disabled={index <= 0}
                onClick={() => jump(index - 1)}
              >
                <ChevronLeftIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="secondary"
                aria-label={playing ? gt`Pause` : gt`Play`}
                disabled={last <= 0}
                onClick={() => {
                  if (!playing && index === last) jump(0);
                  select(null);
                  play(!playing);
                }}
              >
                {playing ? <PauseIcon /> : <PlayIcon />}
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Next message`}
                disabled={index >= last}
                onClick={() => jump(index + 1)}
              >
                <ChevronRightIcon />
              </Button>
              <input
                type="range"
                min={0}
                max={Math.max(last, 0)}
                step={1}
                disabled={last <= 0}
                value={Math.max(index, 0)}
                onChange={(e) => jump(e.target.valueAsNumber)}
                className="mx-1 h-1 min-w-8 flex-1 cursor-pointer accent-foreground"
                aria-label={gt`Message timeline`}
              />
              <Button
                variant="ghost-muted"
                size="compact"
                onClick={() => jump(last)}
                aria-pressed={following}
              >
                <i
                  className={cn(
                    "size-1.5 rounded-full",
                    following && live && !stale ? "bg-success" : "bg-muted-foreground/60",
                  )}
                />
                {live && !stale
                  ? gt({ context: "follow the newest swarm message" })`Live`
                  : gt`Latest`}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-2xs text-muted-foreground">
              <span className="me-auto tabular-nums">
                {gt`${{ current: index + 1 }} of ${{ total: events.length }}`}{" "}
                {current && `· #${current.seq} ${eventTime(current.time).slice(11, 16)}`}
                {elapsed >= 0 &&
                  ` (+${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")})`}
              </span>
              <ToggleGroup
                size="xs"
                value={[hive ? "hive" : "mentions"]}
                onValueChange={(values) => {
                  if (values.length) setHive(values[0] === "hive");
                }}
                aria-label={gt`Graph`}
              >
                <Toggle value="hive">{gt`Hive`}</Toggle>
                <Toggle value="mentions">{gt`Mentions`}</Toggle>
              </ToggleGroup>
              <PlaybackMenu
                label={gt`Playback timing`}
                choices={paceLabels}
                value={paced ? paceLabels[1] : paceLabels[0]}
                change={(value) => setPaced(value === paceLabels[1])}
              />
              <PlaybackMenu
                label={gt`Playback speed`}
                choices={["0.5×", "1×", "2×", "4×"]}
                value={speed + "×"}
                change={(value) => setSpeed(parseFloat(value))}
              />
            </div>
          </div>
          <SwarmGraph
            members={members}
            frame={frame}
            event={current}
            hive={hive}
            selected={selected}
            onSelect={(name) => {
              select(name === selected ? null : name);
              play(false);
            }}
            latest={following}
            live={live && !stale}
          />
          <div
            key={`${selected}:${detail?.seq}`}
            className="h-[25%] min-h-24 shrink-0 @sm:h-[28%] overflow-y-auto overscroll-contain rounded-xl border bg-muted/40 p-3 text-xs"
          >
            {active && (
              <div className="mb-2 flex items-start gap-2 border-b pb-2">
                <Avatar index={members.indexOf(active)} />
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <strong>
                    {active.name === coordinator ? gt`Coordinator` : "@" + active.name}
                  </strong>{" "}
                  <span className="text-muted-foreground">{active.model}</span>
                  {active.parent && (
                    <p className="text-muted-foreground">
                      {active.parent === coordinator ? gt`Coordinator` : "@" + active.parent} → @
                      {active.name}
                    </p>
                  )}
                  <p>{following && active.task ? active.task : frame.briefs.get(active.name)}</p>
                </div>
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt`Close`}
                  onClick={() => select(null)}
                >
                  <XIcon />
                </Button>
              </div>
            )}
            {detail ? (
              <>
                <div className="text-muted-foreground">
                  <MessageHeading event={detail} />
                </div>
                <MessageBody text={detail.text} />
              </>
            ) : (
              <p className="text-muted-foreground">{gt`No messages`}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function SwarmPanel({
  environmentId,
  threadId,
  runId,
}: ScopedThreadRef & { runId: RunId }) {
  const gt = useGT();
  const m = useMessages();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const projection = useQuietThreadProjection({ environmentId, threadId })?.projection;
  const rolledBack = projection?.runs.find((run) => run.id === runId)?.status === "rolled_back";
  const query = useEnvironmentQuery(
    rolledBack
      ? null
      : orchestrationEnvironment.swarm({ environmentId, input: { threadId, runId } }),
  );
  const result = query.data;
  const board = rolledBack ? undefined : result?.board;
  const connection = presentation?.connection;
  const status =
    !rolledBack && connection && connection.phase !== "connected"
      ? connectionStatusTitle(connection, m)
      : null;
  const stale = Boolean(query.error || status);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const protection =
    rolledBack || stale
      ? []
      : quotaAccounts(presentations).flatMap((account) => {
          if (!account.connected) return [];
          const matches = account.requests.filter((item) => {
            if (item.phase === "notice") return false;
            if (
              account.environmentId === environmentId &&
              item.threadId === threadId &&
              item.runId === runId
            )
              return true;
            return projection?.subagents.some((agent) => {
              if (
                agent.origin !== "app_owned" ||
                !isOrchestrationV2WorkActive(agent.status) ||
                (agent.swarmRootRunId ?? agent.runId) !== runId
              )
                return false;
              if (agent.remoteChild) {
                return (
                  !agent.remoteChild.stoppedThere &&
                  agent.remoteChild.environmentId === account.environmentId &&
                  agent.remoteChild.threadId === item.threadId &&
                  (!agent.remoteChild.runId || agent.remoteChild.runId === item.runId)
                );
              }
              return (
                account.environmentId === environmentId && agent.childThreadId === item.threadId
              );
            });
          });
          const request = matches.find((item) => item.phase === "waiting") ?? matches[0];
          return request ? [{ account, request }] : [];
        });
  return (
    <section className="flex h-full min-h-0 flex-col bg-background" aria-label={gt`Swarm`}>
      {query.error && (
        <div role="alert" className="p-3 text-xs text-destructive-foreground">
          {query.error}
        </div>
      )}
      {!query.error && status && (
        <div role="status" className="px-3 pt-2 text-xs text-muted-foreground">
          {status}
        </div>
      )}
      {protection.length > 0 && (
        <div className="grid max-h-[35%] gap-1 overflow-y-auto px-3 pt-2" role="status">
          {protection.map(({ account, request }) => (
            <Button
              key={account.key}
              variant="warning-outline"
              size="sm-multiline"
              onClick={() =>
                openQuotaProtection(
                  account.environmentId,
                  request.instanceId,
                  account.state.accountKey,
                  "requests",
                )
              }
            >
              <ProtectionIcon tone="triggered" className="size-3.5" />
              <span className="wrap-anywhere">
                {quotaAccountName(account)} ·{" "}
                {request.reasons.length || request.unknownPool
                  ? quotaRequestLabel(request, m)
                  : m(QUOTA_COPY.changed)}
              </span>
            </Button>
          ))}
        </div>
      )}
      {board && result ? (
        <SwarmView
          board={board}
          live={result.live}
          stale={stale}
          refreshing={query.isPending}
          refresh={query.refresh}
        />
      ) : (
        <div className="m-auto flex max-w-xs flex-col items-center gap-3 px-4 text-center text-sm text-muted-foreground">
          <div className="size-12">
            <Bee index={0} leader />
          </div>
          {!stale && (
            <p>
              {!rolledBack && !result
                ? gt`Loading…`
                : result?.live
                  ? gt`Waiting for swarm activity…`
                  : gt`No swarm records are available for this run.`}
            </p>
          )}
          {!rolledBack && (
            <Button
              size="compact"
              variant="outline"
              disabled={query.isPending}
              onClick={query.refresh}
            >{gt`Refresh`}</Button>
          )}
        </div>
      )}
    </section>
  );
}
