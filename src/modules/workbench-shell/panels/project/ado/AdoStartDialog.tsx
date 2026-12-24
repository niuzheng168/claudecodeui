import { useMemo, useState } from 'react';

import { textareaClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import {
  AGENT_LABELS,
  agentChoices,
  agentProblem,
  chosenFields,
  effortOptions,
  modelOptions,
  permissionOptions,
  preferredEffort,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { AdoIntakeItem, SelectOption } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { startWorkspaces, workspaceKey } from '@/modules/workbench-shell/panels/project/ado/adoWorkspaces';
import { AgentFields, MachineNote } from '@/modules/workbench-shell/panels/project/ado/AgentFields';
import { useStartOptions } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import type { StartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { Field, FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { Input } from '@/shared/ui';

export type AdoStartDialogProps = {
  project: WorkbenchProject;
  item: AdoIntakeItem;
  machineName: (nodeId: string) => string;
  readStartOptions: StartOptionsReader;
  onStart: (body: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
};

/**
 * Starts a session on an item. Goal and acceptance criteria default to the
 * triage's; the agent, model, effort and permission mode to what a new session
 * gets. The chosen machine's choices are read when its workspace is picked.
 */
export function AdoStartDialog({ project, item, machineName, readStartOptions, onStart, onClose }: AdoStartDialogProps) {
  const { workspaces, preferred } = useMemo(() => startWorkspaces(project, item, machineName), [item, machineName, project]);
  const [workspace, setWorkspace] = useState(preferred);
  const [provider, setProvider] = useState('claude');
  // Null follows the default of what is chosen above it.
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<string | null>(null);
  const [permission, setPermission] = useState('');
  const [goal, setGoal] = useState(item.triage?.goal ?? '');
  const [acceptance, setAcceptance] = useState((item.triage?.acceptance ?? []).join('\n'));
  const [note, setNote] = useState('');

  const chosen = workspaces.find((entry) => workspaceKey(entry) === workspace) ?? workspaces[0];
  const nodeId = chosen?.directory.nodeId ?? '';
  const { options, error, loading } = useStartOptions(readStartOptions, nodeId);
  const agent = options?.agents?.[provider] ?? null;
  const modelEntry = agent?.models.find((entry) => entry.value === (model || agent.defaultModel));
  const effortValue = effort ?? preferredEffort(modelEntry?.efforts);
  const session = item.diagnosisSession;
  const hasTaskFolder = workspaces.some((entry) => entry.mode === 'task');

  const resetAgent = () => {
    setModel('');
    setEffort(null);
    setPermission('');
  };

  const problem = error ? `读不到这台机器的选项：${error}` : options && !options.startable ? (options.error ?? '这台机器不能开工') : agentProblem(options, provider);
  const machineNote = loading
    ? `正在读取 ${machineName(nodeId)} 的选项…`
    : problem
      || (options && !options.agents
        ? `${options.machine} 的 Codey 版本不支持开工时选模型、effort 和权限（需要 0.3.24 或更新），将用机器默认。`
        : options && !agent
          ? `${options.machine} 读不到 ${AGENT_LABELS[provider] ?? provider} 的选项，将用机器默认。`
          : '');

  const submit = async () => {
    if (!chosen) throw new Error('项目还没有目录，请先在设置里添加');
    if (!options?.startable || problem) throw new Error(problem || '正在读取这台机器的选项，请稍候');
    if (chosen.mode === 'task' && options.tasks === false) {
      throw new Error(`${options.machine} 的 Codey 版本不支持任务目录，请先更新这台机器，或选别的工作区`);
    }
    const criteria = acceptance.split('\n').map((line) => line.trim()).filter(Boolean);
    if (criteria.length > 5) throw new Error('验收标准最多 5 条');
    await onStart({
      nodeId,
      path: chosen.directory.path,
      provider,
      ...(chosen.mode === 'task' ? { task: true } : { worktree: chosen.mode === 'worktree' }),
      ...(agent ? chosenFields({ model, effort: effortValue, permissionMode: permission }) : {}),
      // Sent even when empty: left out, the Portal would fall back to the triage's.
      goal: goal.trim(),
      acceptance: criteria,
      ...chosenFields({ note: note.trim() }),
    });
  };

  return (
    <FormDialog
      title={`${item.status === 'starting' ? '重试开工' : session ? '新会话执行' : '开工'} #${item.id}`}
      submitLabel={session ? '执行' : '开工'}
      onSubmit={submit}
      onClose={onClose}
    >
      <SelectField
        id="ado-start-workspace"
        label="工作区"
        value={chosen ? workspaceKey(chosen) : ''}
        options={workspaces.map((entry): SelectOption => [workspaceKey(entry), entry.label])}
        onChange={(value) => {
          setWorkspace(value);
          if (value.split('\n')[1] !== nodeId) resetAgent();
        }}
        hint={`${hasTaskFolder ? '任务目录在项目主目录的 tasks/ 下：会话为要改的每个仓库建 worktree（同一个分支），各开 PR，不合并。' : ''
        }新建 worktree 时从远端默认分支拉出新分支，会话会推送这个分支并开 PR，不合并；直接在目录里时，推送和开 PR 前先停下等你确认。${
          session ? '在诊断的目录里时，第一条消息带上诊断结论，接着在诊断的分支上改。' : ''}`}
      />
      <MachineNote text={machineNote} error={Boolean(problem)} />
      <SelectField
        id="ado-start-provider"
        label="Agent"
        value={provider}
        options={agentChoices(options?.agents, provider)}
        onChange={(value) => {
          setProvider(value);
          resetAgent();
        }}
      />
      {agent && (
        <AgentFields
          id="ado-start"
          model={{
            value: model,
            options: modelOptions(agent),
            onChange: (value) => {
              setModel(value);
              setEffort(null);
            },
          }}
          effort={{ value: effortValue, options: effortOptions(modelEntry), onChange: setEffort }}
          permission={{ value: permission, options: permissionOptions(agent), onChange: setPermission }}
        />
      )}
      <Field label="目标" htmlFor="ado-start-goal">
        <Input id="ado-start-goal" value={goal} maxLength={600} placeholder="可选" onChange={(event) => setGoal(event.target.value)} />
      </Field>
      <Field label="验收标准" htmlFor="ado-start-acceptance" hint="每行一条，最多 5 条；和目标一起写进第一条消息。">
        <textarea
          id="ado-start-acceptance"
          rows={3}
          maxLength={3000}
          value={acceptance}
          placeholder="每行一条，最多 5 条"
          onChange={(event) => setAcceptance(event.target.value)}
          className={textareaClass}
        />
      </Field>
      <Field label="补充说明" htmlFor="ado-start-note">
        <textarea
          id="ado-start-note"
          rows={3}
          maxLength={3000}
          value={note}
          placeholder="可选：给 agent 的补充说明"
          onChange={(event) => setNote(event.target.value)}
          className={textareaClass}
        />
      </Field>
    </FormDialog>
  );
}
