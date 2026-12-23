import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import { copyAddressItem } from '@/modules/workbench-shell/menus/sessionMenu';
import type { MenuContent } from '@/modules/workbench-shell/menus/sessionMenu';
import { sharedTitle } from '@/modules/workbench-shell/model/sharedModel';
import { serializeWorkbenchRoute } from '@/modules/workbench-shell/routing/routeUrl';
import { providerLabel } from '@/modules/workbench-shell/sidebar/sidebarModel';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';

/** What one can do with a session another user shared, from its row. */
export function sharedSessionMenu(grant: WorkbenchSharedGrant, actions: WorkbenchActions): MenuContent {
  const label = providerLabel(grant.session.provider);
  const open = () => actions.openShared(grant);
  const copyAddress = copyAddressItem(grant.session.address, '让你自己会话里的 agent 用它发消息，回复会回到那个会话');
  return {
    heading: {
      title: sharedTitle(grant),
      detail: [`${grant.owner ?? '未知用户'} 共享`, label ? `${label} 会话` : ''].filter(Boolean).join(' · '),
    },
    items: grant.access === 'chat'
      ? [
        { label: '打开', run: open },
        {
          label: '新标签页打开',
          run: () => {
            window.open(serializeWorkbenchRoute({ kind: 'shared-session', grantId: grant.id }), '_blank', 'noopener');
          },
        },
        'separator',
        copyAddress,
      ]
      : [{ label: '发消息…', run: open }, copyAddress],
  };
}
