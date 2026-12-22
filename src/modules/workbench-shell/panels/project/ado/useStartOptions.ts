import { useEffect, useMemo, useState } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { StartOptions } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

export type StartOptionsReader = (nodeId: string) => Promise<StartOptions>;

const FRESH_MS = 60_000;
const TIMEOUT_MS = 40_000;

/** Reads machines' start choices, each once a minute at most; one that cannot start yet is asked again, as it may just have been upgraded. */
function createStartOptionsReader(portalApi: PortalApiClient, projectId: string): StartOptionsReader {
  const known = new Map<string, { at: number; result: Promise<StartOptions> }>();
  return (nodeId) => {
    const cached = known.get(nodeId);
    if (cached && cached.at > Date.now() - FRESH_MS) return cached.result;
    const result = portalApi.request<StartOptions>(
      `/api/workbench/projects/${encodeURIComponent(projectId)}/ado/intake/start-options?nodeId=${encodeURIComponent(nodeId)}`,
      { timeoutMs: TIMEOUT_MS },
    );
    known.set(nodeId, { at: Date.now(), result });
    result.then(
      (value) => {
        if (!value?.startable) known.delete(nodeId);
      },
      () => known.delete(nodeId),
    );
    return result;
  };
}

export function useStartOptionsReader(portalApi: PortalApiClient, projectId: string): StartOptionsReader {
  return useMemo(() => createStartOptionsReader(portalApi, projectId), [portalApi, projectId]);
}

export type MachineOptions = {
  /** Null while they are read, or when they could not be. */
  options: StartOptions | null;
  error: string;
  loading: boolean;
};

/** The start choices of the machine a dialog has picked. */
export function useStartOptions(read: StartOptionsReader, nodeId: string): MachineOptions {
  const [state, setState] = useState<{ nodeId: string; options: StartOptions | null; error: string }>({
    nodeId: '',
    options: null,
    error: '',
  });
  useEffect(() => {
    if (!nodeId) return;
    let current = true;
    read(nodeId).then(
      (options) => {
        if (current) setState({ nodeId, options, error: '' });
      },
      (error: unknown) => {
        if (current) setState({ nodeId, options: null, error: errorMessage(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [nodeId, read]);
  const loaded = state.nodeId === nodeId;
  return { options: loaded ? state.options : null, error: loaded ? state.error : '', loading: Boolean(nodeId) && !loaded };
}
