import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import {
  buildSessionTree,
  pinnedRows,
  placePins,
  sessionKey,
  withSubSessions,
} from '@/modules/workbench-shell/model/workbenchModel';
import type { SessionTreeNode } from '@/modules/workbench-shell/model/workbenchModel';
import { errorText, refOf, sessionTitle } from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore, SessionRow } from '@/modules/workbench-shell/sync/engineCore';
import type { Listings } from '@/modules/workbench-shell/sync/listings';

// What the order API stores per list; longer arrangements keep their head.
const ORDER_MAX_IDS = 500;
const ORDER_MAX_ID_LENGTH = 1200;
const ORDER_MAX_CHARS = 60_000;

const TREE_KEYS = {
  keyOf: (row: SessionRow) => row.key,
  parentKeyOf: (row: SessionRow) =>
    (row.session.parentSessionId ? sessionKey(row.node.id, row.session.parentSessionId) : null),
};

function treeKeys(node: SessionTreeNode<SessionRow>): string[] {
  return [node.key, ...node.children.flatMap(treeKeys)];
}

/** "及 N 个子会话" after a session's name, when it has any. */
export function childrenText(count: number): string {
  return count > 0 ? `及 ${count} 个子会话` : '';
}

export type ListActions = Pick<WorkbenchActions,
  | 'saveOrder' | 'pinSessions' | 'unpinSessions' | 'dropPin' | 'pinnedBy'
  | 'unwatchSession' | 'rewatchSession' | 'unwatchedAbove' | 'moveSessions'
> & {
  /** Moves sessions by hand in one request; throws. */
  placeSessions: (placements: Array<{ nodeId: string; sessionId: string; projectId: string | null }>) => Promise<void>;
  /** Sessions deleted for good leave 置顶 and 取消关注 too. */
  forgetSessions: (keys: readonly string[]) => void;
};

