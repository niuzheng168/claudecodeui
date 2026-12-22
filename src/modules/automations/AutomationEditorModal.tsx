import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Loader2, Play, RefreshCw, ShieldAlert } from 'lucide-react';

import {
  DAY_OF_WEEK_LABELS,
  EXECUTION_MODES,
  EXECUTION_MODE_LABELS,
  INTERVAL_PRESETS,
  INTERVAL_PRESET_LABELS,
  PERMISSION_MODE_LABELS,
  PROMPT_TEMPLATE_VARIABLES,
  PROVIDER_LABELS,
  TRIGGER_TYPES,
  TRIGGER_TYPE_LABELS,
  buildWebhookCurlExample,
  defaultTimeZone,
  extractStartAgents,
  formatDateTime,
  formatRunDuration,
  machineIdOf,
  machineOnlineOf,
  previewNextRuns,
  providerLabel,
  timeZoneChoices,
  toDateTimeLocalValue,
  validateAutomationDraft,
} from '@/modules/automations/cronPresets';
import type {
  AutomationCreateInput,
  AutomationExecutionMode,
  AutomationMachineSummary,
  AutomationProjectSummary,
  AutomationRecord,
  AutomationTriggerConfig,
  AutomationTriggerType,
  IntervalPreset,
  PortalAutomationsApi,
  PrecheckTestResult,
  StartAgentOptions,
  StartOptions,
} from '@/modules/automations/types';
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AutomationEditorModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: AutomationProjectSummary;
  machines: readonly AutomationMachineSummary[];
  existing: AutomationRecord | null;
  api: PortalAutomationsApi;
  fetchStartOptions?: (nodeId: string) => Promise<StartOptions | null>;
  onSaved: (record: AutomationRecord, oneTimeWebhookSecret?: string | null) => void;
  onRequestRotateSecret?: (record: AutomationRecord) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
};

type WebhookSecretRevealModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  automation: AutomationRecord | null;
  secret: string;
  previousExpiresAt?: string | null;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
};

type RotateSecretModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  automation: AutomationRecord | null;
  api: PortalAutomationsApi;
  onRotated: (
    automation: AutomationRecord,
    secret: string,
    prefix: string | null,
    previousExpiresAt: string | null,
  ) => void;
};

function preferredEffort(efforts?: readonly string[]): string {
  if (!efforts?.length) return '';
  if (efforts.includes('xhigh')) return 'xhigh';
  if (efforts.includes('extra_high')) return 'extra_high';
  return '';
}

/** A click beside a dialog must not throw away what was typed, or a secret shown once; Esc and the buttons close it. */
function useStaysOpenBeside(onOpenChange: (open: boolean) => void) {
  const besideRef = useRef(false);
  return {
    onPointerDownOutside: () => {
      besideRef.current = true;
    },
    onOpenChange: (open: boolean) => {
      if (open || !besideRef.current) onOpenChange(open);
      besideRef.current = false;
    },
  };
}

const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

const textareaClass =
  'w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

