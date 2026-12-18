import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useRef, useState, type PointerEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useProjectGroupUpdate, type useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { Input } from "../ui/input";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarProjectFolderMenu } from "./SidebarProjectFolderMenu";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  isFirst?: boolean;
  navigationParent?: string;
  dropCandidate?: boolean;
  projectActions: ReturnType<typeof useProjectPin>;
  moving: boolean;
  onDragPress:
    | ((event: PointerEvent<HTMLButtonElement>, group: SidebarProjectSnapshot) => void)
    | undefined;
  editing: boolean;
  onEdit: (key: string | null) => void;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onOpenSettings: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  if (props.editing) {
    return <ProjectNameEditor group={group} onEdit={props.onEdit} />;
  }
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none",
        props.isFirst ? "mt-0.5" : "mt-2 first:mt-0",
      )}
    >
      {props.moving ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded-full bg-info"
        />
      ) : null}
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={props.navigationParent}
        onPointerDown={(event) => props.onDragPress?.(event, group)}
        data-project-moving={props.moving || undefined}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-8 w-full select-none data-project-moving:opacity-35 cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none transition-[background-color,box-shadow] duration-100 hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-primary/14 data-thread-move-over:ring-2 data-thread-move-over:ring-inset data-thread-move-over:ring-primary data-thread-move-over:text-foreground",
          props.dropCandidate && "bg-primary/5 ring-1 ring-inset ring-primary/35",
        )}
      >
        <ProjectFavicon
          defer
          project={group}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="size-4 shrink-0"
        />
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90"
          dir={textDirection(group.displayName)}
        >
          {group.displayName}
        </span>
        <span
          aria-hidden
          className="hidden shrink-0 items-center rounded-sm bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary [[data-thread-move-over]>&]:inline-flex"
        >
          <T>Drop here</T>
        </span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {/* Widens to the action buttons (menu + new-thread) while shown; empty, gives back its flex gap. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-11 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-11 pointer-coarse:min-w-11",
            menuOpen && "min-w-11",
            !hasCount &&
              !menuOpen &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span
              className={cn(
                "text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible",
                menuOpen && "invisible",
              )}
            >
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span
        className={cn(
          "absolute inset-y-0 right-6 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
          menuOpen && "opacity-100",
        )}
      >
        <SidebarProjectFolderMenu
          group={group}
          rowId={rowId}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          projectActions={props.projectActions}
          onRename={() => {
            setMenuOpen(false);
            props.onEdit(group.projectKey);
          }}
          onOpenSettings={props.onOpenSettings}
        />
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ project: group.displayName }}`}
              onClick={() => props.onNewThread(group)}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});

function selectProjectName(input: HTMLInputElement | null) {
  if (!input) return;
  input.focus({ preventScroll: true });
  input.select();
}

function ProjectNameEditor(props: {
  group: SidebarProjectSnapshot;
  onEdit: (key: string | null) => void;
}) {
  const gt = useGT();
  const { renameProjectGroup } = useProjectGroupUpdate();
  const composing = useRef(false);
  const finished = useRef(false);
  const { group } = props;
  return (
    <li className="mt-2 flex h-8 items-center gap-2.5 px-(--sidebar-row-content-inset) first:mt-0">
      <ProjectFavicon
        project={group}
        fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
        className="size-4 shrink-0"
      />
      <Input
        nativeInput
        ref={selectProjectName}
        size="sm"
        aria-label={gt`Project name`}
        defaultValue={group.displayName}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            finished.current = true;
            props.onEdit(null);
          } else if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={(event) => {
          if (finished.current) return;
          finished.current = true;
          props.onEdit(null);
          const name = event.currentTarget.value;
          void renameProjectGroup(group, name, name.trim() !== group.displayName);
        }}
      />
    </li>
  );
}
