import { useState } from 'react';
import type { ReactNode } from 'react';

import { textareaClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { chosenFields } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { AdoIntakeItem, SelectOption } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { Field, FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import type { WorkbenchProject } from '@/modules/workbench-shell/store';
import { Input } from '@/shared/ui';

export type DecisionKind = 'ask' | 'forward' | 'duplicate' | 'reject' | 'ignore' | 'done';

type DecisionProps = {
  item: AdoIntakeItem;
  onDecide: (body: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
};

/**
 * Rejecting or ignoring an item closes it in ADO by default, in the state its
 * type has for that (the main node picks it).
 */
const CLOSE_OPTIONS: readonly SelectOption[] = [
  ['completed', '改成完成（如 Closed、Done）'],
  ['removed', '改成已移除（Removed）'],
  ['', '不改'],
];

/** Every decision clears the item's diagnosis sessions away. */
const archiveNote = (item: AdoIntakeItem) => (item.diagnosisSession ? '诊断会话会归档；之后再诊断时自动恢复。' : '');

function TextField({
  label,
  value,
  onChange,
  placeholder,
  hint,
  rows = 3,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  hint?: ReactNode;
  rows?: number;
}) {
  return (
    <Field label={label} htmlFor="ado-decision-text" hint={hint}>
      <textarea
        id="ado-decision-text"
        rows={rows}
        maxLength={3000}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className={textareaClass}
      />
    </Field>
  );
}

function AskDialog({ item, onDecide, onClose }: DecisionProps) {
  const [text, setText] = useState(item.triage?.question || item.diagnosis?.question || '');
  return (
    <FormDialog
      title={`追问 #${item.id}`}
      submitLabel="写评论"
      onClose={onClose}
      onSubmit={() => {
        if (!text.trim()) throw new Error('请填写要问创建者的话');
        return onDecide({ text });
      }}
    >
      <TextField
        label="问题"
        value={text}
        onChange={setText}
        placeholder="要问创建者的话"
        hint="写到 ADO 评论里；工单有变化时会重新分诊。"
        rows={4}
      />
    </FormDialog>
  );
}

function RejectDialog({ item, onDecide, onClose }: DecisionProps) {
  // The reason is written to ADO, so only one that says the item is not ours is filled in.
  const [text, setText] = useState(() => {
    if (item.diagnosis?.verdict === 'not_ours') {
      return [item.diagnosis.summary, item.diagnosis.rootCause].filter(Boolean).join('\n');
    }
    return item.triage?.verdict === 'not_ours' ? (item.triage.reason ?? '') : '';
  });
  const [assign, setAssign] = useState('creator');
  const [email, setEmail] = useState('');
  const [close, setClose] = useState('completed');
  return (
    <FormDialog
      title={`退回 #${item.id}`}
      submitLabel="退回"
      onClose={onClose}
      onSubmit={() => {
        if (!text.trim()) throw new Error('请填写退回的理由');
        const assignTo = assign === 'email' ? email.trim() : assign;
        if (!assignTo) throw new Error('请填写退回时指派给谁');
        return onDecide({ text, assignTo, ...chosenFields({ close }) });
      }}
    >
      <TextField
        label="理由"
        value={text}
        onChange={setText}
        placeholder="为什么不属于这个项目"
        hint="写到 ADO 评论里，并加上 tag codey_rejected。"
        rows={4}
      />
      <SelectField
        id="ado-reject-assign"
        label="指派"
        value={assign}
        options={[
          ['creator', '指派回创建者'],
          ['none', '不改指派'],
          ['email', '指派给…'],
        ]}
        onChange={setAssign}
      />
      {assign === 'email' && (
        <Input
          type="email"
          aria-label="指派给谁"
          maxLength={256}
          value={email}
          placeholder="someone@example.com"
          onChange={(event) => setEmail(event.target.value)}
        />
      )}
      <SelectField
        id="ado-close-state"
        label="ADO 状态"
        value={close}
        options={CLOSE_OPTIONS}
        onChange={setClose}
        hint={archiveNote(item)}
      />
    </FormDialog>
  );
}

function IgnoreDialog({ item, onDecide, onClose }: DecisionProps) {
  const [text, setText] = useState(item.diagnosis?.verdict === 'no_action' ? (item.diagnosis.summary ?? '') : '');
  const [close, setClose] = useState('completed');
  return (
    <FormDialog
      title={`忽略 #${item.id}`}
      submitLabel="忽略"
      onClose={onClose}
      onSubmit={() => onDecide(chosenFields({ text: text.trim(), close }))}
    >
      <TextField
        label="说明"
        value={text}
        onChange={setText}
        placeholder="可选：为什么不处理"
        hint="改状态时和状态一起写到 ADO 评论里；不改状态时只记在 Codey，ADO 不动。"
      />
      <SelectField
        id="ado-close-state"
        label="ADO 状态"
        value={close}
        options={CLOSE_OPTIONS}
        onChange={setClose}
        hint={archiveNote(item)}
      />
    </FormDialog>
  );
}

function ForwardDialog({ item, others, onDecide, onClose }: DecisionProps & { others: readonly WorkbenchProject[] }) {
  const suggested = item.triage?.project?.id;
  const [projectId, setProjectId] = useState(
    () => others.find((entry) => entry.id === suggested)?.id ?? others[0]?.id ?? '',
  );
  const [text, setText] = useState('');
  return (
    <FormDialog
      title={`转派 #${item.id}`}
      submitLabel="转派"
      onClose={onClose}
      onSubmit={() => onDecide({ projectId, ...chosenFields({ text: text.trim() }) })}
    >
      <SelectField
        id="ado-forward-target"
        label="转给"
        value={projectId}
        options={others.map((entry): SelectOption => [entry.id, entry.name])}
        onChange={setProjectId}
        hint="在 Codey 里把工单交给那个项目接收并重新分诊，不修改 ADO。"
      />
      <TextField label="说明" value={text} onChange={setText} placeholder="可选：说明" hint={archiveNote(item)} rows={2} />
    </FormDialog>
  );
}

function DuplicateDialog({ item, onDecide, onClose }: DecisionProps) {
  const [of, setOf] = useState(item.triage?.duplicateOf ? String(item.triage.duplicateOf) : '');
  const [text, setText] = useState('');
  return (
    <FormDialog
      title={`标为重复 #${item.id}`}
      submitLabel="标为重复"
      onClose={onClose}
      onSubmit={() => {
        if (!of.trim()) throw new Error('请填写重复的工单编号');
        return onDecide({ of: of.trim(), ...chosenFields({ text: text.trim() }) });
      }}
    >
      <Field label="重复的工单编号" htmlFor="ado-duplicate-of">
        <Input
          id="ado-duplicate-of"
          inputMode="numeric"
          maxLength={10}
          value={of}
          onChange={(event) => setOf(event.target.value)}
        />
      </Field>
      <TextField label="说明" value={text} onChange={setText} placeholder="可选：说明" hint={archiveNote(item)} rows={2} />
    </FormDialog>
  );
}

function DoneDialog({ item, onDecide, onClose }: DecisionProps) {
  const [text, setText] = useState('');
  return (
    <FormDialog
      title={`完成 #${item.id}`}
      submitLabel="完成"
      onClose={onClose}
      onSubmit={() => onDecide(chosenFields({ text: text.trim() }))}
    >
      <TextField
        label="评论"
        value={text}
        onChange={setText}
        placeholder="可选：写到 ADO 的评论，例如 PR 链接"
        hint={archiveNote(item)}
      />
    </FormDialog>
  );
}

/** The dialog in which the user turns an item away, asks about it, or ends it. */
export function AdoDecisionDialog({
  kind,
  others,
  ...props
}: DecisionProps & { kind: DecisionKind; others: readonly WorkbenchProject[] }) {
  switch (kind) {
    case 'ask':
      return <AskDialog {...props} />;
    case 'forward':
      return <ForwardDialog {...props} others={others} />;
    case 'duplicate':
      return <DuplicateDialog {...props} />;
    case 'reject':
      return <RejectDialog {...props} />;
    case 'ignore':
      return <IgnoreDialog {...props} />;
    case 'done':
      return <DoneDialog {...props} />;
  }
}
