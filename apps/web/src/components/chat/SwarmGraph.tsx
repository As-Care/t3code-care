import { useGT } from "gt-react";
import { useId, useLayoutEffect, useRef } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  coordinator,
  swarmLayout,
  type SwarmMember,
  type SwarmEvent,
  type SwarmFrame,
} from "./swarm.logic";

const colors = ["#6495fc", "#6fc65a", "#ff9067", "#b28aff", "#46c4bb", "#f07898", "#e0b252"];
const short = (value: string, limit: number) =>
  Array.from(value).length <= limit
    ? value
    : Array.from(value)
        .slice(0, limit - 1)
        .join("") + "…";

function cellTitle(title: string) {
  const width = /[^\x00-\x7f]/.test(title) ? 9 : 16;
  const chars = Array.from(title);
  if (chars.length <= width) return [title];
  const space = chars.slice(0, width + 1).lastIndexOf(" ");
  const split = space >= width / 2 ? space : width;
  return [chars.slice(0, split).join(""), short(chars.slice(split).join("").trim(), width + 1)];
}

export function Bee({
  index,
  leader = false,
  flutter = false,
}: {
  index: number;
  leader?: boolean;
  flutter?: boolean;
}) {
  const color = leader ? "#ffbe32" : colors[Math.max(0, index - 1) % colors.length];
  return (
    <svg viewBox="0 0 24 20" aria-hidden="true" shapeRendering="crispEdges" className="size-full">
      <g className={flutter ? "swarm-wing" : undefined}>
        <path fill="var(--color-zinc-700)" d="M9 7V3h2V1h4v2h2V2h4v2h1v3h-2v2h-4v1H9z" />
        <path fill="var(--color-zinc-400)" d="M10 7V3h2V2h3v2h1v3h1V4h1V3h3v4h-2v1h-9z" />
        <path fill="var(--color-zinc-100)" d="M11 7V4h1V3h2v2h-1v2zm6 0V5h2V4h1v2h-1v1z" />
      </g>
      <path
        fill="var(--color-zinc-900)"
        d="M3 8h2V7h3V6h8v1h3v2h2v3h2v1h-2v2h-2v2h-3v1H6v-1H3v-2H1v-5h2z"
      />
      <path
        fill={color}
        d="M4 9h2V8h3V7h2v2h-1v6h1v2H6v-1H4v-2H2v-3h2zm9-1h3v2h1v5h-1v2h-3v-2h1v-5h-1zm5 1h1v1h1v5h-2z"
      />
      <path fill="var(--color-white)" opacity=".55" d="M4 11V9h2V8h3v2H6v1zm10-3h2v2h-2z" />
      <path opacity=".2" d="M2 13h3v2h15v2H3z" />
      <path fill="var(--color-zinc-900)" d="M5 11h2v3H5zm-3 3h2v1H2z" />
      <path fill="var(--color-white)" d="M4 14h2v1H4z" />
      {leader ? (
        <path fill="var(--warning)" d="M1 3h1v1h2V2h1V1h1v3h2V3h1v4H1z" />
      ) : (
        <path fill="currentColor" d="M4 8V6H2V4h2v1h1v3z" />
      )}
    </svg>
  );
}

function route(a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const length = Math.max(Math.hypot(dx, dy), 1);
  const pad = Math.min(0.3, 24 / length);
  return `M${a.x + dx * pad} ${a.y + dy * pad} Q${(a.x + b.x) / 2 + dy * 0.14} ${(a.y + b.y) / 2 - dx * 0.14} ${b.x - dx * pad} ${b.y - dy * pad}`;
}

