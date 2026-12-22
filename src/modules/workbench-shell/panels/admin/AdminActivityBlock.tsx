import { useState } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { AdminBlock } from '@/modules/workbench-shell/panels/admin/AdminBlock';
import { ACTIVITY_PARAMETERS, parameterText } from '@/modules/workbench-shell/panels/admin/adminModel';
import type { ActivitySettings } from '@/modules/workbench-shell/panels/admin/adminModel';
import type { AdminResource } from '@/modules/workbench-shell/panels/admin/useAdminResource';
import {
  SettingsField,
  SettingsFormDialog,
} from '@/modules/workbench-shell/panels/settings/SettingsDialog';
import { Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AdminActivityBlockProps = {
  portalApi: PortalApiClient;
  resource: AdminResource<ActivitySettings>;
};

type ParameterDialogProps = {
  name: string;
  value: number;
  spec: ActivitySettings['specs'][string];
  /** `null` goes back to the default. */
  onSave: (value: number | null) => Promise<void>;
  onClose: () => void;
};

/** One parameter; milliseconds are typed as seconds. */
function ParameterDialog({ name, value, spec, onSave, onClose }: ParameterDialogProps) {
  const scale = name.endsWith('Ms') ? 1_000 : 1;
  // What is typed, in the unit the field shows.
  const [draft, setDraft] = useState(String(value / scale));
  return (
    <SettingsFormDialog
      title={ACTIVITY_PARAMETERS[name] ?? name}
      submitLabel="保存"
      onClose={onClose}
      onSubmit={() => onSave(Math.round(Number(draft) * scale))}
      extraAction={{ label: '恢复默认', disabled: value === spec.default, run: () => onSave(null) }}
    >
      <SettingsField label={scale === 1_000 ? '秒' : name.endsWith('Days') ? '天' : '数量'}>
        <Input
          type="number"
          step="any"
          min={spec.min / scale}
          max={spec.max / scale}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          required
          data-testid="admin-activity-input"
        />
      </SettingsField>
      <p className="text-xs text-muted-foreground">
        可以是 {parameterText(name, spec.min)} 到 {parameterText(name, spec.max)}，默认 {parameterText(name, spec.default)}。
        {spec.scope === 'node' ? '机器在下一次上报的回复里拿到新值。' : 'Portal 立即用新值。'}
      </p>
    </SettingsFormDialog>
  );
}

/** Used by AdminPanel: the parameters of session activity, for every account. */
export function AdminActivityBlock({ portalApi, resource }: AdminActivityBlockProps) {
  // The parameter whose dialog is open.
  const [editing, setEditing] = useState<string | null>(null);
  const { data, replace } = resource;
  const save = async (name: string, value: number | null) => {
    const saved = (await portalApi.activity.updateSettings({ [name]: value })) as Partial<ActivitySettings>;
    if (data) replace({ values: saved.values ?? data.values, specs: saved.specs ?? data.specs });
  };

  return (
    <AdminBlock title="会话动态参数" subject="参数" resource={resource} testId="admin-activity">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] border-collapse text-left text-xs text-foreground">
          <thead>
            <tr className="border-b border-border text-[11px] text-muted-foreground">
              {['参数', '现在', '默认', '作用于', ''].map((title) => (
                <th key={title} className="px-2 py-2 font-medium first:pl-0">{title}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {Object.entries(data?.specs ?? {}).map(([name, spec]) => {
              const value = data?.values[name] ?? spec.default;
              return (
                <tr key={name} className={cn(value !== spec.default && 'bg-primary/5')} data-testid={`admin-activity-${name}`}>
                  <td className="py-1.5 pr-2" title={name}>{ACTIVITY_PARAMETERS[name] ?? name}</td>
                  <td className="px-2 py-1.5 font-semibold">{parameterText(name, value)}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{parameterText(name, spec.default)}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{spec.scope === 'node' ? '机器' : 'Portal'}</td>
                  <td className="py-1.5 pl-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      aria-label={`改${ACTIVITY_PARAMETERS[name] ?? name}`}
                      onClick={() => setEditing(name)}
                    >
                      改…
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">机器的参数随下一次上报的回复生效；Portal 的立即生效。</p>

      {editing && data?.specs[editing] && (
        <ParameterDialog
          name={editing}
          value={data.values[editing] ?? data.specs[editing].default}
          spec={data.specs[editing]}
          onSave={(value) => save(editing, value)}
          onClose={() => setEditing(null)}
        />
      )}
    </AdminBlock>
  );
}
