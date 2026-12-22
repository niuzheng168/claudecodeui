import { DialogField, DialogGroup, DialogHint, textareaClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import { Input } from '@/shared/ui';

/** What was typed about a new project's main folder: `machines` are the ones to prepare it on. */
export type ProjectHomeInput = { home: string; repos: string; machines: readonly string[] };

type ProjectHomeFieldsProps = {
  value: ProjectHomeInput;
  isDisabled: boolean;
  onChange: (value: ProjectHomeInput) => void;
};

/** A new project's main folder and repositories, folded because most projects have one repository. Used by the project dialog. */
export function ProjectHomeFields({ value, isDisabled, onChange }: ProjectHomeFieldsProps) {
  const nodeIds = useWorkbenchKey('nodeIds');
  const nodesById = useWorkbenchKey('nodesById');

  const toggleMachine = (nodeId: string, isPicked: boolean) => onChange({
    ...value,
    machines: isPicked ? [...value.machines, nodeId] : value.machines.filter((id) => id !== nodeId),
  });

  return (
    <details>
      <summary className="cursor-pointer text-xs text-muted-foreground">多仓库项目：主目录和仓库（可选）</summary>
      <div className="space-y-3 pt-2">
        <DialogField label="主目录（在每台机器的 ~ 下）">
          <span className="flex items-center gap-1.5">
            <span className="font-mono">~/</span>
            <Input
              type="text"
              aria-label="主目录"
              maxLength={200}
              spellCheck={false}
              placeholder="voice-agent"
              disabled={isDisabled}
              value={value.home}
              onChange={(event) => onChange({ ...value, home: event.target.value })}
            />
          </span>
        </DialogField>
        <DialogField label="仓库：每行一个 clone 地址，后面可加目录名">
          <textarea
            className={`${textareaClass} font-mono text-xs`}
            rows={5}
            spellCheck={false}
            placeholder={'https://dev.azure.com/<组织>/<项目>/_git/<仓库>\ngit@github.com:<owner>/<repo>.git  <目录名>'}
            disabled={isDisabled}
            value={value.repos}
            onChange={(event) => onChange({ ...value, repos: event.target.value })}
          />
        </DialogField>
        <DialogGroup label="在这些机器上准备">
          {nodeIds.map((nodeId) => {
            const isAvailable = nodesById[nodeId]?.available !== false;
            return (
              <label key={nodeId} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={isDisabled || !isAvailable}
                  checked={value.machines.includes(nodeId)}
                  onChange={(event) => toggleMachine(nodeId, event.target.checked)}
                />
                <span>{nodesById[nodeId]?.name || nodeId}</span>
                {!isAvailable && <span className="text-xs text-muted-foreground">现在连不上</span>}
              </label>
            );
          })}
        </DialogGroup>
        <DialogHint>
          创建后 Codey 在选中的机器上建好主目录、在后台 clone 仓库，并把主目录加入项目的目录；以后可在项目设置里用「添加机器…」加其他机器。
        </DialogHint>
      </div>
    </details>
  );
}
