import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT } from "gt-react";
import {
  CopyIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";

import type { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { m } from "../../i18n/messages";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { readLocalApi } from "../../localApi";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { projectEnvironment } from "../../state/projects";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { FinderIcon } from "../Icons";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export function SidebarProjectFolderMenu(props: {
  readonly group: SidebarProjectSnapshot;
  readonly projectActions: ReturnType<typeof useProjectPin>;
  readonly rowId: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onRename: () => void;
  readonly onOpenSettings: (group: SidebarProjectSnapshot) => void;
}) {
  const { group, rowId, open, onOpenChange, onOpenSettings } = props;
  const gt = useGT();
  const { canPinProjectGroup, canRenameProjectGroup, setProjectGroupPinned } = props.projectActions;
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });

  const canPin = canPinProjectGroup(group);

  const handleCopyProjectName = () => {
    void writeTextToClipboard(group.displayName)
      .then(() => {
        toastManager.add({
          type: "success",
          title: gt`Project name copied`,
          description: group.displayName,
        });
      })
      .catch(() => undefined);
  };

  const handleRevealInFinder = () => {
    void openInEditor({
      environmentId: group.environmentId,
      input: {
        cwd: group.workspaceRoot,
        editor: "file-manager",
        reveal: true,
      },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to reveal project folder`,
          description:
            error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : undefined,
        });
      }
    });
  };

  const handleDeleteProject = () => {
    const api = readLocalApi();
    if (!api) return;
    void (async () => {
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          gt`Remove project "${{ project: group.displayName }}" from T3 Code? Your files on disk will not be deleted.`,
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
      for (const member of group.memberProjects) {
        const result = await deleteProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            force: true,
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Failed to remove project`,
            description:
              error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : undefined,
          });
          return;
        }
      }
      toastManager.add({
        type: "success",
        title: gt`Project removed`,
        description: group.displayName,
      });
    })();
  };

  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Project actions for ${{ project: group.displayName }}`}
                onClick={(event) => event.stopPropagation()}
              />
            }
          />
        }
        label={gt`More actions`}
      >
        <EllipsisIcon aria-hidden />
      </SharedTooltipTrigger>
      <MenuPopup align="end" side="bottom" sideOffset={4}>
        {canPin ? (
          <>
            <MenuItem onClick={() => setProjectGroupPinned(group, !group.pinned)}>
              {group.pinned ? <PinOffIcon aria-hidden /> : <PinIcon aria-hidden />}
              <span>{group.pinned ? <T>Unpin project</T> : <T>Pin project</T>}</span>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        {canRenameProjectGroup(group) ? (
          <MenuItem onClick={props.onRename}>
            <PencilIcon aria-hidden />
            <span>
              <T>Rename project</T>
            </span>
          </MenuItem>
        ) : null}
        <MenuItem onClick={handleCopyProjectName}>
          <CopyIcon aria-hidden />
          <span>
            <T>Copy project name</T>
          </span>
        </MenuItem>
        <MenuItem onClick={() => onOpenSettings(group)}>
          <SettingsIcon aria-hidden />
          <span>
            <T>Project settings</T>
          </span>
        </MenuItem>
        <MenuItem onClick={handleRevealInFinder}>
          <FinderIcon aria-hidden />
          <span>
            <T>Reveal in Finder</T>
          </span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem variant="destructive" onClick={handleDeleteProject}>
          <Trash2Icon aria-hidden />
          <span>
            <T>Delete project</T>
          </span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
