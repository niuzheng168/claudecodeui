import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  FolderGit2,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  Wrench,
} from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  branchPrefix,
  homeDirectories,
  homeMachineSummary,
  mergeProjectDirectories,
  parseRepoLines,
  pathKey,
  projectDirectoryBody,
  projectMachineIds,
  readBranchPrefix,
  readProjectHome,
  readProjectRepos,
  repoLines,
  repoProviderLabel,
} from '@/modules/workbench-shell/model';
import type { HomeMachineStatus } from '@/modules/workbench-shell/model';
import {
  errorMessage,
  machineOnlineOf,
} from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';
import { useNodeTransportRegistry } from '@/shared/transport';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type NodeHomeProbeEntry = {
  loading?: boolean;
  preparing?: boolean;
  adding?: boolean;
  status?: HomeMachineStatus | null;
  unsupported?: boolean;
  error?: string;
};

type ProbeResponse = {
  status?: HomeMachineStatus;
  unsupported?: boolean;
  error?: string;
};

export type ProjectHomeSettingsProps = {
  project: WorkbenchProject;
  machines: readonly WorkbenchMachineSummary[];
  portalApi: PortalApiClient;
  transportRegistry?: NodeTransportRegistry | null;
  onProjectUpdated?: (updated?: WorkbenchProject) => Promise<void> | void;
  onNotify?: NotifyFn;
};

const POLL_MS = 3_000;

const HOME_HINT =
  '每台机器上的主目录都是 ~/<主目录>，仓库 clone 在 ~/<主目录>/<目录名>。'
  + '新会话默认开在任务目录（~/<主目录>/tasks/codey-task-<编号>）里，要改哪个仓库就在任务目录里建 worktree，多仓库共用同一分支。'
  + '「准备」会在机器上创建主目录、后台 clone 缺少的仓库（已有目录不动），并把主目录加入项目的目录。';

function isNodeCloning(entry: NodeHomeProbeEntry | undefined): boolean {
  return Boolean(
    entry?.status?.repos?.some((repo) => repo.state === 'queued' || repo.state === 'cloning'),
  );
}

function toneDotClass(tone: 'error' | 'busy' | 'pending' | 'ready' | ''): string {
  switch (tone) {
    case 'ready':
      return 'bg-emerald-500';
    case 'error':
      return 'bg-destructive';
    case 'busy':
      return 'bg-sky-500 animate-pulse';
    case 'pending':
      return 'bg-amber-500';
    default:
      return 'bg-muted-foreground/40';
  }
}

type HomeEditorFormProps = {
  project: WorkbenchProject;
  portalApi: PortalApiClient;
  onClose: () => void;
  onSaved: (updated?: WorkbenchProject) => Promise<void> | void;
  onNotify?: NotifyFn;
};

