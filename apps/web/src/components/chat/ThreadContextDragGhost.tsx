import { FolderInputIcon, MessagesSquareIcon } from "lucide-react";
import { T, Var } from "gt-react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { useThreadContextDragGhost } from "./threadContextDrag";

export function ThreadContextDragGhost() {
  const ghost = useThreadContextDragGhost();
  if (ghost === null) return null;
  const hasTargetProject = Boolean(ghost.targetProjectName);
  return createPortal(
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed left-0 top-0 z-[100] flex max-w-72 flex-col gap-1 rounded-lg border bg-popover/95 px-3 py-2 text-sm shadow-xl backdrop-blur-xs transition-[border-color,box-shadow] duration-100",
        hasTargetProject ? "border-primary/70 ring-2 ring-primary/20" : "border-border",
      )}
      style={{ transform: `translate(${ghost.x + 14}px, ${ghost.y + 14}px)` }}
    >
      <div className="flex min-w-0 items-center gap-2">
        {hasTargetProject ? (
          <FolderInputIcon className="size-4 shrink-0 text-primary" />
        ) : (
          <MessagesSquareIcon className="size-4 shrink-0 text-secondary-label" />
        )}
        <span className="truncate font-medium text-foreground" dir={textDirection(ghost.title)}>
          {ghost.title}
        </span>
        {ghost.count > 1 ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 text-xs text-secondary-label">
            +{ghost.count - 1}
          </span>
        ) : null}
      </div>
      {ghost.targetProjectName ? (
        <div className="flex items-center gap-1 text-2xs font-medium text-primary">
          <span className="truncate">
            <T>
              Move to <Var>{ghost.targetProjectName}</Var>
            </T>
          </span>
        </div>
      ) : ghost.hint === "move-to-project" ? (
        <div className="text-2xs text-muted-foreground">
          <T>Drag onto another project to move</T>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
