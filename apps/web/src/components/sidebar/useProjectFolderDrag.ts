import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { completeProjectOrder, useUiStateStore } from "../../uiStateStore";

type Folder = { readonly group: SidebarProjectSnapshot };
type Move = { from: string; to: string };

function sameSection(a: SidebarProjectSnapshot, b: SidebarProjectSnapshot) {
  return !a.archived && !b.archived && a.pinned === b.pinned;
}

function projectIds(group: SidebarProjectSnapshot) {
  return group.memberProjects.map((member) => member.physicalProjectKey);
}

function previewFolders<T extends Folder>(folders: readonly T[] | null, move: Move | null) {
  if (!move || !folders || move.from === move.to) return folders;
  const from = folders.findIndex((item) => item.group.projectKey === move.from);
  const to = folders.findIndex((item) => item.group.projectKey === move.to);
  if (from < 0 || to < 0 || !sameSection(folders[from]!.group, folders[to]!.group)) return folders;
  const next = [...folders];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

// Project headers and their threads are siblings. Project the whole folder through the
// list's existing motion pass, leaving thread sensors and their sortable ids alone.
export function useProjectFolderDrag<T extends Folder>(
  folders: readonly T[] | null,
  groups: readonly SidebarProjectSnapshot[],
  enabled: boolean,
) {
  const [move, setMove] = useState<Move | null>(null);
  const gesture = useRef<AbortController | null>(null);
  const commit = useStableCallback(({ from, to }: Move) => {
    if (!enabled || from === to || !folders) return;
    const source = folders.find((item) => item.group.projectKey === from)?.group;
    const target = folders.find((item) => item.group.projectKey === to)?.group;
    if (!source || !target || !sameSection(source, target)) return;
    const store = useUiStateStore.getState();
    store.reorderProjects(
      completeProjectOrder(
        store.projectOrder,
        groups.flatMap((group) => group.memberProjects),
      ),
      projectIds(source),
      projectIds(target),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release window listeners and the floating preview when the sidebar changes modes or unmounts
  useEffect(() => {
    if (enabled) return () => gesture.current?.abort();
  }, [enabled]);

  const start = useStableCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, group: SidebarProjectSnapshot) => {
      if (
        !enabled ||
        !folders ||
        !event.isPrimary ||
        event.button !== 0 ||
        event.ctrlKey ||
        gesture.current
      )
        return;
      const peers = folders.filter((item) => sameSection(item.group, group));
      if (peers.length < 2) return;
      const button = event.currentTarget;
      const list = button.closest("ul");
      const viewport = button.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
      if (!list || !viewport) return;
      const controller = new AbortController();
      gesture.current = controller;
      trackFolderPress(
        event.nativeEvent,
        button,
        list,
        viewport,
        peers,
        controller,
        setMove,
        commit,
      );
      controller.signal.addEventListener(
        "abort",
        () => {
          gesture.current = null;
        },
        { once: true },
      );
    },
  );
  return {
    folders: previewFolders(folders, move),
    moving: move?.from,
    start: enabled ? start : undefined,
  };
}

function trackFolderPress(
  down: PointerEvent,
  button: HTMLButtonElement,
  list: HTMLUListElement,
  viewport: HTMLElement,
  peers: readonly Folder[],
  controller: AbortController,
  preview: (move: Move | null) => void,
  commit: (move: Move) => void,
) {
  const { signal } = controller;
  const doc = button.ownerDocument;
  const win = doc.defaultView!;
  const from = button.dataset.projectFolder!;
  const cancel = () => controller.abort();
  let y = down.clientY;
  let frame = 0;
  let ghost: HTMLElement | undefined;
  let move: Move = { from, to: from };
  let update = () => {};
  const activate = () => {
    if (ghost || signal.aborted) return;
    if (!button.isConnected) return cancel();
    const rows = new Map(
      Array.from(list.querySelectorAll<HTMLElement>("button[data-project-folder]"), (row) => [
        row.dataset.projectFolder,
        row,
      ]),
    );
    const bounds = viewport.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const initialScroll = viewport.scrollTop;
    const offset = down.clientY - rect.top;
    const centers = peers.map(({ group }) => {
      const box = rows.get(group.projectKey)?.getBoundingClientRect();
      return { key: group.projectKey, center: box ? box.top + box.height / 2 : NaN };
    });
    const index = centers.findIndex((row) => row.key === from);
    if (index < 0 || centers.some((row) => !Number.isFinite(row.center))) return cancel();
    if (down.isTrusted) button.setPointerCapture(down.pointerId);
    ghost = button.cloneNode(true) as HTMLElement;
    ghost.inert = true;
    ghost.removeAttribute("data-project-folder");
    ghost.removeAttribute("data-sidebar-row");
    ghost.setAttribute("aria-hidden", "true");
    ghost.classList.add(
      "fixed",
      "z-50",
      "pointer-events-none",
      "bg-sidebar",
      "opacity-80",
      "shadow-lg",
    );
    Object.assign(ghost.style, { left: `${rect.left}px`, top: "0", width: `${rect.width}px` });
    doc.body.append(ghost);
    preview(move);
    const autoScroll = () => {
      frame = 0;
      const edge = 40;
      const distance = Math.max(0, y - bounds.bottom + edge) - Math.max(0, bounds.top + edge - y);
      if (!distance) return;
      const last = viewport.scrollTop;
      viewport.scrollTop += Math.sign(distance) * Math.min(14, Math.ceil(Math.abs(distance) / 3));
      if (viewport.scrollTop !== last) update();
    };
    update = () => {
      if (!ghost || !button.isConnected) return cancel();
      ghost.style.transform = `translateY(${y - offset}px)`;
      // Compare against the positions before projection so the moving rows cannot flip the target.
      const cursor = y + viewport.scrollTop - initialScroll;
      let to = index;
      while (to + 1 < centers.length && cursor >= centers[to + 1]!.center) to++;
      while (to > 0 && cursor <= centers[to - 1]!.center) to--;
      if (centers[to]!.key !== move.to) {
        move = { from, to: centers[to]!.key };
        preview(move);
      }
      if (!frame && (y < bounds.top + 40 || y > bounds.bottom - 40))
        frame = win.requestAnimationFrame(autoScroll);
    };
    viewport.addEventListener("scroll", update, { signal, passive: true });
    update();
  };
  const timer = win.setTimeout(activate, 200);
  signal.addEventListener(
    "abort",
    () => {
      win.clearTimeout(timer);
      win.cancelAnimationFrame(frame);
      if (ghost) {
        ghost.remove();
        preview(null);
        if (button.hasPointerCapture(down.pointerId)) button.releasePointerCapture(down.pointerId);
        // Cancel the synthetic click even when the pointer is released on a different row.
        const suppress = (event: MouseEvent) => {
          clear();
          if (event.detail === 0) return;
          event.preventDefault();
          event.stopPropagation();
        };
        const clear = () => {
          doc.removeEventListener("click", suppress, true);
          doc.removeEventListener("pointerdown", clear, true);
          doc.removeEventListener("keydown", clear, true);
        };
        doc.addEventListener("click", suppress, { capture: true, once: true });
        // Escape may precede pointerup by an arbitrary interval. A fresh gesture is never ours.
        doc.addEventListener("pointerdown", clear, { capture: true, once: true });
        doc.addEventListener("keydown", clear, { capture: true, once: true });
      }
    },
    { once: true },
  );
  win.addEventListener("blur", cancel, { signal });
  win.addEventListener("resize", cancel, { signal });
  doc.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    },
    { capture: true, signal },
  );
  doc.addEventListener(
    "pointercancel",
    (event) => {
      if (event.pointerId === down.pointerId) cancel();
    },
    { signal },
  );
  doc.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== down.pointerId) return;
      y = event.clientY;
      if (!ghost && Math.abs(y - down.clientY) > 6) {
        if (down.pointerType === "touch") return cancel();
        activate();
      }
      if (ghost) {
        event.preventDefault();
        update();
      }
    },
    { signal },
  );
  doc.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== down.pointerId) return;
      if (ghost) {
        // The last move can be coalesced before pointerup, especially on fast drops.
        y = event.clientY;
        update();
        if (!signal.aborted) commit(move);
      }
      cancel();
    },
    { signal },
  );
}