function HomeEditorForm({
  project,
  portalApi,
  onClose,
  onSaved,
  onNotify,
}: HomeEditorFormProps) {
  const [homeValue, setHomeValue] = useState(project.home ?? '');
  const [reposText, setReposText] = useState(() => repoLines(project.repos));
  const [prefixValue, setPrefixValue] = useState(project.branchPrefix ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');

    let changes: Record<string, unknown>;
    try {
      const normalizedHome = readProjectHome(homeValue);
      const parsedRepos = normalizedHome ? readProjectRepos(parseRepoLines(reposText)) : [];
      const normalizedPrefix = readBranchPrefix(prefixValue);
      changes = {
        home: normalizedHome,
        repos: parsedRepos,
        branchPrefix: normalizedPrefix,
      };
    } catch (err) {
      setError(errorMessage(err, '配置格式不正确'));
      return;
    }

    setBusy(true);
    try {
      const res = await portalApi.projects.update(project.id, changes);
      const updated =
        res && typeof res === 'object' && res.project && typeof res.project === 'object'
          ? (res.project as WorkbenchProject)
          : undefined;
      onNotify?.('主目录与仓库配置已保存', 'success');
      onClose();
      await onSaved(updated);
    } catch (err) {
      setError(errorMessage(err, '保存主目录配置失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto p-5">
      <div className="space-y-4">
        <DialogTitle className="not-sr-only flex items-center gap-2 text-base font-semibold text-foreground">
          <FolderGit2 className="size-4 text-primary" />
          主目录和仓库
        </DialogTitle>

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground" htmlFor="project-home-input">
              主目录（在每台机器的 ~ 下）
            </label>
            <div className="flex items-center gap-1.5">
              <span className="rounded-md border border-border bg-muted px-2.5 py-2 font-mono text-xs text-muted-foreground">
                ~/
              </span>
              <Input
                id="project-home-input"
                value={homeValue}
                maxLength={200}
                spellCheck={false}
                placeholder="voice-agent"
                onChange={(event) => setHomeValue(event.target.value)}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground" htmlFor="project-home-repos">
              仓库（每行一个 clone 地址，后面可加目录名，默认用仓库名）
            </label>
            <textarea
              id="project-home-repos"
              rows={6}
              spellCheck={false}
              value={reposText}
              onChange={(event) => setReposText(event.target.value)}
              placeholder={
                'https://dev.azure.com/<组织>/<项目>/_git/<仓库>\ngit@github.com:<owner>/<repo>.git  <目录名>'
              }
              className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground" htmlFor="project-branch-prefix">
              任务分支前缀（留空使用 codey/；例如 zhn/ 时分支为 zhn/task-0042、zhn/wi-42013）
            </label>
            <Input
              id="project-branch-prefix"
              value={prefixValue}
              maxLength={61}
              spellCheck={false}
              placeholder="codey/"
              onChange={(event) => setPrefixValue(event.target.value)}
              className="font-mono text-xs"
            />
          </div>

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            只保存设置，不会移动、clone 或删除任何目录；保存后在下方机器列表里点击「准备」。清空主目录即回到按目录工作。
          </p>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
              保存
            </Button>
          </div>
        </form>
      </div>
    </DialogContent>
  );
}

type AddMachinesFormProps = {
  project: WorkbenchProject;
  candidates: readonly WorkbenchMachineSummary[];
  onClose: () => void;
  onPrepare: (nodeIds: string[]) => void;
};

function AddMachinesForm({ project, candidates, onClose, onPrepare }: AddMachinesFormProps) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState('');

  const toggle = (nodeId: string) => {
    setError('');
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (picked.size === 0) {
      setError('请选择至少一台机器');
      return;
    }
    onClose();
    onPrepare([...picked]);
  };

  return (
    <DialogContent className="max-w-md p-5">
      <div className="space-y-4">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
          添加机器
        </DialogTitle>
        <p className="text-xs text-muted-foreground">
          在选中的机器上准备主目录 <code className="font-mono">~/{project.home}</code>
          ：创建目录、在后台 clone 仓库，并把它加入项目的目录。
        </p>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="max-h-60 space-y-1.5 overflow-y-auto">
            {candidates.map((machine) => {
              const online = machineOnlineOf(machine);
              return (
                <label
                  key={machine.id}
                  className={cn(
                    'flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs',
                    online ? 'cursor-pointer hover:bg-muted/40' : 'opacity-60',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={picked.has(machine.id)}
                    disabled={!online}
                    onChange={() => toggle(machine.id)}
                  />
                  <span className="font-medium text-foreground">{machine.name || machine.id}</span>
                  {!online && <span className="ml-auto text-muted-foreground">离线</span>}
                </label>
              );
            })}
          </div>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm">
              准备
            </Button>
          </div>
        </form>
      </div>
    </DialogContent>
  );
}

export function ProjectHomeSettings({
  project,
  machines,
  portalApi,
  transportRegistry,
  onProjectUpdated,
  onNotify,
}: ProjectHomeSettingsProps) {
  const contextRegistry = useNodeTransportRegistry();
  const registry = transportRegistry ?? contextRegistry;

  const [editorOpen, setEditorOpen] = useState(false);
  const [addMachinesOpen, setAddMachinesOpen] = useState(false);
  const [probeNonce, setProbeNonce] = useState(0);
  const [probeState, setProbeState] = useState<{
    loadedKey: string;
    byNode: Record<string, NodeHomeProbeEntry>;
  }>({
    loadedKey: '',
    byNode: {},
  });
  const versionRef = useRef(0);

  const machinesById = useMemo(() => {
    const map = new Map<string, WorkbenchMachineSummary>();
    for (const machine of machines) map.set(machine.id, machine);
    return map;
  }, [machines]);

  const registeredHomes = useMemo(() => homeDirectories(project), [project]);

  const addingIds = useMemo(
    () =>
      Object.entries(probeState.byNode)
        .filter(([, entry]) => entry.adding)
        .map(([nodeId]) => nodeId),
    [probeState.byNode],
  );

  const trackedMachineIds = useMemo(
    () => projectMachineIds(project, addingIds),
    [addingIds, project],
  );

  const otherMachines = useMemo(
    () => machines.filter((machine) => !trackedMachineIds.includes(machine.id)),
    [machines, trackedMachineIds],
  );

  const requestNodeHome = useCallback(
    async (
      nodeId: string,
      route: 'status' | 'prepare',
      signal?: AbortSignal,
    ): Promise<ProbeResponse> => {
      const machine = machinesById.get(nodeId);
      if (!machine) return { error: '这台机器已不在账号里' };
      const bodyPayload = {
        home: project.home,
        repos: project.repos ?? [],
      };
      try {
        let response: Response;
        if (registry) {
          const transport = registry.getTransport(nodeId);
          response = await transport.fetch(`/api/project-home/${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyPayload),
            signal,
          });
        } else {
          const base = (machine.basePath || `/cloudcli/${encodeURIComponent(nodeId)}/`).replace(
            /\/?$/,
            '/',
          );
          response = await fetch(`${base}api/project-home/${route}`, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(bodyPayload),
            signal,
          });
        }

        if (response.status === 404 || response.status === 405) {
          return { unsupported: true };
        }
        const parsed = (await response.json().catch(() => null)) as {
          data?: HomeMachineStatus;
          error?: string;
          message?: string;
        } | null;
        if (!response.ok) {
          return {
            error: parsed?.error || parsed?.message || `HTTP ${response.status}`,
          };
        }
        const status = parsed?.data;
        if (!status || typeof status.path !== 'string' || !Array.isArray(status.repos)) {
          return { unsupported: true };
        }
        return { status };
      } catch (err) {
        if (err instanceof SyntaxError) return { unsupported: true };
        if (signal?.aborted) return {};
        return { error: errorMessage(err, '无法读取主目录状态') };
      }
    },
    [machinesById, project.home, project.repos, registry],
  );

  const probeKey = useMemo(() => {
    if (!project.home) return '';
    const repoSig = (project.repos ?? []).map((repo) => `${repo.name}:${repo.url}`).join('|');
    const machineSig = projectMachineIds(project).join(',');
    return `${project.id}|${project.home}|${repoSig}|${machineSig}|${probeNonce}`;
  }, [probeNonce, project]);

  const isProbing = Boolean(probeKey && probeState.loadedKey !== probeKey);

  // Probe home status across project machines
  useEffect(() => {
    if (!project.home || !probeKey) return;
    const controller = new AbortController();
    let cancelled = false;
    const token = ++versionRef.current;
    const targetIds = projectMachineIds(project);

    async function probeAll() {
      const updates: Record<string, NodeHomeProbeEntry> = {};
      await Promise.all(
        targetIds.map(async (nodeId) => {
          const machine = machinesById.get(nodeId);
          if (!machine || !machineOnlineOf(machine)) {
            updates[nodeId] = { error: machine ? '离线' : '已不在你的机器里' };
            return;
          }
          const result = await requestNodeHome(nodeId, 'status', controller.signal);
          if (cancelled || versionRef.current !== token) return;
          updates[nodeId] = {
            status: result.status ?? null,
            unsupported: result.unsupported,
            error: result.error,
          };
        }),
      );
      if (cancelled || versionRef.current !== token) return;
      setProbeState((prev) => ({
        loadedKey: probeKey,
        byNode: { ...prev.byNode, ...updates },
      }));
    }

    void probeAll();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [machinesById, probeKey, project, requestNodeHome]);

  // Poll every 3 seconds while any repository is actively cloning
  const hasCloning = useMemo(
    () => Object.values(probeState.byNode).some(isNodeCloning),
    [probeState.byNode],
  );

  useEffect(() => {
    if (!project.home || !hasCloning) return;
    const timer = window.setTimeout(() => {
      setProbeNonce((prev) => prev + 1);
    }, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [hasCloning, project.home]);

  const handlePrepareMachines = useCallback(
    async (nodeIds: string[]) => {
      if (!project.home || nodeIds.length === 0) return;
      versionRef.current += 1;
      const known = projectMachineIds(project);
      setProbeState((prev) => {
        const nextByNode = { ...prev.byNode };
        for (const nodeId of nodeIds) {
          nextByNode[nodeId] = {
            ...nextByNode[nodeId],
            preparing: true,
            ...(known.includes(nodeId) ? {} : { adding: true }),
          };
        }
        return { ...prev, byNode: nextByNode };
      });

      const results = await Promise.all(
        nodeIds.map(async (nodeId) => [nodeId, await requestNodeHome(nodeId, 'prepare')] as const),
      );

      setProbeState((prev) => {
        const nextByNode = { ...prev.byNode };
        for (const [nodeId, result] of results) {
          nextByNode[nodeId] = {
            status: result.status ?? null,
            unsupported: result.unsupported,
            error: result.error,
            preparing: false,
            ...(result.status && !known.includes(nodeId) ? { adding: true } : {}),
          };
        }
        return { ...prev, byNode: nextByNode };
      });

      const failed = results.filter(([, result]) => !result.status);
      if (failed.length > 0) {
        const detail = failed
          .map(
            ([nodeId, result]) =>
              `${machinesById.get(nodeId)?.name ?? nodeId}：${result.unsupported ? 'Workspace 版本太旧' : result.error || '准备失败'}`,
          )
          .join('；');
        onNotify?.(detail, 'error');
      }

      const additions = results
        .filter(
          ([nodeId, result]) =>
            Boolean(result.status?.path)
            && !registeredHomes.has(nodeId)
            && !project.directories.some(
              (dir) =>
                dir.nodeId === nodeId && pathKey(dir.path) === pathKey(result.status!.path!),
            ),
        )
        .map(([nodeId, result]) => ({ nodeId, path: result.status!.path! }));

      if (additions.length > 0) {
        try {
          const merged = projectDirectoryBody(
            mergeProjectDirectories(project.directories, additions),
          );
          const res = await portalApi.projects.update(project.id, { directories: merged });
          const updated =
            res && typeof res === 'object' && res.project && typeof res.project === 'object'
              ? (res.project as WorkbenchProject)
              : undefined;
          onNotify?.('已准备主目录并加入项目目录', 'success');
          await onProjectUpdated?.(updated);
        } catch (err) {
          onNotify?.(`主目录未加入项目目录：${errorMessage(err)}`, 'error');
        }
      } else if (failed.length === 0) {
        onNotify?.('已开始在选定机器上准备主目录', 'success');
      }

      // Clear temporary adding markers
      setProbeState((prev) => {
        const nextByNode: Record<string, NodeHomeProbeEntry> = {};
        for (const [id, entry] of Object.entries(prev.byNode)) {
          nextByNode[id] = { ...entry, adding: false };
        }
        return { ...prev, byNode: nextByNode };
      });
    },
    [machinesById, onNotify, onProjectUpdated, portalApi.projects, project, registeredHomes, requestNodeHome],
  );

  const handlePrepareAll = useCallback(() => {
    const due = trackedMachineIds.filter((nodeId) => {
      const machine = machinesById.get(nodeId);
      const entry = probeState.byNode[nodeId];
      if (!machine || !machineOnlineOf(machine) || entry?.unsupported || entry?.preparing) {
        return false;
      }
      if (!entry?.status) return true;
      return (
        homeMachineSummary({
          repos: project.repos ?? [],
          status: entry.status,
          registered: registeredHomes.has(nodeId),
        }).action !== null
      );
    });
    if (due.length === 0) {
      onNotify?.('项目的机器都已准备好', 'info');
      return;
    }
    void handlePrepareMachines(due);
  }, [
    handlePrepareMachines,
    machinesById,
    onNotify,
    probeState.byNode,
    project.repos,
    registeredHomes,
    trackedMachineIds,
  ]);

  const repos = project.repos ?? [];

  return (
    <section
      className="space-y-4 rounded-lg border border-border bg-card p-4"
      data-testid="project-home-settings"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FolderGit2 className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground">主目录与仓库（0.4.27 Project Home）</h3>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5 text-xs"
          data-testid="project-home-edit-btn"
          onClick={() => setEditorOpen(true)}
        >
          <Settings2 className="size-3.5" />
          {project.home ? '修改…' : '设置…'}
        </Button>
      </div>

      {!project.home ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          项目横跨多个仓库时，可以给它一个主目录（例如 <code className="font-mono">~/voice-agent</code>
          ）并列出仓库（GitHub 或 Azure DevOps）。每台机器使用相同结构，一键就能在新机器上准备好全部仓库与任务目录（
          <code className="font-mono">tasks/codey-task-0001</code>）。没有主目录的项目照旧按目录工作。
        </p>
      ) : (
        <div className="space-y-4">
          <dl className="grid gap-3 text-xs sm:grid-cols-[96px_1fr]">
            <dt className="font-medium text-muted-foreground">主目录</dt>
            <dd>
              <code className="rounded bg-muted px-2 py-0.5 font-mono text-foreground">
                ~/{project.home}
              </code>
            </dd>

            <dt className="font-medium text-muted-foreground">仓库</dt>
            <dd className="space-y-1.5">
              {repos.length > 0 ? (
                <ul className="space-y-1.5">
                  {repos.map((repo) => (
                    <li
                      key={repo.name}
                      className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5"
                    >
                      <span className="font-mono font-medium text-foreground">{repo.name}</span>
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                        {repoProviderLabel(repo.url)}
                      </Badge>
                      <span className="truncate font-mono text-[11px] text-muted-foreground" title={repo.url}>
                        {repo.url}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">还没有仓库；主目录本身也可以作为工作目录使用</span>
              )}
            </dd>

            <dt className="font-medium text-muted-foreground">任务目录</dt>
            <dd className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <GitBranch className="size-3.5 shrink-0" />
              <span>
                新会话默认开在 <code className="font-mono text-foreground">~/{project.home}/tasks/codey-task-&lt;编号&gt;</code>，
                分支 <code className="font-mono text-foreground">{branchPrefix(project)}task-&lt;编号&gt;</code>；
                工单在 <code className="font-mono text-foreground">codey-ado-&lt;编号&gt;</code>，
                分支 <code className="font-mono text-foreground">{branchPrefix(project)}wi-&lt;编号&gt;</code>
              </span>
            </dd>
          </dl>

          {/* Project machines home status */}
          <div className="space-y-2.5 border-t border-border/70 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Server className="size-3.5 text-muted-foreground" />
                项目的机器（{trackedMachineIds.length}）
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {trackedMachineIds.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    disabled={isProbing}
                    onClick={() => setProbeNonce((prev) => prev + 1)}
                  >
                    <RefreshCw className={cn('size-3', isProbing && 'animate-spin')} />
                    {isProbing ? '读取中…' : '刷新'}
                  </Button>
                )}
                {otherMachines.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => setAddMachinesOpen(true)}
                  >
                    <Plus className="size-3" />
                    添加机器…
                  </Button>
                )}
                {trackedMachineIds.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={handlePrepareAll}
                  >
                    <Wrench className="size-3" />
                    在项目的机器上准备
                  </Button>
                )}
              </div>
            </div>

            {trackedMachineIds.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {otherMachines.length > 0
                  ? '项目还没有机器：点「添加机器…」，选要在哪几台机器上准备主目录。'
                  : '账号里还没有可用机器。'}
              </p>
            ) : (
              <ul className="space-y-2">
                {trackedMachineIds.map((nodeId) => {
                  const machine = machinesById.get(nodeId);
                  const entry = probeState.byNode[nodeId];
                  const directory = registeredHomes.get(nodeId);
                  let statusText = '';
                  let tone: 'error' | 'busy' | 'pending' | 'ready' | '' = '';
                  let actionLabel: string | null = null;

                  if (!machine) {
                    statusText = '已不在你的机器里';
                    tone = 'error';
                  } else if (!machineOnlineOf(machine)) {
                    statusText = '离线';
                    tone = 'error';
                  } else if (entry?.preparing) {
                    statusText = '正在准备…';
                    tone = 'busy';
                  } else if (entry?.unsupported) {
                    statusText = '这台机器的 Workspace 版本太旧，更新后才能准备主目录';
                    tone = 'error';
                  } else if (entry?.status) {
                    const summary = homeMachineSummary({
                      repos,
                      status: entry.status,
                      registered: Boolean(directory),
                    });
                    statusText = summary.text;
                    tone = summary.tone;
                    actionLabel = summary.action;
                  } else if (entry?.error) {
                    statusText = `读取失败：${entry.error}`;
                    tone = 'error';
                  } else if (isProbing || entry?.loading) {
                    statusText = '正在读取…';
                  }

                  const resolvedPath = entry?.status?.path ?? directory?.path ?? '';

                  return (
                    <li
                      key={nodeId}
                      className="space-y-1 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn('size-2 shrink-0 rounded-full', toneDotClass(tone))}
                            aria-hidden="true"
                          />
                          <span className="font-medium text-foreground">
                            {machine?.name ?? nodeId}
                          </span>
                          {resolvedPath && (
                            <span
                              className="truncate font-mono text-[11px] text-muted-foreground"
                              title={resolvedPath}
                            >
                              {resolvedPath}
                            </span>
                          )}
                        </div>
                        {actionLabel && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => void handlePrepareMachines([nodeId])}
                          >
                            {actionLabel}
                          </Button>
                        )}
                      </div>
                      {statusText && (
                        <p
                          className={cn(
                            'pl-4 text-[11px]',
                            tone === 'error' ? 'text-destructive' : 'text-muted-foreground',
                          )}
                        >
                          {statusText}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <p className="text-[11px] leading-relaxed text-muted-foreground">{HOME_HINT}</p>
          </div>
        </div>
      )}

      {/* Home & Repos Editor Dialog */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        {editorOpen ? (
          <HomeEditorForm
            key={`${project.id}:${project.home ?? ''}:${project.branchPrefix ?? ''}:${repos.length}`}
            project={project}
            portalApi={portalApi}
            onClose={() => setEditorOpen(false)}
            onSaved={async (updated) => {
              await onProjectUpdated?.(updated);
              setProbeNonce((prev) => prev + 1);
            }}
            onNotify={onNotify}
          />
        ) : null}
      </Dialog>

      {/* Add Machines Dialog */}
      <Dialog open={addMachinesOpen} onOpenChange={setAddMachinesOpen}>
        {addMachinesOpen ? (
          <AddMachinesForm
            key={`${project.id}:add:${otherMachines.length}`}
            project={project}
            candidates={otherMachines}
            onClose={() => setAddMachinesOpen(false)}
            onPrepare={(pickedIds) => void handlePrepareMachines(pickedIds)}
          />
        ) : null}
      </Dialog>
    </section>
  );
}
