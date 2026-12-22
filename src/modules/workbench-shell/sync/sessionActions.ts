import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import { copiesOf, sessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { reportPortalChanges } from '@/modules/workbench-shell/sync/activity';
import {
  LIST_CONCURRENCY,
  SYNC_TIMEOUT_MS,
  errorStatus,
  errorText,
  providerOf,
  refOf,
  runLimited,
  sessionTitle,
} from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore, ListedProject, SessionContext } from '@/modules/workbench-shell/sync/engineCore';
import { childrenText } from '@/modules/workbench-shell/sync/listActions';
import type { ListActions } from '@/modules/workbench-shell/sync/listActions';
import type { Listings } from '@/modules/workbench-shell/sync/listings';

type Settled = { done: SessionContext[]; failed: Array<{ context: SessionContext; error: unknown }> };

export type SessionActions = Pick<WorkbenchActions,
  | 'renameSession' | 'readProviderSessionId' | 'forkSession' | 'detachSession' | 'detachDesktopSession'
  | 'archiveSessions' | 'runningSessions' | 'deleteSessions' | 'descendantsOf' | 'loadSession'
>;

/** `/api/providers/sessions/<id>` on the session's machine. */
function sessionPath(sessionId: string, suffix = ''): string {
  return `/api/providers/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/** "已归档 3 个会话；1 个正在运行，没有归档；1 个归档失败：…" */
function bulkText(verb: string, done: number, skipped: number, failed: Settled['failed']): string {
  return [
    done ? `已${verb} ${done} 个会话` : '',
    skipped ? `${skipped} 个正在运行，没有${verb}` : '',
    failed.length ? `${failed.length} 个${verb}失败：${errorText(failed[0].error)}` : '',
  ].filter(Boolean).join('；');
}

function dedupe(contexts: readonly SessionContext[]): SessionContext[] {
  return [...new Map(contexts.map((context) => [context.key, context])).values()];
}

/** What can be done to a session on its machine, with its copies on others and what the Portal keeps about it. */
export function createSessionActions(core: EngineCore, { listings, lists, openSession, leaveSession, unfold }: {
  listings: Listings;
  lists: ListActions;
  openSession: (nodeId: string, sessionId: string) => void;
  /** Leaves the page of a session that is gone. */
  leaveSession: (key: string) => void;
  /** Shows the sessions under one in the sidebar. */
  unfold: (key: string) => void;
}): SessionActions {
  const { state } = core;

  const request = <T>(context: SessionContext, suffix: string, options: { method: string; body?: unknown; timeoutMs?: number }) =>
    core.nodeRequest<T>(context.node.id, sessionPath(context.session.id, suffix), options);

  const contextOf = (key: string): SessionContext => {
    const context = core.sessionContext(key);
    if (!context) throw new Error('会话不在列表里了，请刷新后重试');
    return context;
  };

  const contextsOf = (keys: readonly string[]) =>
    keys.map((key) => core.sessionContext(key)).filter((context): context is SessionContext => context !== null);

  /** Loaded sessions under one on the same machine, cycle-safe. */
  const descendants = (context: SessionContext): SessionContext[] => {
    const byParent = new Map<string, SessionContext[]>();
    for (const project of state.machines.get(context.node.id)?.projects ?? []) {
      for (const session of project.sessions) {
        if (!session.parentSessionId) continue;
        const child = { key: sessionKey(context.node.id, session.id), node: context.node, project, session, provider: providerOf(session) };
        byParent.set(session.parentSessionId, [...(byParent.get(session.parentSessionId) ?? []), child]);
      }
    }
    const visited = new Set([context.session.id]);
    const queue = [context.session.id];
    const found: SessionContext[] = [];
    while (queue.length) {
      for (const child of byParent.get(queue.shift() as string) ?? []) {
        if (visited.has(child.session.id)) continue;
        visited.add(child.session.id);
        found.push(child);
        queue.push(child.session.id);
      }
    }
    return found;
  };

  /** The copies other machines list of a session, such as the one a desktop app keeps of a session it runs over SSH. */
  const copyContexts = (context: SessionContext): SessionContext[] =>
    copiesOf(
      state.nodes.map((node) => ({ nodeId: node.id, projects: state.machines.get(node.id)?.projects ?? undefined })),
      context.node.id,
      context.session,
    ).flatMap((copy) => {
      const node = core.nodeById(copy.nodeId);
      return node ? [{
        key: sessionKey(copy.nodeId, copy.session.id), node, project: copy.project as ListedProject,
        session: copy.session, provider: providerOf(copy.session),
      }] : [];
    });

  /** The keys among these their machine is still answering in; archiving or deleting them now would cut that short. */
  const running = async (contexts: ReadonlyArray<Pick<SessionContext, 'node'>>): Promise<Set<string>> => {
    const busy = new Set<string>();
    await Promise.all([...new Set(contexts.map((context) => context.node.id))].map(async (nodeId) => {
      try {
        const result = await core.nodeRequest<{ data?: { sessions?: Array<{ sessionId?: string; background?: boolean }> } }>(
          nodeId, '/api/providers/sessions/running',
        );
        for (const entry of result?.data?.sessions ?? []) {
          if (typeof entry?.sessionId === 'string' && !entry.background) busy.add(sessionKey(nodeId, entry.sessionId));
        }
      } catch {
        // A machine that does not answer is not known to be busy.
      }
    }));
    return busy;
  };

  const settle = async (contexts: readonly SessionContext[], task: (context: SessionContext) => Promise<unknown>): Promise<Settled> => {
    const settled: Settled = { done: [], failed: [] };
    await runLimited(contexts, LIST_CONCURRENCY, async (context) => {
      try {
        await task(context);
        settled.done.push(context);
      } catch (error) {
        settled.failed.push({ context, error });
      }
    });
    return settled;
  };

  const reload = (contexts: readonly SessionContext[]) => {
    for (const nodeId of new Set(contexts.map((context) => context.node.id))) void listings.loadMachine(nodeId);
  };

  const report = (contexts: readonly SessionContext[], change: 'archived' | 'restored' | 'deleted') => {
    void reportPortalChanges(core, contexts.map((context) => ({
      ...refOf(context.key),
      change,
      ...(context.provider === 'claude' || context.provider === 'codex' ? { provider: context.provider } : {}),
    })));
  };

  /** Takes a session off the page at once; its cards must not come back with the next poll. */
  const forget = (context: SessionContext) => {
    const { key, project, session } = context;
    const index = project.sessions.findIndex((item) => item.id === session.id);
    if (index >= 0) {
      project.sessions.splice(index, 1);
      project.total = Math.max(0, project.total - 1);
      core.touchListings();
    }
    // A pinned session stays pinned, out of sight until it is restored.
    const lookup = { status: 'archived', title: sessionTitle(session), at: Date.now() } as const;
    if (state.pins.includes(key)) state.pinLookups.set(key, lookup);
    if (state.unwatched.includes(key)) state.unwatchedLookups.set(key, lookup);
    state.portal.sessions = state.portal.sessions.filter((entry) => sessionKey(entry.nodeId, entry.sessionId) !== key);
    state.portal.byKey.delete(key);
    state.portal.hidden.set(key, Date.now());
    leaveSession(key);
  };

  /** Forgets that a session was hidden; its card comes back with the Portal's next answer. */
  const unhide = (contexts: readonly SessionContext[]) => {
    for (const { key } of contexts) {
      state.pinLookups.delete(key);
      state.unwatchedLookups.delete(key);
      state.portal.hidden.delete(key);
      state.portal.lookups.delete(key);
    }
  };

  /** Both kinds of archiving; machines that cannot leave the memory alone must not archive the ordinary way instead. */
  const archive = async (context: SessionContext, withoutMemory: boolean) => {
    if (!withoutMemory) {
      return request<{ data?: { archivedSessionIds?: string[] } }>(context, '', { method: 'DELETE', timeoutMs: SYNC_TIMEOUT_MS });
    }
    let result: { data?: { action?: string; memorySkipped?: boolean; archivedSessionIds?: string[] } };
    try {
      result = await request(context, '/archive-without-memory', { method: 'POST', body: {}, timeoutMs: SYNC_TIMEOUT_MS });
    } catch (error) {
      if ([404, 405].includes(errorStatus(error) ?? 0)) {
        throw new Error('此节点尚不支持“归档但不记忆”，或会话已不存在；请刷新列表并升级来源节点后重试');
      }
      throw error;
    }
    if (result?.data?.action !== 'archived' || result.data.memorySkipped !== true) {
      throw new Error('节点未确认“不记忆”，请刷新列表检查归档状态；不会回退为普通归档');
    }
    return result;
  };

  /** What the machine said it archived: the session and those under it. */
  const archivedBy = (context: SessionContext, result: { data?: { archivedSessionIds?: string[] } } | null, children: readonly SessionContext[]) => {
    const ids = (result?.data?.archivedSessionIds ?? []).filter((id) => typeof id === 'string' && id.trim());
    if (!ids.length) return dedupe([context, ...children]);
    return dedupe(ids.map((id) => {
      if (id === context.session.id) return context;
      const key = sessionKey(context.node.id, id);
      return core.sessionContext(key) ?? { ...context, key, session: { id, summary: '' } };
    }));
  };

  /**
   * Archives, with the same memory choice, the copies of sessions just
   * archived, so none shows in its session's place. A copy still answering on
   * its machine is left; `left` says so for the notice.
   */
  const archiveCopies = async (copies: readonly SessionContext[], busy: ReadonlySet<string>, withoutMemory: boolean) => {
    const skipped = copies.filter((copy) => busy.has(copy.key));
    const due = copies.filter((copy) => !busy.has(copy.key));
    due.forEach(forget);
    const { done, failed } = await settle(due, (copy) => archive(copy, withoutMemory));
    report(done, 'archived');
    unhide(failed.map((item) => item.context));
    reload(due);
    const where = (contexts: readonly SessionContext[]) => [...new Set(contexts.map((context) => context.node.name))].join('、');
    return {
      done,
      left: [
        skipped.length ? `；${where(skipped)} 上的副本正在运行，没有归档` : '',
        failed.length ? `；${where(failed.map((item) => item.context))} 上的副本归档失败：${errorText(failed[0].error)}` : '',
      ].join(''),
    };
  };

  const requestRestore = (context: SessionContext) => request(context, '/restore', { method: 'POST', body: {} });

  const restore = async (contexts: readonly SessionContext[], copies: readonly SessionContext[], name: string | null) => {
    const { done, failed } = await settle(contexts, requestRestore);
    core.notify(
      !failed.length && name ? `已恢复${name}` : contexts.length === 1 && failed.length ? `恢复失败：${errorText(failed[0].error)}` : bulkText('恢复', done.length, 0, failed),
      failed.length ? 'error' : 'success',
    );
    report(done, 'restored');
    unhide(contexts);
    reload(contexts);
    const restored = new Set(done.map((context) => context.session.id));
    const due = copies.filter((copy) => restored.has(copy.session.id));
    if (!due.length) return;
    const again = await settle(due, requestRestore);
    report(again.done, 'restored');
    unhide(due);
    reload(due);
  };

  const patchSession = (key: string, change: (context: SessionContext) => void) => {
    // The machine may have listed its sessions again while the request was out.
    const current = core.sessionContext(key);
    if (current) change(current);
    core.touchListings();
    core.render();
  };

  return {
    renameSession: async (key, title) => {
      const context = contextOf(key);
      await request(context, '', { method: 'PUT', body: { summary: title } });
      patchSession(key, (current) => { current.session.summary = title; });
      void listings.loadMachine(context.node.id);
    },

    readProviderSessionId: async (key) => {
      const { nodeId, sessionId } = refOf(key);
      try {
        const result = await core.nodeRequest<{ data?: { sessionId?: string } }>(nodeId, sessionPath(sessionId, '/provider-id'));
        return result?.data?.sessionId ? { id: result.data.sessionId } : { error: '这个会话还没有 ID' };
      } catch (error) {
        return { error: errorText(error) };
      }
    },

    forkSession: async (key) => {
      const context = core.sessionContext(key);
      if (!context) return;
      const { placements, supported } = state.workbench;
      const placed = supported && placements.has(key);
      const projectId = placements.get(key) ?? null;
      core.notify(`正在 Fork「${sessionTitle(context.session)}」…`);
      try {
        const result = await request<{ data?: { sessionId?: string; sessionName?: string } }>(
          context, '/fork', { method: 'POST', body: {}, timeoutMs: SYNC_TIMEOUT_MS },
        );
        const forkedId = result?.data?.sessionId;
        if (!forkedId) throw new Error('节点没有返回新会话');
        unfold(key);
        if (placed) await lists.placeSessions([{ nodeId: context.node.id, sessionId: forkedId, projectId }]).catch(() => {});
        core.notify(`已 Fork 为「${result.data?.sessionName || '新会话'}」`, 'success');
        openSession(context.node.id, forkedId);
        void listings.loadMachine(context.node.id);
      } catch (error) {
        core.notify(`Fork 失败：${errorText(error)}`, 'error');
      }
    },

    detachSession: async (key) => {
      const context = core.sessionContext(key);
      if (!context) return;
      try {
        await request(context, '/detach', { method: 'POST', body: {} });
        patchSession(key, (current) => { current.session.parentSessionId = null; });
        core.notify(`已将「${sessionTitle(context.session)}」脱离父会话`, 'success');
        void listings.loadMachine(context.node.id);
      } catch (error) {
        core.notify(`脱离父会话失败：${errorText(error)}`, 'error');
      }
    },

    detachDesktopSession: async (key) => {
      const context = core.sessionContext(key);
      if (!context) return;
      const title = sessionTitle(context.session);
      if ((await running([context])).has(key)) {
        core.notify(`「${title}」正在运行中，请等待当前回复完成后再脱离桌面端`, 'error');
        return;
      }
      core.notify(`正在将「${title}」脱离桌面端…`);
      try {
        await request(context, '/detach-desktop', { method: 'POST', body: {}, timeoutMs: SYNC_TIMEOUT_MS });
        patchSession(key, (current) => { current.session.desktopOwned = false; });
        core.notify(`已将「${title}」脱离桌面端，现在可直接在 Codey 中继续对话`, 'success');
        void listings.loadMachine(context.node.id);
      } catch (error) {
        core.notify(`脱离桌面端失败：${errorText(error)}`, 'error');
      }
    },

    archiveSessions: async (keys, { withoutMemory = false } = {}) => {
      const contexts = contextsOf(keys);
      if (!contexts.length) return [];
      const single = contexts.length === 1 ? contexts[0] : null;
      if (!single) core.notify(`正在归档 ${contexts.length} 个会话${withoutMemory ? '（本次不更新记忆）' : ''}…`);
      const childrenOf = new Map(contexts.map((context) => [context.key, descendants(context)]));
      const targets = dedupe(contexts.flatMap((context) => [context, ...(childrenOf.get(context.key) ?? [])]));
      // Read before the sessions leave the listing: then their copies no longer count as copies.
      const copies = dedupe(targets.flatMap(copyContexts));
      const busy = await running([...targets, ...copies]);
      if (single) {
        const title = sessionTitle(single.session);
        const child = childrenOf.get(single.key)?.find((item) => busy.has(item.key));
        if (busy.has(single.key) || child) {
          core.notify(child && !busy.has(single.key)
            ? `子会话「${sessionTitle(child.session)}」正在运行，停下后再归档`
            : `「${title}」正在运行，停下后再归档`, 'error');
          return [single.key];
        }
      }
      const isBusy = (context: SessionContext) =>
        busy.has(context.key) || (childrenOf.get(context.key) ?? []).some((child) => busy.has(child.key));
      const skipped = contexts.filter(isBusy);
      const eligible = contexts.filter((context) => !isBusy(context));
      // A session under another one to archive goes with it.
      const covered = new Set(eligible.flatMap((context) => (childrenOf.get(context.key) ?? []).map((child) => child.key)));
      const archived: SessionContext[] = [];
      const { failed } = await settle(eligible.filter((context) => !covered.has(context.key)), async (context) => {
        archived.push(...archivedBy(context, await archive(context, withoutMemory), childrenOf.get(context.key) ?? []));
      });
      const done = dedupe(archived);
      const doneIds = new Set(done.map((context) => context.session.id));
      const copying = archiveCopies(copies.filter((copy) => doneIds.has(copy.session.id)), busy, withoutMemory);
      done.forEach(forget);
      report(done, 'archived');
      core.render();
      // Listed again only once the copies are archived, or one of them would show meanwhile.
      const copied = await copying;
      const doneKeys = new Set(done.map((context) => context.key));
      const name = single ? `「${sessionTitle(single.session)}」${childrenText(done.length - 1)}` : null;
      const text = single
        ? failed.length ? `归档失败：${errorText(failed[0].error)}` : `已归档${name}${withoutMemory ? '，本次不更新记忆' : ''}${copied.left}`
        : bulkText('归档', done.length, skipped.length, failed) + (withoutMemory && done.length ? '；本次不更新记忆' : '') + copied.left;
      core.notify(text, done.length ? 'success' : 'error', done.length
        ? { label: '撤销', run: () => void restore(done, copied.done, name) }
        : undefined);
      core.render();
      reload(contexts);
      return contexts.filter((context) => !doneKeys.has(context.key)).map((context) => context.key);
    },

    runningSessions: async (keys) => {
      const busy = await running(contextsOf(keys));
      return new Set(keys.filter((key) => busy.has(key)));
    },

    deleteSessions: async (keys) => {
      const contexts = contextsOf(keys);
      const busy = await running(contexts);
      const idle = contexts.filter((context) => !busy.has(context.key));
      const skipped = contexts.filter((context) => busy.has(context.key));
      if (contexts.length === 1 && skipped.length) throw new Error('这个会话正在运行。等它停下来再删除。');
      const { done, failed } = await settle(idle, (context) =>
        request(context, '?force=true', { method: 'DELETE', timeoutMs: SYNC_TIMEOUT_MS }));
      if (contexts.length === 1 && failed.length) throw failed[0].error;
      done.forEach(forget);
      report(done, 'deleted');
      lists.forgetSessions(done.map((context) => context.key));
      core.notify(
        contexts.length === 1 ? '会话已永久删除' : bulkText('永久删除', done.length, skipped.length, failed),
        failed.length ? 'error' : 'success',
      );
      core.render();
      reload(contexts);
      return [...skipped, ...failed.map((item) => item.context)].map((context) => context.key);
    },

    descendantsOf: (key) => {
      const context = core.sessionContext(key);
      return context ? descendants(context).map((child) => child.key) : [];
    },

    loadSession: async (key) => {
      const { nodeId, sessionId } = refOf(key);
      if (core.findSession(nodeId, sessionId)) return true;
      try {
        if (await listings.loadSession(nodeId, sessionId)) return true;
        core.notify('会话已归档或不可用', 'error');
      } catch (error) {
        core.notify(`读取会话失败：${errorText(error)}`, 'error');
      }
      return false;
    },
  };
}
