import type { SelectOption } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import { cn } from '@/shared/utils';

type Choice = { value: string; options: readonly SelectOption[]; onChange: (value: string) => void };

/** The model, effort and permission mode of a turn, as its machine offers them. */
export function AgentFields({ id, model, effort, permission }: { id: string; model: Choice; effort: Choice; permission: Choice }) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField id={`${id}-model`} label="模型" {...model} />
        <SelectField id={`${id}-effort`} label="Effort" {...effort} />
      </div>
      <SelectField id={`${id}-permission`} label="权限" {...permission} />
    </>
  );
}

/** What there is to say about the chosen machine's options, if anything. */
export function MachineNote({ text, error = false }: { text: string; error?: boolean }) {
  if (!text) return null;
  return (
    <p role={error ? 'alert' : 'status'} className={cn('text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>
      {text}
    </p>
  );
}