function AutomationEditorForm({
  project,
  machines,
  existing,
  api,
  fetchStartOptions,
  onSaved,
  onRequestRotateSecret,
  onClose,
  onNotify,
}: Omit<AutomationEditorModalProps, 'open' | 'onOpenChange'> & { onClose: () => void }) {
  const initialNodeId = useMemo(() => {
    if (existing?.targetNodeId) return existing.targetNodeId;
    if (project.homeNodeId) return project.homeNodeId;
    if (project.directories.length > 0) return project.directories[0].nodeId;
    return machines.length > 0 ? machineIdOf(machines[0]) : '';
  }, [existing, machines, project.directories, project.homeNodeId]);

  const initialMode: AutomationExecutionMode =
    existing?.executionMode ?? (project.home ? 'new_task_folder' : 'new_worktree');

  const initialPath = useMemo(() => {
    if (existing?.targetPath) return existing.targetPath;
    const match = project.directories.find((d) => d.nodeId === initialNodeId);
    return match?.path ?? '';
  }, [existing, initialNodeId, project.directories]);

  const cfg = existing?.triggerConfig ?? {};
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [enabled, setEnabled] = useState(existing ? existing.enabled : true);

  const [triggerType, setTriggerType] = useState<AutomationTriggerType>(existing?.triggerType ?? 'interval');
  const [preset, setPreset] = useState<IntervalPreset>(cfg.preset ?? 'daily');
  const [timezone, setTimezone] = useState(cfg.timezone || defaultTimeZone());
  const [hour, setHour] = useState(String(cfg.hour ?? 9));
  const [minute, setMinute] = useState(String(cfg.minute ?? 0));
  const [dayOfWeek, setDayOfWeek] = useState(String(cfg.dayOfWeek ?? 1));
  const [intervalMinutes, setIntervalMinutes] = useState(String(cfg.intervalMinutes ?? 30));
  const [cronExpr, setCronExpr] = useState(cfg.cronExpr ?? '0 9 * * 1-5');
  const [onceLocal, setOnceLocal] = useState(() =>
    cfg.runAt ? toDateTimeLocalValue(cfg.runAt) : toDateTimeLocalValue(Date.now() + 3_600_000),
  );

  const [targetNodeId, setTargetNodeId] = useState(initialNodeId);
  const [executionMode, setExecutionMode] = useState<AutomationExecutionMode>(initialMode);
  const [targetPath, setTargetPath] = useState(initialPath);
  const [customPath, setCustomPath] = useState(false);
  const [branchPrefix, setBranchPrefix] = useState(existing?.branchPrefix ?? project.branchPrefix ?? '');
  const [reuseSessionId, setReuseSessionId] = useState(existing?.reuseSessionId ?? '');

  const [provider, setProvider] = useState(existing?.provider ?? 'claude');
  const [model, setModel] = useState(existing?.model ?? '');
  // Null follows what the chosen model prefers.
  const [chosenEffort, setChosenEffort] = useState<string | null>(existing ? (existing.effort ?? '') : null);
  const [permissionMode, setPermissionMode] = useState(existing?.permissionMode ?? '');
  const [agentsState, setAgentsState] = useState<{
    nodeId: string;
    agents: Record<string, StartAgentOptions> | null;
    note: string;
  }>({ nodeId: '', agents: null, note: '' });

  const [precheckOpen, setPrecheckOpen] = useState(Boolean(existing?.precheckCommand));
  const [precheckCommand, setPrecheckCommand] = useState(existing?.precheckCommand ?? '');
  const [precheckTimeout, setPrecheckTimeout] = useState(String(existing?.precheckTimeoutSeconds ?? 60));
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<PrecheckTestResult | null>(null);
  const [dryRunError, setDryRunError] = useState('');

  const [promptTemplate, setPromptTemplate] = useState(existing?.promptTemplate ?? '');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [graceMinutes, setGraceMinutes] = useState(String(existing?.missedRunGraceMinutes ?? 15));

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const promptRef = useRef<HTMLTextAreaElement | null>(null);

  const candidateNodes = useMemo(() => {
    const byId = new Map<string, { id: string; label: string; online: boolean | null }>();
    for (const m of machines) {
      const id = machineIdOf(m);
      if (!id) continue;
      const online = machineOnlineOf(m);
      byId.set(id, { id, label: m.name || id, online });
    }
    for (const d of project.directories) {
      if (!byId.has(d.nodeId)) byId.set(d.nodeId, { id: d.nodeId, label: d.nodeId, online: null });
    }
    if (existing?.targetNodeId && !byId.has(existing.targetNodeId)) {
      byId.set(existing.targetNodeId, { id: existing.targetNodeId, label: existing.targetNodeId, online: null });
    }
    const projectNodeSet = new Set(project.directories.map((d) => d.nodeId));
    return [...byId.values()].sort((a, b) => Number(projectNodeSet.has(b.id)) - Number(projectNodeSet.has(a.id)));
  }, [existing, machines, project.directories]);

  const dirsForNode = useMemo(
    () => project.directories.filter((d) => d.nodeId === targetNodeId),
    [project.directories, targetNodeId],
  );

  const typesPath = customPath || !dirsForNode.some((d) => d.path === targetPath);

  const tzOptions = useMemo(() => timeZoneChoices(timezone), [timezone]);

  useEffect(() => {
    if (!fetchStartOptions || !targetNodeId) return;
    let active = true;
    void fetchStartOptions(targetNodeId)
      .then((res) => {
        if (!active) return;
        const parsed = extractStartAgents(res);
        setAgentsState({
          nodeId: targetNodeId,
          agents: parsed,
          note: parsed ? '' : '机器未返回模型列表，将保留已保存值或机器默认。',
        });
      })
      .catch(() => {
        if (!active) return;
        setAgentsState({
          nodeId: targetNodeId,
          agents: null,
          note: '读不到目标机器的模型选项（离线或旧版本），可先保存并使用机器默认。',
        });
      });
    return () => {
      active = false;
    };
  }, [fetchStartOptions, targetNodeId]);

  const agents = agentsState.nodeId === targetNodeId ? agentsState.agents : null;
  const agentsNote = !fetchStartOptions || !targetNodeId
    ? ''
    : agentsState.nodeId === targetNodeId
      ? agentsState.note
      : '正在读取目标机器的 Agent 选项…';

  const providerOptions = useMemo(() => {
    const keys = new Set<string>([
      ...(agents ? Object.keys(agents) : []),
      ...Object.keys(PROVIDER_LABELS),
      provider,
    ]);
    return [...keys].filter(Boolean).map((id) => ({ value: id, label: providerLabel(id) }));
  }, [agents, provider]);

  const activeAgent = agents?.[provider] ?? null;

  const modelOptions = useMemo(() => {
    const list = activeAgent?.models ?? [];
    if (model && !list.some((m) => m.value === model)) {
      return [...list, { value: model, label: model }];
    }
    return list;
  }, [activeAgent, model]);

  const activeModelOption = useMemo(() => {
    const selected = model || activeAgent?.defaultModel || '';
    return activeAgent?.models.find((m) => m.value === selected) ?? null;
  }, [activeAgent, model]);

  const effort = chosenEffort ?? preferredEffort(activeModelOption?.efforts);

  const effortOptions = useMemo(() => {
    const list = [...(activeModelOption?.efforts ?? [])];
    if (effort && !list.includes(effort)) list.push(effort);
    return list;
  }, [activeModelOption, effort]);

  const permissionOptions = useMemo(() => {
    const base = activeAgent?.permissionModes?.length
      ? [...activeAgent.permissionModes]
      : Object.keys(PERMISSION_MODE_LABELS);
    if (permissionMode && !base.includes(permissionMode)) base.push(permissionMode);
    return base;
  }, [activeAgent, permissionMode]);

  const buildTriggerConfig = (): AutomationTriggerConfig => {
    if (triggerType === 'webhook') return {};
    if (triggerType === 'once') {
      const parsed = new Date(onceLocal);
      return { runAt: Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString() };
    }
    if (triggerType === 'cron') {
      return { cronExpr: cronExpr.trim(), timezone };
    }
    if (preset === 'every_n_minutes') {
      return { preset, timezone, intervalMinutes: Number(intervalMinutes) };
    }
    return {
      preset,
      timezone,
      minute: Number(minute),
      ...(preset !== 'hourly' ? { hour: Number(hour) } : {}),
      ...(preset === 'weekly' ? { dayOfWeek: Number(dayOfWeek) } : {}),
    };
  };

  const triggerPreview = useMemo(() => {
    if (triggerType === 'webhook') return { valid: true, runs: [] };
    if (triggerType === 'once') {
      const parsed = new Date(onceLocal);
      return previewNextRuns('once', { runAt: Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString() }, 1);
    }
    if (triggerType === 'cron') {
      return previewNextRuns('cron', { cronExpr: cronExpr.trim(), timezone }, 3);
    }
    if (preset === 'every_n_minutes') {
      return previewNextRuns('interval', { preset, timezone, intervalMinutes: Number(intervalMinutes) }, 3);
    }
    return previewNextRuns(
      'interval',
      {
        preset,
        timezone,
        minute: Number(minute),
        hour: Number(hour),
        dayOfWeek: Number(dayOfWeek),
      },
      3,
    );
  }, [cronExpr, dayOfWeek, hour, intervalMinutes, minute, onceLocal, preset, timezone, triggerType]);

  const handleInsertVariable = (token: string) => {
    const el = promptRef.current;
    if (!el) {
      setPromptTemplate((prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? promptTemplate.length;
    const end = el.selectionEnd ?? start;
    const next = promptTemplate.slice(0, start) + token + promptTemplate.slice(end);
    setPromptTemplate(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleDryRunPrecheck = async () => {
    const testFn = api.precheckTest ?? api.testPrecheck;
    if (!testFn) {
      setDryRunError('当前客户端未接入预检试跑接口');
      return;
    }
    const cmd = precheckCommand.trim();
    if (!cmd) {
      setDryRunError('请先输入 Shell 预检命令');
      return;
    }
    setDryRunBusy(true);
    setDryRunError('');
    setDryRunResult(null);
    try {
      const raw = await testFn(project.id, existing?.id ?? '_draft', {
        command: cmd,
        timeoutSeconds: Number(precheckTimeout) || 60,
        targetNodeId,
        targetPath: executionMode === 'new_task_folder' ? null : (targetPath.trim() || null),
        executionMode,
      });
      const result = 'result' in raw ? raw.result : raw;
      setDryRunResult(result);
    } catch (err) {
      setDryRunError(err instanceof Error ? err.message : '试跑预检失败');
    } finally {
      setDryRunBusy(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setFormError('');

    const payload: AutomationCreateInput = {
      name: name.trim(),
      description: description.trim(),
      enabled,
      triggerType,
      triggerConfig: buildTriggerConfig(),
      missedRunGraceMinutes: Number(graceMinutes),
      precheckCommand: precheckCommand.trim() || null,
      precheckTimeoutSeconds: Number(precheckTimeout) || 60,
      executionMode,
      targetNodeId,
      targetPath: executionMode === 'new_task_folder' ? null : (targetPath.trim() || null),
      branchPrefix: executionMode === 'new_worktree' ? (branchPrefix.trim() || null) : null,
      reuseSessionId: executionMode === 'reuse_session' ? (reuseSessionId.trim() || null) : null,
      provider,
      model: model || null,
      effort: effort || null,
      permissionMode: permissionMode || null,
      promptTemplate: promptTemplate.trim(),
    };

    const validationError = validateAutomationDraft(payload, project);
    if (validationError) {
      setFormError(validationError);
      return;
    }

    setSaving(true);
    try {
      if (existing) {
        const res = await api.update(project.id, existing.id, payload);
        // An automation that becomes a webhook gets its secret now, shown once.
        onSaved(res.automation, res.webhookSecret ?? null);
      } else {
        const res = await api.create(project.id, payload);
        onSaved(res.automation, res.webhookSecret ?? null);
      }
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const webhookUrl =
    existing?.webhookUrl ||
    (existing && typeof window !== 'undefined'
      ? `${window.location.origin}/api/v1/automations/${existing.id}/webhook`
      : '');

  return (
    <form className="flex max-h-[82vh] flex-col gap-4 overflow-y-auto pr-1" onSubmit={handleSubmit}>
      <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
        {existing ? `编辑自动化：${existing.name}` : '新建项目自动化'}
      </DialogTitle>

      {/* Section 1: Basic Info */}
      <section className="space-y-3 rounded-lg border border-border/60 bg-muted/15 p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">1. 基本信息</h3>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="size-3.5 rounded border-input accent-primary"
            />
            <span>启用此自动化</span>
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">名称</span>
            <Input
              value={name}
              maxLength={80}
              required
              placeholder="例如：每日构建健康巡检"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">说明（可选）</span>
            <Input
              value={description}
              maxLength={240}
              placeholder="简短说明此自动化的目的"
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        </div>
      </section>

      {/* Section 2: Trigger */}
      <section className="space-y-3 rounded-lg border border-border/60 bg-muted/15 p-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">2. 触发方式</h3>
        <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="触发方式">
          {TRIGGER_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              role="radio"
              aria-checked={triggerType === type}
              onClick={() => setTriggerType(type)}
              className={cn(
                'rounded-md border px-2 py-1.5 text-xs font-medium transition-colors',
                triggerType === type
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {TRIGGER_TYPE_LABELS[type]}
            </button>
          ))}
        </div>

        {triggerType === 'interval' && (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs sm:col-span-2">
              <span className="font-medium text-foreground">预设周期</span>
              <select
                aria-label="预设周期"
                value={preset}
                onChange={(e) => setPreset(e.target.value as IntervalPreset)}
                className={selectClass}
              >
                {INTERVAL_PRESETS.map((p) => (
                  <option key={p} value={p}>
                    {INTERVAL_PRESET_LABELS[p]}
                  </option>
                ))}
              </select>
            </label>
            {preset === 'every_n_minutes' ? (
              <label className="space-y-1 text-xs">
                <span className="font-medium text-foreground">间隔分钟 (5–43200)</span>
                <Input
                  type="number"
                  min={5}
                  max={43200}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(e.target.value)}
                />
              </label>
            ) : (
              <>
                {preset === 'weekly' && (
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-foreground">星期</span>
                    <select
                      aria-label="星期"
                      value={dayOfWeek}
                      onChange={(e) => setDayOfWeek(e.target.value)}
                      className={selectClass}
                    >
                      {DAY_OF_WEEK_LABELS.map((label, idx) => (
                        <option key={label} value={String(idx)}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {preset !== 'hourly' && (
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-foreground">小时 (0–23)</span>
                    <Input
                      type="number"
                      min={0}
                      max={23}
                      value={hour}
                      onChange={(e) => setHour(e.target.value)}
                    />
                  </label>
                )}
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-foreground">分钟 (0–59)</span>
                  <Input
                    type="number"
                    min={0}
                    max={59}
                    value={minute}
                    onChange={(e) => setMinute(e.target.value)}
                  />
                </label>
              </>
            )}
          </div>
        )}

        {triggerType === 'cron' && (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">5 字段 Cron 表达式</span>
            <Input
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="0 9 * * 1-5"
              className="font-mono"
            />
            <span className="block text-[11px] text-muted-foreground">
              标准 5 字段（分 时 日 月 周），支持 *, -, /, JAN-DEC, SUN-SAT。
            </span>
          </label>
        )}

        {triggerType === 'once' && (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">触发时间（本地时间）</span>
            <Input
              type="datetime-local"
              value={onceLocal}
              onChange={(e) => setOnceLocal(e.target.value)}
            />
          </label>
        )}

        {triggerType === 'webhook' && (
          <div className="space-y-2 text-xs">
            {existing ? (
              <>
                <div className="flex items-center gap-2">
                  <Input readOnly value={webhookUrl} className="font-mono text-xs" aria-label="Webhook 地址" />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(webhookUrl);
                      onNotify('已复制 Webhook 地址', 'success');
                    }}
                  >
                    <Copy className="size-3.5" />
                    <span>复制</span>
                  </Button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                  <span>
                    当前密钥前缀：<code className="font-mono text-foreground">{existing.webhookSecretPrefix || '—'}</code>
                  </span>
                  {onRequestRotateSecret && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => onRequestRotateSecret(existing)}
                    >
                      <RefreshCw className="size-3" />
                      <span>轮换密钥…</span>
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <p className="text-muted-foreground">
                创建后将自动生成唯一 Webhook 接入地址与 32 字节 HMAC-SHA256 签名密钥（仅展示一次）。
              </p>
            )}
          </div>
        )}

        {(triggerType === 'cron' || (triggerType === 'interval' && preset !== 'every_n_minutes')) && (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">IANA 时区</span>
            <select
              aria-label="IANA 时区"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className={selectClass}
            >
              {tzOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>
        )}

        {triggerType !== 'webhook' && (
          <div
            className={cn(
              'rounded-md border px-2.5 py-1.5 text-xs',
              triggerPreview.valid
                ? 'border-border/60 bg-background text-muted-foreground'
                : 'border-destructive/40 bg-destructive/5 text-destructive',
            )}
            data-testid="trigger-preview"
          >
            {triggerPreview.valid ? (
              <span>
                接下来 {triggerPreview.runs.length} 次触发：
                {triggerPreview.runs
                  .map((ms) => formatDateTime(ms, triggerType === 'once' ? '' : timezone))
                  .join(' / ')}
              </span>
            ) : (
              <span>{triggerPreview.error}</span>
            )}
          </div>
        )}
      </section>

      {/* Section 3: Execution Target & Mode + Agent Config */}
      <section className="space-y-3 rounded-lg border border-border/60 bg-muted/15 p-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">3. 执行目标与 Agent</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">目标机器</span>
            <select
              aria-label="目标机器"
              value={targetNodeId}
              onChange={(e) => {
                const nextNode = e.target.value;
                setTargetNodeId(nextNode);
                setTargetPath(project.directories.find((d) => d.nodeId === nextNode)?.path ?? '');
                setCustomPath(false);
                setModel('');
                setChosenEffort(null);
              }}
              className={selectClass}
            >
              {candidateNodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.label}
                  {node.online === true ? '（在线）' : node.online === false ? '（离线）' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">执行模式</span>
            <select
              aria-label="执行模式"
              value={executionMode}
              onChange={(e) => setExecutionMode(e.target.value as AutomationExecutionMode)}
              className={selectClass}
            >
              {EXECUTION_MODES.map((m) => (
                <option key={m} value={m} disabled={m === 'new_task_folder' && !project.home}>
                  {EXECUTION_MODE_LABELS[m]}
                  {m === 'new_task_folder' && !project.home ? '（需配置主目录）' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>

        {executionMode === 'new_task_folder' ? (
          <p className="text-xs text-muted-foreground">
            将在主目录 <code className="font-mono">~/{project.home}/tasks/codey-auto-&lt;编号&gt;</code> 中自动创建独立任务目录。
          </p>
        ) : (
          <div className="space-y-2">
            {dirsForNode.length > 0 && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">项目目录</span>
                <select
                  aria-label="项目目录"
                  value={typesPath ? '__custom__' : targetPath}
                  onChange={(e) => {
                    setCustomPath(e.target.value === '__custom__');
                    if (e.target.value !== '__custom__') setTargetPath(e.target.value);
                  }}
                  className={selectClass}
                >
                  {dirsForNode.map((d) => (
                    <option key={d.path} value={d.path}>
                      {d.path}
                    </option>
                  ))}
                  <option value="__custom__">自定义路径…</option>
                </select>
              </label>
            )}
            {typesPath && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">目标工作区路径</span>
                <Input
                  value={targetPath}
                  onChange={(e) => setTargetPath(e.target.value)}
                  placeholder="/path/to/repo"
                  className="font-mono text-xs"
                />
              </label>
            )}
            {executionMode === 'new_worktree' && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">分支前缀（可选）</span>
                <Input
                  value={branchPrefix}
                  onChange={(e) => setBranchPrefix(e.target.value)}
                  placeholder="codey/"
                />
              </label>
            )}
            {executionMode === 'reuse_session' && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">复用会话 ID（可选）</span>
                <Input
                  value={reuseSessionId}
                  onChange={(e) => setReuseSessionId(e.target.value)}
                  placeholder="留空则自动维护滚动自动化会话"
                />
              </label>
            )}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">Agent</span>
            <select
              aria-label="Agent"
              value={provider}
              onChange={(e) => {
                const next = e.target.value;
                setProvider(next);
                setModel('');
                setChosenEffort(null);
              }}
              className={selectClass}
            >
              {providerOptions.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">模型</span>
            <select
              aria-label="模型"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setChosenEffort(null);
              }}
              className={selectClass}
            >
              <option value="">
                机器默认{activeAgent?.defaultModel ? `（${activeAgent.defaultModel}）` : ''}
              </option>
              {modelOptions.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label || m.value}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">Effort</span>
            <select
              aria-label="Effort"
              value={effort}
              onChange={(e) => setChosenEffort(e.target.value)}
              className={selectClass}
            >
              <option value="">
                模型默认{activeModelOption?.defaultEffort ? `（${activeModelOption.defaultEffort}）` : ''}
              </option>
              {effortOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium text-foreground">权限模式</span>
            <select
              aria-label="权限模式"
              value={permissionMode}
              onChange={(e) => setPermissionMode(e.target.value)}
              className={selectClass}
            >
              <option value="">
                机器默认
                {activeAgent?.defaultPermissionMode
                  ? `（${PERMISSION_MODE_LABELS[activeAgent.defaultPermissionMode] ?? activeAgent.defaultPermissionMode}）`
                  : ''}
              </option>
              {permissionOptions.map((mode) => (
                <option key={mode} value={mode}>
                  {PERMISSION_MODE_LABELS[mode] ?? mode}
                </option>
              ))}
            </select>
          </label>
        </div>
        {agentsNote && <p className="text-[11px] text-muted-foreground">{agentsNote}</p>}
      </section>

      {/* Section 4: Zero-Token Shell Precheck */}
      <section className="rounded-lg border border-border/60 bg-muted/15 p-3">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground"
          onClick={() => setPrecheckOpen((v) => !v)}
          aria-expanded={precheckOpen}
        >
          {precheckOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span>4. 零 Token Shell 预检（可选）</span>
        </button>

        {precheckOpen && (
          <div className="mt-3 space-y-2.5">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">Shell 命令</span>
              <textarea
                rows={3}
                value={precheckCommand}
                onChange={(e) => setPrecheckCommand(e.target.value)}
                placeholder="git fetch origin && git diff --quiet HEAD origin/main && exit 1 || exit 0"
                className={textareaClass}
              />
              <span className="block text-[11px] text-muted-foreground">
                退出码 0 才启动 Agent；非零退出码记为「预检跳过」（0 Token 消耗）。
              </span>
            </label>
            <div className="flex flex-wrap items-end gap-2">
              <label className="w-40 space-y-1 text-xs">
                <span className="font-medium text-foreground">超时秒数 (5–120)</span>
                <Input
                  type="number"
                  min={5}
                  max={120}
                  value={precheckTimeout}
                  onChange={(e) => setPrecheckTimeout(e.target.value)}
                />
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 gap-1.5 text-xs"
                disabled={dryRunBusy || !precheckCommand.trim()}
                onClick={() => void handleDryRunPrecheck()}
              >
                {dryRunBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                <span>试跑预检</span>
              </Button>
            </div>

            {dryRunError && (
              <p className="text-xs text-destructive" role="alert">
                {dryRunError}
              </p>
            )}

            {dryRunResult && (
              <div className="space-y-1.5 rounded-md border border-border/60 bg-background p-2.5 text-xs">
                <p
                  className={cn(
                    'font-medium',
                    dryRunResult.passed ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive',
                  )}
                >
                  {dryRunResult.passed
                    ? `预检通过（exit=0，耗时 ${formatRunDuration(null, null, dryRunResult.durationMs)}）`
                    : dryRunResult.timedOut
                      ? `预检超时（耗时 ${formatRunDuration(null, null, dryRunResult.durationMs)}）`
                      : `预检未通过（exit=${dryRunResult.exitCode ?? 'null'}，耗时 ${formatRunDuration(null, null, dryRunResult.durationMs)}）→ 正式调度时将跳过`}
                </p>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[11px] text-foreground">
                  {[
                    dryRunResult.resolvedCwd ? `# cwd: ${dryRunResult.resolvedCwd}` : '',
                    dryRunResult.stdout ? `[stdout]\n${dryRunResult.stdout}` : '',
                    dryRunResult.stderr ? `[stderr]\n${dryRunResult.stderr}` : '',
                    dryRunResult.error ? `[error]\n${dryRunResult.error}` : '',
                  ]
                    .filter(Boolean)
                    .join('\n\n') || '（无输出）'}
                </pre>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Section 5: Prompt Template & Advanced */}
      <section className="space-y-2.5 rounded-lg border border-border/60 bg-muted/15 p-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">5. Prompt 模板</h3>
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">指令内容</span>
          <textarea
            ref={promptRef}
            rows={5}
            required
            value={promptTemplate}
            onChange={(e) => setPromptTemplate(e.target.value)}
            placeholder="描述 Agent 每次触发时要执行的任务…"
            className={textareaClass}
          />
        </label>
        <div className="flex flex-wrap gap-1.5">
          {PROMPT_TEMPLATE_VARIABLES.map(({ token, label }) => (
            <button
              key={token}
              type="button"
              onClick={() => handleInsertVariable(token)}
              title={`插入 ${token}`}
              className="rounded-md border border-border/70 bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
            >
              {label} {token}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="flex items-center gap-1 pt-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
        >
          {advancedOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span>高级选项</span>
        </button>

        {advancedOpen && (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">错失补跑宽限分钟数 (0–1440)</span>
            <Input
              type="number"
              min={0}
              max={1440}
              value={graceMinutes}
              onChange={(e) => setGraceMinutes(e.target.value)}
              className="w-40"
            />
            <span className="block text-[11px] text-muted-foreground">
              Portal 维护恢复后，在此窗口内最多补跑最近 1 次；设为 0 则不补跑。
            </span>
          </label>
        )}
      </section>

      {formError && (
        <p className="text-xs text-destructive" role="alert">
          {formError}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-3">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          取消
        </Button>
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? '保存中…' : existing ? '保存修改' : '创建自动化'}
        </Button>
      </div>
    </form>
  );
}

export function AutomationEditorModal(props: AutomationEditorModalProps) {
  const { open, onOpenChange, existing } = props;
  const dialog = useStaysOpenBeside(onOpenChange);
  return (
    <Dialog open={open} onOpenChange={dialog.onOpenChange}>
      <DialogContent className="w-full max-w-2xl p-5" onPointerDownOutside={dialog.onPointerDownOutside}>
        {open && (
          <AutomationEditorForm
            key={existing?.id ?? 'new'}
            project={props.project}
            machines={props.machines}
            existing={existing}
            api={props.api}
            fetchStartOptions={props.fetchStartOptions}
            onSaved={props.onSaved}
            onRequestRotateSecret={props.onRequestRotateSecret}
            onNotify={props.onNotify}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function WebhookSecretRevealModal({
  open,
  onOpenChange,
  automation,
  secret,
  previousExpiresAt,
  onNotify,
}: WebhookSecretRevealModalProps) {
  const dialog = useStaysOpenBeside(onOpenChange);
  const webhookUrl =
    automation?.webhookUrl ||
    (automation && typeof window !== 'undefined'
      ? `${window.location.origin}/api/v1/automations/${automation.id}/webhook`
      : '');
  const curlSnippet = buildWebhookCurlExample(webhookUrl, secret);

  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      onNotify(label, 'success');
    } catch {
      onNotify('复制失败，请手动复制', 'error');
    }
  };

  return (
    <Dialog open={open} onOpenChange={dialog.onOpenChange}>
      <DialogContent className="w-full max-w-xl p-5" onPointerDownOutside={dialog.onPointerDownOutside}>
        <div className="space-y-3">
          <DialogTitle className="not-sr-only flex items-center gap-2 text-base font-semibold text-foreground">
            <ShieldAlert className="size-4 text-amber-500" />
            <span>Webhook 签名密钥（仅展示一次）</span>
          </DialogTitle>
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
            请立即妥善保存下方明文密钥。关闭此窗口后，Portal 不再显示明文，如遗失需重新轮换。
          </p>
          {previousExpiresAt && (
            <p className="text-xs text-muted-foreground">
              旧密钥将在 {formatDateTime(previousExpiresAt)} 失效，宽限期内新旧密钥均可验签。
            </p>
          )}
          <div className="space-y-2 text-xs">
            <label className="block space-y-1">
              <span className="font-medium text-foreground">Webhook 接入地址</span>
              <div className="flex gap-2">
                <Input readOnly value={webhookUrl} className="font-mono text-xs" />
                <Button type="button" variant="outline" size="sm" onClick={() => void copy(webhookUrl, '已复制 Webhook 地址')}>
                  复制地址
                </Button>
              </div>
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-foreground">签名密钥</span>
              <div className="flex gap-2">
                <Input readOnly value={secret} className="font-mono text-xs" data-testid="webhook-secret-value" />
                <Button type="button" size="sm" onClick={() => void copy(secret, '已复制 Webhook 密钥')}>
                  复制密钥
                </Button>
              </div>
            </label>
            <div className="space-y-1 pt-1">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">HMAC-SHA256 curl 示例</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => void copy(curlSnippet, '已复制 curl 示例')}
                >
                  复制示例
                </Button>
              </div>
              <pre className="max-h-40 overflow-auto rounded-md border border-border/60 bg-muted/30 p-2.5 font-mono text-[11px] text-foreground">
                {curlSnippet}
              </pre>
            </div>
          </div>
          <div className="flex justify-end pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              我已保存
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RotateWebhookSecretModal({
  open,
  onOpenChange,
  projectId,
  automation,
  api,
  onRotated,
}: RotateSecretModalProps) {
  const [graceHours, setGraceHours] = useState('24');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!automation || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.rotateWebhookSecret(projectId, automation.id, {
        graceHours: Number(graceHours),
      });
      onOpenChange(false);
      onRotated(
        automation,
        res.webhookSecret,
        res.webhookSecretPrefix ?? null,
        res.previousExpiresAt ?? null,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '轮换密钥失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-full max-w-md p-5">
        <form className="space-y-3" onSubmit={handleConfirm}>
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            轮换 Webhook 密钥{automation ? `：${automation.name}` : ''}
          </DialogTitle>
          <p className="text-xs text-muted-foreground">
            当前密钥前缀：{automation?.webhookSecretPrefix || '—'}。轮换后将生成新的签名密钥，仅展示一次。
          </p>
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">旧密钥宽限期</span>
            <select
              aria-label="旧密钥宽限期"
              value={graceHours}
              onChange={(e) => setGraceHours(e.target.value)}
              className={selectClass}
            >
              <option value="24">24 小时宽限期（推荐）</option>
              <option value="1">1 小时宽限期</option>
              <option value="0">立即作废旧密钥 (0 小时)</option>
            </select>
          </label>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? '生成中…' : '生成新密钥'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
