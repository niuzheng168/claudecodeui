import { useState } from 'react';

import { readAdoTarget } from '@/modules/workbench-shell/model';
import type { AdoScope } from '@/modules/workbench-shell/model';
import type { AdoLinkEntry } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { Field, FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import { Input } from '@/shared/ui';

/** Adds one work item, which is received at once. */
export function AddItemDialog({
  scopes,
  onAdd,
  onClose,
}: {
  scopes: readonly AdoScope[];
  onAdd: (url: string) => Promise<void>;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const [scope, setScope] = useState(scopes.length === 1 ? scopes[0].url : '');
  return (
    <FormDialog
      title="添加 Work Item"
      submitLabel="添加并接收"
      onClose={onClose}
      onSubmit={() => {
        const target = readAdoTarget(input, scope);
        if (target.kind !== 'item') throw new Error('请使用 Work Item 链接或编号；Query 请用「添加 Query」');
        return onAdd(target.url);
      }}
    >
      <Field label="工单链接 / 编号" htmlFor="ado-item-url">
        <Input
          id="ado-item-url"
          value={input}
          maxLength={2048}
          placeholder="粘贴工单链接，或输入工单编号"
          onChange={(event) => setInput(event.target.value)}
        />
      </Field>
      <SelectField
        id="ado-item-scope"
        label="编号所属的组织 / 项目"
        value={scope}
        options={[['', '完整链接不需要选择'], ...scopes.map((entry) => [entry.url, entry.label] as const)]}
        onChange={setScope}
        hint="添加的工单直接接收，由 main 节点读取并分诊。"
      />
    </FormDialog>
  );
}

/** Saves a query's link, or renames a saved one. */
export function QueryDialog({
  existing,
  onSave,
  onClose,
}: {
  existing: AdoLinkEntry | null;
  onSave: (payload: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState(existing?.name ?? '');
  const [mode, setMode] = useState('manual');
  return (
    <FormDialog
      title={existing ? '修改 Query 名称' : '添加 Query'}
      submitLabel={existing ? '保存名称' : '保存并执行'}
      onClose={onClose}
      onSubmit={() => {
        const trimmed = name.trim();
        if (existing) {
          if (!trimmed) throw new Error('请填写名称');
          return onSave({ name: trimmed });
        }
        const target = readAdoTarget(url);
        if (target.kind !== 'query') throw new Error('请使用 Query 链接；单个工单请用「添加 Work Item」');
        return onSave({ url: target.url, ...(trimmed ? { name: trimmed } : {}), ...(mode === 'auto' ? { auto: true } : {}) });
      }}
    >
      {!existing && (
        <Field
          label="Query 链接"
          htmlFor="ado-query-url"
          hint="支持 dev.azure.com 和 <组织>.visualstudio.com。含 tempQueryId 的临时链接请先在 ADO 中「另存为」查询，再复制保存后的链接。"
        >
          <Input
            id="ado-query-url"
            value={url}
            maxLength={2048}
              placeholder="粘贴 ADO 保存的 Query 链接"
            onChange={(event) => setUrl(event.target.value)}
          />
        </Field>
      )}
      <Field label="名称" htmlFor="ado-query-name">
        <Input
          id="ado-query-name"
          value={name}
          maxLength={120}
          placeholder="例如 Voice Agent（可选）"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      {!existing && (
        <SelectField
          id="ado-query-mode"
          label="接收方式"
          value={mode}
          options={[
            ['manual', '手动执行，从结果里挑工单接收'],
            ['auto', '自动接收：每 5 分钟执行，查到的工单自动接收'],
          ]}
          onChange={setMode}
        />
      )}
      <p className="text-[11px] text-muted-foreground">
        只保存链接。执行使用 main 节点现有的 Azure CLI 登录；无需粘贴 PAT。
      </p>
    </FormDialog>
  );
}