export function SwarmGraph({
  members,
  frame,
  event,
  hive,
  selected,
  onSelect,
  latest,
  live,
}: {
  members: readonly SwarmMember[];
  frame: SwarmFrame;
  event: SwarmEvent | undefined;
  hive: boolean;
  selected: string | null;
  onSelect: (name: string) => void;
  latest: boolean;
  live: boolean;
}) {
  const gt = useGT();
  const marker = useId();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { nodes, cells, x, y, width, height } = swarmLayout(members, hive, frame, latest, selected);
  const graph = useRef<SVGSVGElement>(null);
  const focus = nodes.get(selected ?? coordinator) ?? nodes.get(coordinator);
  const focusX = focus?.x ?? 0;
  const focusY = focus?.y ?? 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal the destination of a moving bee inside the graph without scrolling the chat.
  useLayoutEffect(() => {
    const svg = graph.current;
    const viewport = svg?.parentElement;
    if (!svg || !viewport) return;
    const reveal = () => {
      if (
        viewport.scrollWidth <= viewport.clientWidth &&
        viewport.scrollHeight <= viewport.clientHeight
      )
        return;
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const point = svg.createSVGPoint();
      point.x = focusX;
      point.y = focusY;
      const target = point.matrixTransform(matrix);
      const bounds = viewport.getBoundingClientRect();
      const dx = target.x - bounds.left - viewport.clientLeft;
      const dy = target.y - bounds.top - viewport.clientTop;
      if (dx < 56 || dx > viewport.clientWidth - 56)
        viewport.scrollLeft += dx - viewport.clientWidth / 2;
      if (dy < 56 || dy > viewport.clientHeight - 64)
        viewport.scrollTop += dy - viewport.clientHeight / 2;
    };
    reveal();
    return observeResize([viewport, svg], reveal);
  }, [graph, focusX, focusY]);
  const hierarchy = members.flatMap((member) =>
    member.parent && nodes.has(member.name) ? [{ from: member.parent, to: member.name }] : [],
  );
  const links = hive
    ? hierarchy
    : [...frame.mentions].flatMap(([from, targets]) => [...targets].map((to) => ({ from, to })));
  const active = event
    ? (hive ? event.targets : event.mentions).map((to) => ({ from: event.agent, to }))
    : [];
  const waiting =
    hive && live && latest
      ? members
          .filter(
            (m) =>
              !m.parent &&
              m.state === "working" &&
              frame.assigned.has(m.name) &&
              !frame.done.has(m.name),
          )
          .map((m) => ({ from: coordinator, to: m.name }))
      : [];
  const doneCount = members.filter((m) => m.name !== coordinator && frame.done.has(m.name)).length;
  const workerCount = (latest ? members.length : frame.seen.size) - 1;
  return (
    <div className="flex min-h-64 flex-1 flex-col gap-2">
      <div className="flex min-h-0 flex-1 overflow-auto overscroll-contain scrollbar-gutter-both">
        <svg
          ref={graph}
          className="m-auto block h-full w-full shrink-0 text-foreground"
          style={{
            minHeight: height > 500 ? height * 0.82 : undefined,
            minWidth: height > 500 || width > 560 ? width * 0.82 : undefined,
          }}
          viewBox={`${x} ${y} ${width} ${height}`}
          role="group"
          aria-label={gt`Swarm graph`}
        >
          <defs>
            <marker id={marker} markerWidth="5" markerHeight="5" refX="4" refY="2.5" orient="auto">
              <path d="M0 0 5 2.5 0 5Z" fill="context-stroke" />
            </marker>
          </defs>
          {cells.map((cell) => {
            const main = cell.names[0] === coordinator;
            const total = main ? workerCount : cell.names.length;
            const done = main
              ? doneCount
              : cell.names.filter((name) => frame.done.has(name)).length;
            const completion = total ? done / total : 0;
            const title = cell.title || (hierarchy.length ? gt`Members` : gt`Other`);
            const [first, second] = cellTitle(title);
            return (
              <g key={cell.names[0]} transform={`translate(${cell.x} ${cell.y})`}>
                <path
                  d="M-53 -92 H53 L106 0 53 92 H-53 L-106 0Z"
                  className={cn(
                    "stroke-border",
                    main
                      ? "fill-foreground/5"
                      : completion === 1
                        ? "fill-success/8"
                        : "fill-muted/70",
                  )}
                  strokeWidth="1.5"
                />
                <path
                  d="M-53 -92 H53 L106 0 53 92 H-53 L-106 0Z"
                  fill="none"
                  className="stroke-success/85 motion-safe:transition-[stroke-dasharray] motion-safe:duration-300"
                  strokeWidth="2.5"
                  pathLength="100"
                  strokeDasharray={`${completion * 100} 100`}
                />
                {!main && (
                  <>
                    <title>{title}</title>
                    {cell.overflow > 0 && (
                      <text x="55" y="50" fontSize="12" className="fill-muted-foreground">
                        +{cell.overflow}
                      </text>
                    )}
                    <text
                      y="-68"
                      textAnchor="middle"
                      fontSize="13"
                      fontWeight="600"
                      fill="currentColor"
                    >
                      {first}
                      {second && (
                        <tspan x="0" dy="15">
                          {second}
                        </tspan>
                      )}
                    </text>
                    <text
                      y={second ? -38 : -51}
                      textAnchor="middle"
                      fontSize="12"
                      className="fill-muted-foreground"
                    >
                      {done}/{total}
                    </text>
                  </>
                )}
              </g>
            );
          })}
          {[
            ...links.map((link) => ({ ...link, kind: "past" })),
            ...waiting.map((link) => ({ ...link, kind: "waiting" })),
            ...active.map((link) => ({ ...link, kind: "active" })),
          ].map(({ from, to, kind }) => {
            const a = nodes.get(from),
              b = nodes.get(to);
            if (!a || !b) return null;
            const path = route(a, b);
            return (
              <g key={`${from}:${to}:${kind}`}>
                <path
                  d={path}
                  fill="none"
                  className={
                    kind === "active"
                      ? "stroke-info/65"
                      : kind === "waiting"
                        ? "stroke-warning"
                        : "stroke-muted-foreground/35"
                  }
                  strokeWidth={kind === "active" ? 1.7 : 1.4}
                  strokeDasharray={kind === "waiting" ? "5 5" : undefined}
                  markerEnd={kind === "waiting" ? `url(#${marker})` : undefined}
                />
                {kind === "active" && !reduced && (
                  <circle
                    key={event?.seq}
                    r="2.8"
                    className="swarm-packet fill-info"
                    style={{ offsetPath: `path("${path}")` }}
                  />
                )}
              </g>
            );
          })}
          {members.map((member, i) => {
            const name = member.name;
            const point = nodes.get(name);
            if (!point) return null;
            const leader = name === coordinator;
            const size = leader ? 59 : 37;
            const label = leader ? gt`Coordinator` : name;
            const focused = selected === name;
            const current =
              event?.agent === name || (hive ? event?.targets : event?.mentions)?.includes(name);
            const status = frame.statuses.get(name);
            const failed = status === "failed";
            const dim = status
              ? status === "cancelled" || status === "interrupted"
              : !leader &&
                !current &&
                latest &&
                member.state === "stopped" &&
                !frame.done.has(name);
            const done = frame.done.has(name);
            return (
              <g
                key={name}
                role="button"
                tabIndex={0}
                aria-pressed={focused}
                aria-label={label}
                transform={`translate(${point.x} ${point.y})`}
                className={cn(
                  "swarm-member group cursor-pointer outline-none motion-safe:transition-[transform,opacity] motion-safe:duration-300",
                  dim && "opacity-40 grayscale",
                )}
                onClick={() => onSelect(name)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect(name);
                  }
                }}
              >
                <title>{label}</title>
                <circle
                  r={size * 0.57}
                  className={cn(
                    "stroke-2 group-hover:stroke-info group-focus-visible:stroke-info",
                    focused ? "fill-info/15 stroke-info" : "fill-transparent stroke-transparent",
                  )}
                />
                <svg x={-size / 2} y={-size / 2} width={size} height={size}>
                  <Bee
                    key={current ? event?.seq : undefined}
                    index={i}
                    leader={leader}
                    flutter={
                      (current && !failed && !dim) || (latest && live && member.state === "working")
                    }
                  />
                </svg>
                {!leader && (
                  <circle
                    cx="15"
                    cy="-15"
                    r="4.2"
                    className={cn(
                      "stroke-background stroke-2",
                      failed
                        ? "fill-destructive"
                        : done
                          ? "fill-success"
                          : current
                            ? "fill-info"
                            : latest && live && member.state === "working"
                              ? "fill-warning"
                              : "fill-muted-foreground/50",
                    )}
                  />
                )}
                <text
                  y={leader ? 49 : 29}
                  textAnchor="middle"
                  fontSize={leader ? 14 : 11.5}
                  className={leader ? "fill-foreground font-semibold" : "fill-foreground/80"}
                >
                  {leader ? label : short(label, hive ? 9 : 13)}
                </text>
                {leader && (
                  <text y="67" textAnchor="middle" fontSize="12" className="fill-muted-foreground">
                    {gt`${{ done: doneCount }} of ${{ total: workerCount }} done`}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-2xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <i className="h-0.5 w-4 bg-success" />
          {gt`Tasks done`}
        </span>
        <span className="flex items-center gap-1">
          <i className="h-0.5 w-4 bg-info" />
          {gt`Message just sent`}
        </span>
        <span className="flex items-center gap-1">
          {hierarchy.length ? (
            <>
              <i className="w-4 border-t-2 border-muted-foreground/50" />
              {gt`Delegation`}
            </>
          ) : (
            <>
              <i className="w-4 border-t-2 border-dashed border-warning" />
              {gt`Waiting on`}
            </>
          )}
        </span>
      </div>
    </div>
  );
}
