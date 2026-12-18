import { Link } from "@tanstack/react-router";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadOpenHistory } from "@t3tools/client-runtime/state/thread-search";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { useUiStateStore } from "../../uiStateStore";
import {
  recentSidebarThreads,
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  RelativeTimeLabel,
  SidebarProviderStack,
  type SidebarProviderEntry,
} from "./SidebarThreadRow";

const noProviders = new Map<string, SidebarProviderEntry>();

const RECENT_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const RECENT_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

export function SidebarRecentThreads(props: {
  threads: readonly EnvironmentThreadShell[];
  delegatedUnderParent: ReadonlySet<string>;
  promotingDraftKeys: readonly string[];
  routeKey: string | null;
  projectNames: ReadonlyMap<string, string>;
  providers: ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>;
  onOpen: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar:recent-expanded",
    true,
    Schema.Boolean,
  );
  const opens = useSyncExternalStore(threadOpenHistory.subscribe, threadOpenHistory.getSnapshot);
  const recent = recentSidebarThreads(
    props.threads,
    props.delegatedUnderParent,
    props.promotingDraftKeys,
    opens,
  );
  if (!recent.length) return null;
  const collapsedDot = !expanded
    ? resolveSidebarFolderDot(
        recent.map(({ thread, key }) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[key],
          ),
        })),
      )
    : null;
  return (
    <section
      data-thread-selection-safe
      className="mt-1 shrink-0 border-t border-sidebar-border/60 pt-1"
    >
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          data-testid="sidebar-recent-toggle"
          expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          accessory={
            <span className="inline-flex items-center gap-1.5 font-normal tabular-nums">
              {collapsedDot ? (
                <span
                  data-testid={`sidebar-recent-section-dot-${collapsedDot}`}
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    RECENT_DOT_CLASS_NAME[collapsedDot],
                  )}
                >
                  <span className="sr-only">{m(RECENT_DOT_LABEL[collapsedDot])}</span>
                </span>
              ) : null}
              <span>{recent.length}</span>
            </span>
          }
        >
          {gt({ context: "sidebar section" })`Recent chats`}
        </CollapsibleSectionHeader>
      </div>
      {expanded ? (
        <ul className="flex flex-col gap-px">
          {recent.map(({ thread, key, timestamp }) => {
            const project =
              props.projectNames.get(`${thread.environmentId}:${thread.projectId}`) ??
              gt`No project`;
            const dot = resolveSidebarFolderDot([
              {
                ...thread,
                lastVisitedAt: resolveThreadLastVisitedAt(
                  thread.lastVisitedAt,
                  localLastVisitedAtById[key],
                ),
              },
            ]);
            return (
              <li key={key} className="list-none">
                <SharedTooltipTrigger
                  label={
                    <span className="flex max-w-72 flex-col wrap-anywhere">
                      <span dir="auto">{thread.title}</span>
                      <span className="opacity-75" dir="auto">
                        {project}
                      </span>
                    </span>
                  }
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: thread.environmentId, threadId: thread.id }}
                      preload={false}
                      data-recent-thread={key}
                      aria-current={props.routeKey === key ? "page" : undefined}
                      onClick={(event) => {
                        if (
                          event.button === 0 &&
                          !event.defaultPrevented &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.altKey &&
                          !event.shiftKey
                        )
                          props.onOpen(thread);
                      }}
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        props.routeKey === key
                          ? "bg-sidebar-row-active font-medium text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
                          : "text-sidebar-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                      )}
                    />
                  }
                >
                  <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
                    {thread.title}
                  </span>
                  {dot ? (
                    <span
                      data-testid={`sidebar-recent-dot-${dot}`}
                      className={cn("size-1.5 shrink-0 rounded-full", RECENT_DOT_CLASS_NAME[dot])}
                    >
                      <span className="sr-only">{m(RECENT_DOT_LABEL[dot])}</span>
                    </span>
                  ) : null}
                  <span className="shrink-0 text-xs font-normal text-sidebar-muted-foreground tabular-nums">
                    <RelativeTimeLabel timestamp={new Date(timestamp).toISOString()} />
                  </span>
                  <SidebarProviderStack
                    thread={thread}
                    providerEntryByInstanceId={
                      props.providers.get(thread.environmentId) ?? noProviders
                    }
                    fallback={
                      <BotIcon
                        aria-hidden
                        className="size-4 shrink-0 text-sidebar-muted-foreground"
                      />
                    }
                  />
                </SharedTooltipTrigger>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
