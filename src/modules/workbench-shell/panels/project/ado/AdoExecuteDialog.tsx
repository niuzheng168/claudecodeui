import { useState } from 'react';

import { textareaClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import {
  AGENT_LABELS,
  chosenFields,
  effortOptions,
  modelOptions,
  permissionOptions,
  preferredEffort,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { AdoDiagnosisSession, AdoIntakeItem } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { AgentFields, MachineNote } from '@/modules/workbench-shell/panels/project/ado/AgentFields';
import { useStartOptions } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import type { StartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { Field, FormDialog } from '@/modules/workbench-shell/panels/project/FormDialog';

export type AdoExecuteDialogProps = {
  item: AdoIntakeItem;
  session: AdoDiagnosisSession;
  machineName: (nodeId: string) => string;
  readStartOptions: StartOptionsReader;
  onExecute: (body: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
};

/**
 * Has the diagnosis session carry out its plan. The model and effort default to
 * the session's own and may be changed for this turn; the permission mode to
 * bypassing approvals, as nobody watches the turn.
 */
export function AdoExecuteDialog({ item, session, machineName, readStartOptions, onExecute, onClose }: AdoExecuteDialogProps) {
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<string | null>(null);
  const [permission, setPermission] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const { options, error, loading } = useStartOptions(readStartOptions, session.nodeId);
  const provider = session.provider ?? '';
  const agent = options?.agents?.[provider] ?? null;
  // The session's own effort until another model is chosen.
  const modelEntry = agent?.models.find((entry) => entry.value === model);
  const effortValue = effort ?? preferredEffort(modelEntry?.efforts);
  const permissionValue = permission ?? (agent?.permissionModes.includes('bypassPermissions') ? 'bypassPermissions' : '');

  const problem = error ? `读不到这台机器的选项：${error}` : options && !options.startable ? (options.error ?? '这台机器不能执行') : '';
  const machineNote = loading
    ? `正在读取 ${machineName(session.nodeId)} 的选项…`
    : problem || (options && !agent ? `${options.machine} 读不到 ${AGENT_LABELS[provider] ?? provider} 的选项，将沿用会话当前设置。` : '');

  const submit = async () => {
    if (!options?.startable) throw new Error(problem || '正在读取这台机器的选项，请稍候');
    await onExecute({
      ...(agent ? chosenFields({ model, effort: effortValue, permissionMode: permissionValue }) : {}),
      ...chosenFields({ note: note.trim() }),
    });
  };

  return (
    <FormDialog
      title={`${item.status === 'starting' ? '重试执行' : '在原会话执行'} #${item.id}`}
      submitLabel="执行"
      onSubmit={submit}
      onClose={onClose}
    >
      <p className="text-xs leading-relaxed text-muted-foreground">
        在诊断会话（{machineName(session.nodeId)} · {session.path}）里接着按诊断方案修复、测试、推送分支并开 PR。要换 Agent
        或从头开始，用「新会话执行…」。
      </p>
      <MachineNote text={machineNote} error={Boolean(problem)} />
      {agent && (
        <AgentFields
          id="ado-execute"
          model={{
            value: model,
            options: modelOptions(agent, '会话当前模型'),
            onChange: (value) => {
              setModel(value);
              setEffort(null);
            },
          }}
          effort={{
            value: effortValue,
            options: effortOptions(modelEntry, modelEntry ? undefined : '会话当前设置'),
            onChange: setEffort,
          }}
          permission={{ value: permissionValue, options: permissionOptions(agent), onChange: setPermission }}
        />
      )}
      <Field label="补充说明" htmlFor="ado-execute-note">
        <textarea
          id="ado-execute-note"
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