/** The user's own arrangement: order, 置顶, 取消关注 and which project a session belongs to. */
export function createListActions(core: EngineCore, listings: Pick<Listings, 'adoptPins' | 'adoptUnwatched'>): ListActions {
  const { state, portalApi } = core;
  // Only the latest change's answer is taken.
  let pinRequests = 0;
  let unwatchRequests = 0;

  /**
   * Pins `keys` together just before `before` or after `after`, else first, or
   * unpins them. Shown at once and put back if the Portal refuses; its answer
   * is the whole list, which also brings what another device changed.
   */
  const updatePins = async (
    keys: readonly string[],
    pinned: boolean,
    { before, after }: { before?: string | null; after?: string | null } = {},
  ) => {
    const request = (pinRequests += 1);
    const previous = state.pins;
    state.pins = pinned ? placePins(previous, keys, { before, after }) : previous.filter((key) => !keys.includes(key));
    core.render();
    try {
      const result = await portalApi.pins.update({
        sessions: keys.map(refOf),
        pinned,
        ...(before ? { before: refOf(before) } : {}),
        ...(after ? { after: refOf(after) } : {}),
      });
      if (request === pinRequests) listings.adoptPins(result?.pins);
    } catch (error) {
      if (request === pinRequests) state.pins = previous;
      throw error;
    } finally {
      core.render();
    }
  };

  const undone = (task: Promise<unknown>) => {
    task.catch((error) => core.notify(`没有撤销：${errorText(error)}`, 'error'));
  };

  const pinnedForest = () => buildSessionTree(pinnedRows(state.pins, core.sessionRows(), TREE_KEYS), TREE_KEYS);

  /**
   * The trees of the pinned list that show any of `keys`, and every pin that
   * keeps one of `keys` there: unpinning a session takes its whole tree out,
   * since a session under a pinned one would otherwise stay.
   */
  const pinnedTrees = (keys: readonly string[]) => {
    const roots = pinnedForest().filter((tree) => treeKeys(tree).some((key) => keys.includes(key)));
    const inside = new Set([...keys, ...roots.flatMap(treeKeys)]);
    return { roots, pins: state.pins.filter((key) => inside.has(key)) };
  };

  /** Puts unpinned sessions back where they were: each run of them after the pin before it. */
  const restorePins = async (previous: readonly string[], keys: readonly string[]) => {
    const runs: Array<{ after: string | null; keys: string[] }> = [];
    previous.forEach((key, index) => {
      if (!keys.includes(key)) return;
      const run = runs.at(-1);
      if (run && run.keys.at(-1) === previous[index - 1]) run.keys.push(key);
      else runs.push({ after: previous[index - 1] ?? null, keys: [key] });
    });
    for (const run of runs) await updatePins(run.keys, true, { after: run.after });
  };

  const updateUnwatched = async (keys: readonly string[], unwatched: boolean) => {
    const request = (unwatchRequests += 1);
    const previous = state.unwatched;
    const rest = previous.filter((key) => !keys.includes(key));
    state.unwatched = unwatched ? [...keys, ...rest] : rest;
    core.render();
    try {
      const result = await portalApi.unwatched.update(keys.map(refOf), unwatched);
      if (request === unwatchRequests) listings.adoptUnwatched(result?.unwatched);
    } catch (error) {
      if (request === unwatchRequests) state.unwatched = previous;
      throw error;
    } finally {
      core.render();
    }
  };

  const changeWatch = async (keys: readonly string[], unwatched: boolean, done: string) => {
    try {
      await updateUnwatched(keys, unwatched);
    } catch (error) {
      core.notify(`没有${unwatched ? '取消' : '恢复'}关注：${errorText(error)}`, 'error');
      return;
    }
    core.notify(done, 'success', { label: '撤销', run: () => undone(updateUnwatched(keys, !unwatched)) });
  };

  /** "「标题」" for a notice; nothing for a session whose title is not known. */
  const quoted = (key: string) => {
    const { nodeId, sessionId } = refOf(key);
    const session = core.findSession(nodeId, sessionId)?.session;
    const title = session ? sessionTitle(session) : state.unwatchedLookups.get(key)?.title;
    return title ? `「${title}」` : '这个会话';
  };

  const unwatchedAbove = (key: string) => {
    const rows = core.sessionRows();
    return state.unwatched.filter((entry) => entry === key || withSubSessions([entry], rows, TREE_KEYS).has(key));
  };

  const placeSessions: ListActions['placeSessions'] = async (placements) => {
    const known = state.workbench.placements;
    const before = placements.map((placement) => {
      const key = sessionKey(placement.nodeId, placement.sessionId);
      return { key, had: known.has(key), previous: known.get(key) ?? null };
    });
    for (const { nodeId, sessionId, projectId } of placements) known.set(sessionKey(nodeId, sessionId), projectId);
    core.render();
    try {
      await portalApi.sessions.place(placements);
    } catch (error) {
      for (const { key, had, previous } of before) {
        if (had) state.workbench.placements.set(key, previous);
        else state.workbench.placements.delete(key);
      }
      core.render();
      throw error;
    }
  };

  return {
    saveOrder: async (list, keys) => {
      if (!keys) return;
      const ids = keys.filter((key) => key.length <= ORDER_MAX_ID_LENGTH).slice(0, ORDER_MAX_IDS);
      while (ids.length && JSON.stringify(ids).length > ORDER_MAX_CHARS) ids.pop();
      const previous = state.orders.get(list);
      state.orders.set(list, ids);
      core.render();
      try {
        await portalApi.order.update(list, ids);
      } catch (error) {
        if (state.orders.get(list) === ids) {
          if (previous) state.orders.set(list, previous);
          else state.orders.delete(list);
          core.render();
        }
        core.notify(`顺序没有保存：${errorText(error)}`, 'error');
      }
    },

    pinSessions: async (sessions) => {
      const rows = core.sessionRows();
      const held = new Set(pinnedRows(state.pins, rows, TREE_KEYS).map((row) => row.key));
      const keys = sessions.filter((key) => !held.has(key));
      const name = sessions.length === 1
        ? `「${core.sessionTitleOf(sessions[0])}」${childrenText(pinnedRows(keys, rows, TREE_KEYS).length - keys.length)}`
        : ` ${keys.length} 个会话`;
      if (!keys.length) {
        core.notify(sessions.length === 1 ? `${name}已置顶` : '这些会话已置顶');
        return;
      }
      try {
        await updatePins(keys, true);
      } catch (error) {
        core.notify(`没有置顶：${errorText(error)}`, 'error');
        return;
      }
      core.notify(`已置顶${name}`, 'success', { label: '撤销', run: () => undone(updatePins(keys, false)) });
    },

    unpinSessions: async (keys) => {
      const previous = state.pins;
      const { roots, pins } = pinnedTrees(keys);
      if (!pins.length) return;
      const tree = roots.length === 1 && keys.every((key) => treeKeys(roots[0]).includes(key)) ? roots[0] : null;
      const name = tree
        ? `「${sessionTitle(tree.row.session)}」${childrenText(treeKeys(tree).length - 1)}`
        : keys.length > 1 ? ` ${keys.length} 个会话` : '';
      try {
        await updatePins(pins, false);
      } catch (error) {
        core.notify(`没有取消置顶：${errorText(error)}`, 'error');
        return;
      }
      core.notify(`已取消置顶${name}`, 'success', { label: '撤销', run: () => undone(restorePins(previous, pins)) });
    },

    dropPin: async (key, anchor) => {
      const added = !state.pins.includes(key);
      const next = placePins(state.pins, [key], anchor);
      if (next.length === state.pins.length && next.every((item, index) => item === state.pins[index])) return;
      try {
        await updatePins([key], true, anchor);
      } catch (error) {
        core.notify(`${added ? '没有置顶' : '顺序没有保存'}：${errorText(error)}`, 'error');
        return;
      }
      if (!added) return;
      const children = pinnedRows([key], core.sessionRows(), TREE_KEYS).length - 1;
      core.notify(`已置顶「${core.sessionTitleOf(key)}」${childrenText(children)}`, 'success', {
        label: '撤销', run: () => undone(updatePins([key], false)),
      });
    },

    pinnedBy: (key) => pinnedTrees([key]).roots[0]?.key ?? (state.pins.includes(key) ? key : null),

    unwatchSession: (key) => changeWatch([key], true, `已取消关注${quoted(key)}，移到了项目页最下面`),
    rewatchSession: async (key) => {
      const keys = unwatchedAbove(key);
      if (keys.length) await changeWatch(keys, false, `已恢复关注${quoted(key)}`);
    },
    unwatchedAbove,

    moveSessions: async (keys, projectId) => {
      const target = core.projectById(projectId);
      const rows = keys.map((key) => core.sessionRow(key)).filter((row): row is SessionRow => row !== null);
      const moving = rows.filter((row) => core.sessionProjectId(row) !== projectId);
      const name = rows.length === 1 ? `「${sessionTitle(rows[0].session)}」` : ` ${moving.length} 个会话`;
      if (!moving.length) {
        const subject = rows.length === 1 ? name : '这些会话';
        core.notify(target ? `${subject}已在「${target.name}」中` : `${subject}不属于任何项目`);
        return true;
      }
      const previous = moving.map((row) => ({ ...refOf(row.key), projectId: core.sessionProjectId(row) }));
      try {
        await placeSessions(moving.map((row) => ({ ...refOf(row.key), projectId })));
      } catch (error) {
        core.notify(`没有完成：${errorText(error)}`, 'error');
        return false;
      }
      const sources = new Set(previous.map((placement) => placement.projectId));
      const source = sources.size === 1 ? core.projectById([...sources][0]) : null;
      core.notify(
        target ? `已把${name}移到「${target.name}」` : `已把${name}移出${source ? `「${source.name}」` : '项目'}`,
        'success',
        { label: '撤销', run: () => undone(placeSessions(previous)) },
      );
      return true;
    },

    placeSessions,

    forgetSessions: (keys) => {
      const pinned = keys.filter((key) => state.pins.includes(key));
      if (pinned.length) updatePins(pinned, false).catch(() => {});
      const unwatched = keys.filter((key) => state.unwatched.includes(key));
      if (unwatched.length) updateUnwatched(unwatched, false).catch(() => {});
    },
  };
}
