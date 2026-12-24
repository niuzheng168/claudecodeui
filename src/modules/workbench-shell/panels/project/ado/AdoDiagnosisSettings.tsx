import { useEffect, useState } from 'react';
import { Stethoscope } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  AGENT_LABELS,
  PERMISSION_LABELS,
  agentChoices,
  agentSummary,
  effortOptions,
  modelOptions,
  preferredEffort,
  withSaved,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { AdoIntakeSettings, StartAgent, StartOptions } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { useStartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import type { StartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { Field, FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';

type ExecuteMode = 'off' | 'confident' | 'checked';

type AgentFormChoice = { provider: string; model: string; effort: string };

/** The agent, model and effort of diagnoses, or of their cross-check. A changed agent or model starts from the preferred effort. */
function AgentChoiceFields({
  id,
  labels,
  hint,
  choice,
  agents,
  onChange,
}: {
  id: string;
  labels: readonly [agent: string, model: string, effort: string];
  hint?: string;
  choice: AgentFormChoice;
  agents: Record<string, StartAgent> | null;
  onChange: (choice: AgentFormChoice) => void;
}) {
  const agent = agents?.[choice.provider] ?? null;
  const modelOf = (value: string, from: StartAgent | null) => from?.models.find((entry) => entry.value === (value || from.defaultModel));
  const select = (provider: string, model: string) => {
    const next = agents?.[provider] ?? null;
    onChange({ provider, model, effort: preferredEffort(modelOf(model, next)?.efforts) });
  };
  return (
    <>
      <SelectField
        id={`${id}-provider`}
        label={labels[0]}
        value={choice.provider}
        options={agentChoices(agents, choice.provider)}
        onChange={(provider) => select(provider, '')}
        hint={hint}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          id={`${id}-model`}
          label={labels[1]}
          value={choice.model}
          options={withSaved(modelOptions(agent), choice.model)}
          onChange={(model) => select(choice.provider, model)}
        />
        <SelectField
          id={`${id}-effort`}
          label={labels[2]}
          value={choice.effort}
          options={withSaved(effortOptions(modelOf(choice.model, agent)), choice.effort)}
          onChange={(effort) => onChange({ ...choice, effort })}
        />
      </div>
    </>
  );
}

/** The start choices of the first of the project's machines that answers with its agents. */
function useProjectAgents(project: WorkbenchProject, read: StartOptionsReader) {
  const [state, setState] = useState<{ loaded: boolean; options: StartOptions | null }>({ loaded: false, options: null });
  const nodeIds = [...new Set(project.directories.map((directory) => directory.nodeId))].join('\n');
  useEffect(() => {
    let current = true;
    void (async () => {
      for (const nodeId of nodeIds.split('\n').filter(Boolean)) {
        const options = await read(nodeId).catch(() => null);
        if (!current) return;
        if (options?.agents) {
          setState({ loaded: true, options });
          return;
        }
      }
      setState({ loaded: true, options: null });
    })();
    return () => {
      current = false;
    };
  }, [nodeIds, read]);
  return state;
}

function DiagnosisSettingsDialog({
  project,
  portalApi,
  settings,
  onSaved,
  onClose,
}: {
  project: WorkbenchProject;
  portalApi: PortalApiClient;
  settings: AdoIntakeSettings;
  onSaved: (settings: AdoIntakeSettings) => void;
  onClose: () => void;
}) {
  const readStartOptions = useStartOptionsReader(portalApi, project.id);
  const catalog = useProjectAgents(project, readStartOptions);
  const agents = catalog.options?.agents ?? null;

  const [autoDiagnose, setAutoDiagnose] = useState(settings.autoDiagnose ? 'on' : 'off');
  const [limit, setLimit] = useState(String(settings.maxDiagnoses));
  const [diagnosis, setDiagnosis] = useState<AgentFormChoice>({
    provider: settings.provider,
    model: settings.model,
    effort: settings.effort,
  });
  const [permission, setPermission] = useState(settings.permission);
  const [execute, setExecute] = useState<ExecuteMode>(
    !settings.autoExecute ? 'off' : settings.crossCheck ? 'checked' : 'confident',
  );
  // Another agent than the diagnoses' makes the better cross-check: Codex for Claude, Claude otherwise.
  const checkProvider = settings.provider === 'claude' ? 'codex' : 'claude';
  const checkAgent = agents?.[checkProvider];
  const [chosenCheck, setChosenCheck] = useState<AgentFormChoice | null>(settings.crossCheck);
  const crossCheck = chosenCheck ?? {
    provider: checkProvider,
    model: '',
    effort: preferredEffort(checkAgent?.models.find((entry) => entry.value === checkAgent.defaultModel)?.efforts),
  };

  const submit = async () => {
    const maxDiagnoses = Number(limit);
    if (!Number.isInteger(maxDiagnoses) || maxDiagnoses < 1 || maxDiagnoses > 10) throw new Error('同时诊断上限是 1–10');
    const result = await portalApi.ado.intake(project.id, '/settings', {
      method: 'PUT',
      body: {
        autoDiagnose: autoDiagnose === 'on',
        maxDiagnoses,
        ...diagnosis,
        permission,
        autoExecute: execute !== 'off',
        crossCheck: execute === 'checked' ? crossCheck : null,
      },
    });
    onSaved(result.settings as AdoIntakeSettings);
  };

  return (
    <FormDialog title="诊断设置" submitLabel="保存" onSubmit={submit} onClose={onClose}>
      <SelectField
        id="ado-settings-auto"
        label="自动诊断"
        value={autoDiagnose}
        options={[
          ['on', '分诊后自动诊断'],
          ['off', '手动点「诊断」'],
        ]}
        onChange={setAutoDiagnose}
        hint="分诊认为可做或信息不足、并选出目录的工单，自动在那个目录的机器上开会话诊断。"
      />
      <Field label="同时诊断上限" htmlFor="ado-settings-limit" hint="这个项目同时在跑的诊断会话最多几个，多的排队。">
        <Input
          id="ado-settings-limit"
          type="number"
          min={1}
          max={10}
          step={1}
          value={limit}
          onChange={(event) => setLimit(event.target.value)}
        />
      </Field>
      <AgentChoiceFields
        id="ado-settings"
        labels={['诊断 Agent', '模型', 'Effort']}
        choice={diagnosis}
        agents={agents}
        onChange={setDiagnosis}
      />
      <p role="status" className="text-[11px] text-muted-foreground">
        {!catalog.loaded
          ? '正在读取机器上的模型…'
          : catalog.options
            ? `模型和 effort 按 ${catalog.options.machine} 列出；诊断时由所在机器检查，没有这个模型的机器会诊断失败。`
            : '读不到项目机器上的模型，只能用机器默认或已保存的选择。'}
      </p>
      <SelectField
        id="ado-settings-permission"
        label="诊断权限"
        value={permission}
        options={withSaved([['', '机器默认'], ...Object.entries(PERMISSION_LABELS)], permission)}
        onChange={setPermission}
        hint="诊断会话没人盯着，默认跳过审批；第一条消息要求它只诊断、不改代码。"
      />
      <SelectField
        id="ado-settings-execute"
        label="自动执行"
        value={execute}
        options={[
          ['off', '不自动执行'],
          ['confident', '置信度高时自动执行'],
          ['checked', '置信度高且交叉验证也是高时自动执行'],
        ]}
        onChange={(value) => setExecute(value as ExecuteMode)}
        hint="不等你确认，直接在诊断会话里按方案修复、测试、推送分支、开 PR 并持续攻坚到合并；PR 合并后自动关闭工单并归档会话。置信度高时：诊断结论是「可以修」且置信度高就执行。交叉验证也是高时：诊断结论是「可以修」且置信度高后，先让另一个模型独立诊断一遍，它的结论也是「可以修」且置信度高才执行，否则由你决定。"
      />
      {execute === 'checked' && (
        <AgentChoiceFields
          id="ado-settings-check"
          labels={['交叉验证 Agent', '交叉验证模型', '交叉验证 Effort']}
          hint="建议选和诊断不同的 Agent 或模型。它在诊断的 worktree 里另开会话独立诊断，看不到前一个结论；权限同诊断权限，占同时诊断的名额。"
          choice={crossCheck}
          agents={agents}
          onChange={setChosenCheck}
        />
      )}
    </FormDialog>
  );
}

export type AdoDiagnosisSettingsProps = {
  project: WorkbenchProject;
  portalApi: PortalApiClient;
  onNotify?: NotifyFn;
};

/** How the project's received items are diagnosed, on its 设置 tab. */
export function AdoDiagnosisSettings({ project, portalApi, onNotify }: AdoDiagnosisSettingsProps) {
  const [state, setState] = useState<{ settings: AdoIntakeSettings | null; error: string }>({ settings: null, error: '' });
  const [editing, setEditing] = useState(false);
  const { settings, error } = state;

  useEffect(() => {
    const controller = new AbortController();
    portalApi.ado.intake(project.id, '/settings', { signal: controller.signal, timeoutMs: 20_000 }).then(
      (result) => {
        if (!controller.signal.aborted) setState({ settings: (result?.settings as AdoIntakeSettings) ?? null, error: '' });
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setState({ settings: null, error: `读不到诊断设置：${errorMessage(err)}` });
      },
    );
    return () => controller.abort();
  }, [portalApi, project.id]);

  const facts: Array<[string, string]> = settings
    ? [
        ['自动诊断', settings.autoDiagnose ? '开：分诊后自动诊断' : '关：在工单上点「诊断」'],
        ['同时诊断上限', `${settings.maxDiagnoses} 个，多的排队`],
        ['诊断 Agent', AGENT_LABELS[settings.provider] ?? settings.provider],
        ['模型', `${settings.model || '机器默认'}${settings.effort ? `，effort ${settings.effort}` : ''}`],
        ['诊断权限', settings.permission ? (PERMISSION_LABELS[settings.permission] ?? settings.permission) : '机器默认'],
        [
          '自动执行',
          !settings.autoExecute
            ? '关：诊断完由你决定'
            : settings.crossCheck
              ? `开：结论是可以修、置信度高时，先由 ${agentSummary(settings.crossCheck)} 独立诊断交叉验证，也是可以修且置信度高就在诊断会话里自动修复、开 PR 并持续攻坚到合并`
              : '开：结论是可以修、置信度高时，在诊断会话里自动修复、开 PR 并持续攻坚到合并',
        ],
      ]
    : [];

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid="project-ado-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Stethoscope className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground">ADO 工单诊断</h3>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 text-xs"
          disabled={!settings}
          onClick={() => setEditing(true)}
        >
          修改…
        </Button>
      </div>
      {settings ? (
        <dl className="grid gap-x-3 gap-y-1.5 text-xs sm:grid-cols-[96px_1fr]">
          {facts.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="font-medium text-muted-foreground">{name}</dt>
              <dd className="text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={error ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{error || '正在读取诊断设置…'}</p>
      )}
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Work Items 收到的工单分诊后，在有代码的机器上开会话诊断：读代码、找根因、给方案。会话没人盯着，所以默认跳过审批；第一条消息要求它只诊断、不改代码。
      </p>
      {editing && settings && (
        <DiagnosisSettingsDialog
          project={project}
          portalApi={portalApi}
          settings={settings}
          onSaved={(saved) => {
            setState({ settings: saved, error: '' });
            onNotify?.('诊断设置已保存', 'success');
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </section>
  );
}
