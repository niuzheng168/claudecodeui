import { useEffect, useMemo } from 'react';
import type { DragEvent, PointerEvent } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { useWorkbenchMenus } from '@/modules/workbench-shell/menus';
import { moveKey } from '@/modules/workbench-shell/model/workbenchModel';
import {
  PINNED_LIST,
  RECENT_LIST,
  UNGROUPED_SECTION,
  arrangedKeys,
  projectsWithDirectory,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import { useWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';

/** The row being dragged, with what decides where it may be dropped. */
type DragSource = {
  kind: string;
  list: string;
  id: string;
  sessionKey: string;
  repositoryKey: string;
  /** The project a session belongs to. */
  ownerId: string;
  /** The projects that already list a repository's directory. */
  holders: readonly string[];
};

type DropAction = { element: HTMLElement; className: string } & (
  | { type: 'move' | 'pin'; id: string; after: boolean }
  | { type: 'pin-first' }
  | { type: 'detach' }
  | { type: 'assign'; projectId: string }
);

/** The tree scrolls while a dragged row is within `band` of its top or bottom, at most `maxStep` a frame. */
const DRAG_SCROLL = { band: 48, maxStep: 14, quietMs: 600 };
/** Only a private type: a drop on a text box must not paste anything. */
const DRAG_TYPE = 'application/x-codey-workbench';

/** The session a dragged row pins or moves among the pinned: in the pinned list, the pin its tree hangs from. */
function draggedPin(source: DragSource): string {
  return source.list === PINNED_LIST ? source.id : source.sessionKey;
}

/**
 * What dropping the dragged row at this point would do: reorder it among its
 * siblings, pin it, move a session into or out of a project, or add a
 * repository's directory to a project.
 */
function readDropAction(source: DragSource, origin: Element, clientY: number): DropAction | null {
  const target = origin.closest<HTMLElement>('[data-drag-kind], [data-drop]');
  if (target?.dataset.drop === UNGROUPED_SECTION) {
    return source.kind === 'session' && source.ownerId ? { type: 'detach', element: target, className: 'is-drop-into' } : null;
  }
  // On the pinned group's title, a session is pinned first.
  if (target?.dataset.drop === PINNED_LIST) {
    return source.kind === 'session' ? { type: 'pin-first', element: target, className: 'is-drop-into' } : null;
  }
  if (target) {
    const { dragKind: kind, dragList: list, dragId: id = '' } = target.dataset;
    // Before or after the target row, by which half of it the pointer is over.
    const nextTo = (type: 'move' | 'pin'): DropAction => {
      const box = target.getBoundingClientRect();
      const after = clientY > box.top + box.height / 2;
      return { type, element: target, id, after, className: after ? 'is-drop-after' : 'is-drop-before' };
    };
    if (kind === source.kind && list === source.list && list !== RECENT_LIST && id !== source.id) return nextTo('move');
    // Among the pinned ones, a session from another list is pinned right there.
    if (list === PINNED_LIST && source.kind === 'session' && id !== draggedPin(source)) return nextTo('pin');
  }
  const section = source.kind === 'project' ? null : origin.closest<HTMLElement>('[data-drop-project]');
  const projectId = section?.dataset.dropProject;
  if (!section || !projectId) return null;
  if (source.kind === 'session' ? source.ownerId === projectId : source.holders.includes(projectId)) return null;
  return { type: 'assign', element: section, projectId, className: 'is-drop-into' };
}

function runDrop(action: DropAction, source: DragSource, store: WorkbenchStore, actions: WorkbenchActions): void {
  if (action.type === 'move' && source.list !== PINNED_LIST) {
    void actions.saveOrder(source.list, moveKey(arrangedKeys(store.getState(), source.list), source.id, action.id, action.after));
  } else if (action.type === 'move' || action.type === 'pin') {
    void actions.dropPin(draggedPin(source), action.after ? { after: action.id } : { before: action.id });
  } else if (action.type === 'pin-first') {
    void actions.dropPin(draggedPin(source), {});
  } else if (source.kind === 'session') {
    void actions.moveSessions([source.sessionKey], action.type === 'assign' ? action.projectId : null);
  } else if (action.type === 'assign') {
    const repository = store.getState().repositories.find((item) => item.key === source.repositoryKey);
    if (!repository) return;
    const { nodeId, path, name } = repository;
    actions.addProjectDirectory(action.projectId, { nodeId, path }, { name })
      .catch((error: Error) => actions.notify(`没有完成：${error.message}`, 'error'));
  }
}

/**
 * How far the tree scrolls in one animation frame while a row is dragged:
 * nothing in the middle, faster the deeper the pointer is in the band along
 * its top or bottom edge, and fastest past the edge (over the search box or
 * the footer).
 */
export function dragScrollStep(box: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'height'>, { x, y }: { x: number; y: number }): number {
  if (x < box.left || x > box.right) return 0;
  const band = Math.min(DRAG_SCROLL.band, box.height / 4);
  const depth = y < box.top + band ? y - (box.top + band) : y > box.bottom - band ? y - (box.bottom - band) : 0;
  if (!depth) return 0;
  const ratio = Math.min(1, Math.abs(depth) / band);
  return Math.sign(depth) * Math.max(1, Math.round(ratio * DRAG_SCROLL.maxStep));
}

/** Follows one drag from its start to its end; nothing of it is state of the page. */
function createDragSession(store: WorkbenchStore, actions: WorkbenchActions, onDragging: (isDragging: boolean) => void) {
  let source: DragSource | null = null;
  let tree: HTMLElement | null = null;
  let dragged: HTMLElement | null = null;
  let marker: { element: HTMLElement; className: string } | null = null;
  let isOnAction = false;
  // Where the last `dragover` saw the pointer, and when; the tree scrolls while it rests near an edge.
  let pointer: { x: number; y: number; at: number } | null = null;
  let frame = 0;

  const mark = (action: DropAction | null) => {
    if (marker?.element === action?.element && marker?.className === action?.className) return;
    marker?.element.classList.remove(marker.className);
    marker = action ? { element: action.element, className: action.className } : null;
    marker?.element.classList.add(marker.className);
  };

  const scroll = (now: number) => {
    frame = 0;
    // Over a frame the drag is that page's; this one stops hearing where the pointer is.
    if (!tree || !source || !pointer || now - pointer.at > DRAG_SCROLL.quietMs) return;
    const step = dragScrollStep(tree.getBoundingClientRect(), pointer);
    if (!step) return;
    const before = tree.scrollTop;
    tree.scrollTop = before + step;
    if (tree.scrollTop !== before) frame = requestAnimationFrame(scroll);
  };

  // Browsers repeat `dragover` while the pointer rests, which keeps the scrolling going.
  const followPointer = (event: globalThis.DragEvent) => {
    pointer = { x: event.clientX, y: event.clientY, at: performance.now() };
    if (!frame) frame = requestAnimationFrame(scroll);
  };

  const end = () => {
    if (!source) return;
    mark(null);
    dragged?.classList.remove('is-dragging');
    dragged = null;
    source = null;
    pointer = null;
    cancelAnimationFrame(frame);
    frame = 0;
    document.removeEventListener('dragover', followPointer);
    onDragging(false);
  };

  const actionAt = (event: DragEvent<HTMLElement>) =>
    source && event.target instanceof Element ? readDropAction(source, event.target, event.clientY) : null;

  return {
    end,
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        isOnAction = event.target instanceof Element && Boolean(event.target.closest('[data-row-action]'));
      },
      onDragStart: (event: DragEvent<HTMLElement>) => {
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-drag-kind]') : null;
        if (!row || isOnAction) {
          event.preventDefault();
          return;
        }
        const { dragKind = '', dragList = '', dragId = '', sessionKey = '', repositoryKey = '' } = row.dataset;
        const state = store.getState();
        const repository = state.repositories.find((item) => item.key === repositoryKey);
        source = {
          kind: dragKind,
          list: dragList,
          id: dragId,
          sessionKey,
          repositoryKey,
          ownerId: state.sessionsByKey[sessionKey]?.projectId ?? '',
          holders: repository ? projectsWithDirectory(state, repository).map((project) => project.id) : [],
        };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(DRAG_TYPE, dragId);
        tree = event.currentTarget;
        dragged = row;
        row.classList.add('is-dragging');
        // The whole page, so the tree also scrolls while the pointer is above or below it.
        document.addEventListener('dragover', followPointer);
        onDragging(true);
      },
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!source) return;
        const action = actionAt(event);
        mark(action);
        if (!action) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) mark(null);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!source) return;
        event.preventDefault();
        const action = actionAt(event);
        const dropped = source;
        end();
        if (action) runDrop(action, dropped, store, actions);
      },
      onDragEnd: end,
    },
  };
}

/**
 * Dragging in the sidebar's tree; the handlers go on the tree's element.
 * While `onDragging` said true its rows must stay as they are, since replacing
 * the dragged one would drop it. `onDragging` must stay the same function.
 */
export function useSidebarDrag(onDragging: (isDragging: boolean) => void) {
  const store = useWorkbenchStore();
  const actions = useWorkbenchActions();
  const { closeMenu } = useWorkbenchMenus();
  const session = useMemo(() => createDragSession(store, actions, (isDragging) => {
    if (isDragging) closeMenu();
    onDragging(isDragging);
  }), [actions, closeMenu, onDragging, store]);
  useEffect(() => session.end, [session]);
  return session.handlers;
}
