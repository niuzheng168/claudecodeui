import { useState } from 'react';

import {
  AGENT_LABELS,
  agentChoices,
  agentProblem,
  chosenFields,
  effortOptions,
  modelOptions,
  permissionOptions,
  withSaved,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type {
  AdoIntakeItem,
  AdoIntakeSettings,
  SelectOption,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { diagnosisDirectories, refKey } from '@/modules/workbench-shell/panels/project/ado/adoWorkspaces';
import { AgentFields, MachineNote } from '@/modules/workbench-shell/panels/project/ado/AgentFields';
import { useStartOptions } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import type { StartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';

export type AdoDiagnoseDialogProps = {
  project: WorkbenchProject;
  item: AdoIntakeItem;
  settings: AdoIntakeSettings;
  machineName: (nodeId: string) => string;
  readStartOptions: StartOptionsReader;
  onDiagnose: (body: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
};

/**
 * Diagnoses again: in the diagnosis session with the item as it now is, or in a
 * new session in a directory of the project. The session's turn keeps its agent
 * and may change its model, effort and permission mode; a new session starts
 * from the project's diagnosis settings, all of which can be changed.
 */
export function AdoDiagnoseDialog({
  project,
  item,
  settings,
  machineName,
  readStartOptions,
  onDiagnose,
  onClose,
}: AdoDiagnoseDialogProps) {
  const session = item.diagnosisSession ?? null;
  const directories = diagnosisDirectories(project);
  const [where, setWhere] = useState(() => {
    if (session) return 'session';
    const suggested = item.diagnosisPlace ?? item.triage?.directory;
    const preferred = directories.find((entry) => suggested && refKey(entry) === refKey(suggested)) ?? directories[0];
    return preferred ? refKey(preferred) : '';
  });
  const [chosenProvider, setChosenProvider] = useState(settings.provider);
  // Null follows the project's settings, or the session's own.
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  const [permission, setPermission] = useState<string | null>(null);

  const inSession = where === 'session' && session !== null;
  const [nodeId, path] = inSession ? [session.nodeId, session.path] : where.split('\n');
  const provider = inSession ? (session.provider ?? '') : chosenProvider;
  const { options, error, loading } = useStartOptions(readStartOptions, nodeId);
  const agent = options?.agents?.[provider] ?? null;

  const saved = inSession
    ? { model: '', effort: '', permission: '' }
    : provider === settings.provider
      ? settings
      : { model: '', effort: '', permission: settings.permission };
  const modelValue = model ?? saved.model;
  const modelEntry = agent?.models.find((entry) => entry.value === (modelValue || (inSession ? '' : agent.defaultModel)));
  const effortValue = effort ?? (model === null ? saved.effort : '');
  const permissionValue = permission ?? saved.permission;

  const resetAgent = () => {
    setModel(null);
    setEffort(null);
    setPermission(null);
  };

  const fallback = inSession ? '会话当前设置' : provider === settings.provider ? '项目的诊断设置' : '机器默认的模型和权限';
  const cannotRun = agentProblem(options, provider);
  const machineNote = loading
    ? `正在读取 ${machineName(nodeId)} 的选项…`
    : error
      ? `读不到这台机器的选项，将用${inSession ? '会话当前设置' : '项目的诊断设置'}：${error}`
      : options && !options.startable
        ? (options.error ?? '这台机器不能诊断')
        : cannotRun
          || (options && !agent
            ? `${options.machine} 读不到 ${AGENT_LABELS[provider] ?? provider} 的模型，将用${fallback}。`
            : '');

  const submit = async () => {
    if (loading) throw new Error('正在读取这台机器的选项，请稍候');
    if (options && !options.startable) throw new Error(options.error ?? '这台机器不能诊断');
    if (cannotRun) throw new Error(cannotRun);
    const choices = { model: modelValue, effort: effortValue, permissionMode: permissionValue };
    if (inSession) {
      await onDiagnose(agent ? chosenFields(choices) : {});
      return;
    }
    // Without the machine's options, a changed agent runs on its defaults and an unchanged one on the project's settings.
    await onDiagnose({
      nodeId,
      path,
      ...(agent ? { provider, ...choices } : provider !== settings.provider ? { provider } : {}),
    });
  };

  return (
    <FormDialog
      title={`${session || item.status === 'diagnose_failed' ? '重新诊断' : '诊断'} #${item.id}`}
      submitLabel="诊断"
      onSubmit={submit}
      onClose={onClose}
    >
      <SelectField
        id="ado-diagnose-where"
        label="在哪里诊断"
        value={where}
        options={[
          ...(session ? [['session', `原会话：${machineName(session.nodeId)} · ${session.path}`] as const] : []),
          ...directories.map((entry): SelectOption => [refKey(entry), `新会话：${machineName(entry.nodeId)} · ${entry.path}`]),
        ]}
        onChange={(value) => {
          setWhere(value);
          resetAgent();
        }}
        hint={`原会话会读到工单的最新内容，接着之前的分析重新诊断，这一轮可以换模型、effort 和权限。新会话在所选目录的新 worktree（分支 codey/wi-${item.id}）里开，默认用项目的诊断设置，项目同时最多 ${settings.maxDiagnoses} 个诊断，多的排队。`}
      />
      {!inSession && (
        <SelectField
          id="ado-diagnose-provider"
          label="Agent"
          value={chosenProvider}
          options={agentChoices(options?.agents, chosenProvider)}
          onChange={(value) => {
            setChosenProvider(value);
            resetAgent();
          }}
        />
      )}
      <MachineNote text={machineNote} error={Boolean(error || cannotRun || (options && !options.startable))} />
      {agent && (
        <AgentFields
          id="ado-diagnose"
          model={{
            value: modelValue,
            options: withSaved(modelOptions(agent, inSession ? '会话当前模型' : undefined), modelValue),
            onChange: (value) => {
              setModel(value);
              setEffort(null);
            },
          }}
          effort={{
            value: effortValue,
            options: withSaved(effortOptions(modelEntry, inSession && !modelValue ? '会话当前设置' : undefined), effortValue),
            onChange: setEffort,
          }}
          permission={{
            value: permissionValue,
            options: withSaved(permissionOptions(agent, inSession ? '会话当前设置' : undefined), permissionValue),
            onChange: setPermission,
          }}
        />
      )}
    </FormDialog>
  );
}
