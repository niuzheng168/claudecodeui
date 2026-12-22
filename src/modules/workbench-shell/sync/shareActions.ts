import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';
import { errorStatus, errorText } from '@/modules/workbench-shell/sync/engineCore';
import type { EngineCore } from '@/modules/workbench-shell/sync/engineCore';
import type { WorkbenchInboxMessage, WorkbenchSharedGrant } from '@/modules/workbench-shell/store';

export type ShareActions = Pick<WorkbenchActions,
  | 'reloadInbox' | 'respondToMessage' | 'reloadShared' | 'readSessionGrants' | 'shareSession' | 'setGrantPreviews' | 'revokeGrant'
>;

function isUnsupported(error: unknown): boolean {
  return [404, 405].includes(errorStatus(error) ?? 0);
}

/** Messages from other users, and the sessions they share with the user and the user with them. */
export function createShareActions(core: EngineCore): ShareActions {
  const { state, portalApi } = core;
  // A Portal without the API is not asked again.
  let inboxSupported = true;
  let sharedSupported = true;

  const reloadInbox = async () => {
    if (!inboxSupported) return;
    try {
      const page = await portalApi.messages.list({ box: 'inbox', status: 'awaiting_confirmation', limit: 200 });
      state.inbox = Array.isArray(page?.items) ? page.items as WorkbenchInboxMessage[] : [];
      core.render();
    } catch (error) {
      if (isUnsupported(error)) inboxSupported = false;
    }
  };

  const reloadShared = async () => {
    if (!sharedSupported) return;
    try {
      const [received, given] = await Promise.all([portalApi.grants.list({ role: 'user' }), portalApi.grants.list()]);
      state.sharedWithMe = (received?.items ?? []) as WorkbenchSharedGrant[];
      state.sharedByMe = (given?.items ?? []) as WorkbenchSharedGrant[];
      core.render();
    } catch (error) {
      if (isUnsupported(error)) sharedSupported = false;
    }
  };

  return {
    reloadInbox,
    respondToMessage: async (messageId, accept) => {
      let failure = '';
      try {
        const result = await portalApi.messages.decide(messageId, accept ? 'accept' : 'decline') as {
          status?: string; error?: { message?: string };
        };
        if (result?.status === 'failed') {
          failure = `没有交给 agent：${result.error?.message ?? '目标会话不可用'}`;
        } else if (result?.status === 'pending') {
          core.notify('目标机器当前不在线，上线后会交给 agent');
        } else {
          core.notify(accept ? '已交给 agent 处理' : '已拒绝消息', 'success');
        }
      } catch (error) {
        failure = errorText(error);
      }
      await reloadInbox();
      return failure;
    },
    reloadShared,
    readSessionGrants: async (address) =>
      ((await portalApi.grants.list({ session: address }))?.items ?? []) as WorkbenchSharedGrant[],
    shareSession: async (payload) => {
      await portalApi.grants.create(payload);
      void reloadShared();
    },
    setGrantPreviews: async (grantId, previews) => {
      await portalApi.grants.setPreviews(grantId, previews);
      void reloadShared();
    },
    revokeGrant: async (grantId) => {
      await portalApi.grants.revoke(grantId);
      void reloadShared();
    },
  };
}
