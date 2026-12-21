import { memo, useMemo } from 'react';

import { SharedSessionApp } from '@/modules/shared-session';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store/workbenchStore';

export type SharedSessionInlineProps = {
  grantId: string;
  grant: WorkbenchSharedGrant | null;
  apiRoot?: string;
  viewerUsername?: string | null;
  sharedSessionPrefix?: string;
};

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Renders another user's shared session inline inside the Unified React Shell
 * main region without an iframe by mounting `SharedSessionApp` in `embedded`
 * mode directly against the Portal's `/shared-sessions/<grantId>/api` prefix.
 */
function SharedSessionInlineBase({
  grantId,
  grant,
  apiRoot,
  viewerUsername = null,
  sharedSessionPrefix = '/shared-sessions',
}: SharedSessionInlineProps) {
  const runtime = useMemo(() => {
    const cleanPrefix = `/${sharedSessionPrefix.replace(/^\/+|\/+$/g, '')}`;
    const resolvedApi =
      readString(apiRoot)
      ?? readString(grant?.apiRoot)
      ?? `${cleanPrefix}/${encodeURIComponent(grantId)}/api`;

    return {
      grantId,
      api: resolvedApi,
      address: readString(grant?.address),
      sessionId: readString(grant?.sessionId) ?? grantId,
      provider: readString(grant?.provider) ?? 'claude',
      title: readString(grant?.title),
      owner: readString(grant?.ownerName) ?? readString(grant?.owner) ?? 'Owner',
      viewer: viewerUsername,
      mode: grant?.mode === 'auto' ? 'auto' : 'confirm',
      approvals: grant?.approvals === 'user' ? 'user' : 'owner',
      expiresAt: readString(grant?.expiresAt),
    };
  }, [apiRoot, grant, grantId, sharedSessionPrefix, viewerUsername]);

  return (
    <div
      className="wb-shared-session-inline relative h-full w-full overflow-hidden"
      data-testid="shared-session-inline"
    >
      <SharedSessionApp key={grantId} runtime={runtime} embedded />
    </div>
  );
}

export const SharedSessionInline = memo(SharedSessionInlineBase);
export default SharedSessionInline;
