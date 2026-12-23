import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState, type MutableRefObject } from 'react';

import type { DeliveryPlan } from '@/modules/delivery-map';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { textareaClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import {
  AGENT_LABELS, effortOptions, modelOptions, permissionOptions, preferredEffort, withSaved, type SelectOption,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { AgentFields, MachineNote } from '@/modules/workbench-shell/panels/project/ado/AgentFields';
import { useStartOptions, useStartOptionsReader } from '@/modules/workbench-shell/panels/project/ado/useStartOptions';
import { Field, FormDialog, SelectField } from '@/modules/workbench-shell/panels/project/FormDialog';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

type Place = { nodeId: string; path: string; task: boolean };
type OfferedItem = {
  id: number; title: string; step: string; waitsFor?: number[]; paused?: boolean; note?: string; assignedTo?: string; pullRequests: number; selectable: boolean; checked: boolean;
};
type Choice = {
  goal: 'merge' | 'rollout'; advance: 'merge' | 'rollout'; maxParallel: number; updateItems: boolean; nodeId: string | null; path: string | null;
  provider: string; model: string; effort: string; permission: string; note: string;
};
/** `GET …/plan-runs/options` (codey's src/workbench-plan-runs.mjs). */
type Offer = { items: OfferedItem[]; places: Place[]; choice: Choice; run: { id: string; status: string } | null };

const GOALS: readonly SelectOption[] = [['rollout', '合并后继续深化落实，直到上线'], ['merge', '到合并为止']];
const ADVANCES: readonly SelectOption[] = [['merge', '前一项的 PR 合并后'], ['rollout', '前一项部署到位后']];
const PARALLEL: readonly SelectOption[] = [1, 2, 3, 4, 5].map((count): SelectOption => [String(count), `${count} 个`]);
const NOTES: Readonly<Record<string, string>> = {
  blocked: '标了受阻', elsewhere: '工单收件里已经在处理', foreign: '它的 PR 不是这个项目的会话开的，看不到进展', active: '进行中，但没有 PR：可能有人在做',
};
const placeKey = ({ nodeId, path }: { nodeId: string | null; path: string | null }) => `${nodeId}\n${path}`;

/** What a run would do with an item, in the same words as the classic page (codey's public/workbench-plan-runs.js). */
export function offeredText({ step, waitsFor = [], paused, note, assignedTo, pullRequests }: OfferedItem): string {
  if (note) return note === 'other_person' ? `指派给 ${assignedTo}` : NOTES[note] ?? note;
  if (step === 'done') return '已完成';
  if (step === 'skipped') return '不做了';
  if (step === 'waiting') return `等 ${waitsFor.map((id) => `#${id}`).join('、')}`;
  if (step === 'queued') return paused ? '停下了：原来的会话接着做' : '可以开始：开新会话做';
  if (step === 'closing' || step === 'reached') return '已经做到了';
  if (step === 'starting' || step === 'working') return '会话在做';
  if (pullRequests) return `已有 ${pullRequests} 个 PR：接着攻坚`;
  return '会话停下了，等你处理';
}

type DialogProps = {
  projectId: string;
  plan: DeliveryPlan;
  portalApi: PortalApiClient;
  onNotify: (message: string, failed?: boolean) => void;
  /** The plan's run changed: read it again. */
  onSaved: () => void;
  onClose: () => void;
};

/**
 * 一键全面贯彻 (codey/docs/codey-delivery-map.md §7), opened from a plan's
 * heading: which of its work items to carry out, how far, where and by which
 * agent. The classic page has the same dialog; change both together.
 */
export function PlanRunDialog({ projectId, plan, portalApi, machineName, onNotify, onSaved, onClose }: DialogProps & { machineName: (nodeId: string) => string }) {
  // What the fields hold, for the request; they appear once the plan was read.
  const readRef = useRef<(() => Record<string, unknown>) | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    portalApi.projects.planRuns.options(projectId, { organization: plan.organization, root: plan.root.id }).then(
      (value) => { if (current) setOffer(value as unknown as Offer); },
      (reason: unknown) => { if (current) setError(errorMessage(reason)); },
    );
    return () => { current = false; };
  }, [plan.organization, plan.root.id, portalApi, projectId]);
  const running = offer?.run?.status === 'running';
  const verb = running ? '修改' : offer?.run?.status === 'stopped' ? '继续' : '';
  const submit = async () => {
    if (!readRef.current) throw new Error(error || '还在读取，请稍候');
    await portalApi.projects.planRuns.save(projectId, { organization: plan.organization, root: plan.root.id, ...readRef.current() });
    if (!running) onNotify('全面贯彻开始了，一两分钟内会开出第一批会话');
    onSaved();
  };
  return (
    <FormDialog title={`${verb}全面贯彻：${plan.root.title}`} submitLabel={running ? '保存' : verb || '开始全面贯彻'} onSubmit={submit} onClose={onClose}>
      <p className="text-xs leading-relaxed text-muted-foreground">
        照流程图从左到右做：每一项开一个会话去实现、开 PR，PR 持续攻坚到合并，再深化落实；前一项做到了，等它的才开始。{!running && '确认后马上开始，随时可以停。'}
      </p>
      {offer ? <PlanRunFields projectId={projectId} portalApi={portalApi} machineName={machineName} offer={offer} readRef={readRef} />
        : error ? <p role="alert" className="text-xs text-destructive">{error}</p> : (
          <p className="flex items-center gap-2 py-4 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" />正在读取最新的工单和 PR…</p>
        )}
    </FormDialog>
  );
}

type PlanRunFieldsProps = Pick<DialogProps, 'projectId' | 'portalApi'> & {
  machineName: (nodeId: string) => string;
  offer: Offer;
  /** Set to what reads the fields; it throws when something is missing. */
  readRef: MutableRefObject<(() => Record<string, unknown>) | null>;
};

function PlanRunFields({ projectId, portalApi, machineName, offer, readRef }: PlanRunFieldsProps) {
  const { choice, items, places } = offer;
  const [chosen, setChosen] = useState<ReadonlySet<number>>(() => new Set(items.filter((item) => item.checked && item.selectable).map((item) => item.id)));
  const [goal, setGoal] = useState(choice.goal);
  const [advance, setAdvance] = useState(choice.advance);
  const [parallel, setParallel] = useState(String(choice.maxParallel));
  const [updateItems, setUpdateItems] = useState(choice.updateItems);
  const [workspace, setWorkspace] = useState(() => placeKey(choice.nodeId ? choice : places[0] ?? { nodeId: null, path: null }));
  const [provider, setProvider] = useState(choice.provider);
  // Null follows the default of what is chosen above it.
  const [model, setModel] = useState(choice.model);
  const [effort, setEffort] = useState<string | null>(choice.effort);
  const [permission, setPermission] = useState<string | null>(choice.permission);
  const [note, setNote] = useState(choice.note);

  const place = places.find((entry) => placeKey(entry) === workspace);
  const { options, error, loading } = useStartOptions(useStartOptionsReader(portalApi, projectId), place?.nodeId ?? '');
  const agent = options?.agents?.[provider] ?? null;
  const modelEntry = agent?.models.find((entry) => entry.value === (model || agent.defaultModel));
  const effortValue = effort ?? preferredEffort(modelEntry?.efforts);
  const permissionValue = permission ?? (agent?.permissionModes?.includes('bypassPermissions') ? 'bypassPermissions' : '');
  const problem = error ? `读不到这台机器的选项：${error}` : options && !options.startable ? options.error ?? '这台机器不能开工' : '';

  const resetAgent = () => {
    setModel('');
    setEffort(null);
    setPermission(null);
  };
  useEffect(() => {
    readRef.current = () => {
      if (chosen.size === 0) throw new Error('请至少选一项');
      if (!place) throw new Error('项目还没有目录，请先在设置里添加');
      if (!options?.startable) throw new Error(problem || '正在读取这台机器的选项，请稍候');
      return {
        items: items.filter((item) => chosen.has(item.id)).map((item) => item.id), goal, advance: goal === 'rollout' ? advance : 'merge', maxParallel: Number(parallel), updateItems,
        nodeId: place.nodeId, path: place.path, provider, note: note.trim(), ...(agent ? { model, effort: effortValue, permission: permissionValue } : {}),
      };
    };
  });

  return (
    <>
      <fieldset>
        <legend className="mb-1 text-xs text-muted-foreground">做哪些（已选 {chosen.size} 项）</legend>
        <div className="max-h-72 space-y-0.5 overflow-y-auto rounded-md border border-border p-1.5">
          {items.map((item) => (
            <label key={item.id} className="flex items-start gap-2 rounded px-1.5 py-1 hover:bg-accent/50">
              <input
                type="checkbox"
                className="mt-0.5 size-4 shrink-0 accent-primary"
                checked={chosen.has(item.id)}
                disabled={!item.selectable}
                onChange={(event) => setChosen((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })}
              />
              <span className="min-w-0 break-words">
                #{item.id} {item.title}
                <span className="block text-[11px] text-muted-foreground">{offeredText(item)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <SelectField id="plan-run-goal" label="每个 PR 做到哪一步" value={goal} options={GOALS} onChange={(value) => setGoal(value as Choice['goal'])} />
      {goal === 'rollout' && <SelectField id="plan-run-advance" label="后一项什么时候开始" value={advance} options={ADVANCES} onChange={(value) => setAdvance(value as Choice['advance'])} />}
      <SelectField id="plan-run-parallel" label="同时做几个会话" value={parallel} options={PARALLEL} onChange={setParallel} />
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={updateItems} onChange={(event) => setUpdateItems(event.target.checked)} />
        <span>更新工单状态：开始时改成进行中，做完后关闭并写一条评论（根工单不关）</span>
      </label>
      {places.length > 0 ? (
        <SelectField
          id="plan-run-place"
          label="在哪里做"
          value={workspace}
          options={places.map((entry): SelectOption => [placeKey(entry), `${machineName(entry.nodeId)} · ${entry.path} · ${entry.task ? '每项一个任务目录' : '每项一个新 worktree'}`])}
          onChange={(value) => {
            setWorkspace(value);
            if (value.split('\n')[0] !== place?.nodeId) resetAgent();
          }}
        />
      ) : <p role="alert" className="text-xs text-destructive">项目还没有目录，请先在设置里添加。</p>}
      <MachineNote text={loading && place ? `正在读取 ${machineName(place.nodeId)} 的选项…` : problem} error={Boolean(problem)} />
      <SelectField
        id="plan-run-provider"
        label="Agent"
        value={provider}
        options={Object.entries(AGENT_LABELS)}
        onChange={(value) => {
          setProvider(value);
          resetAgent();
        }}
      />
      {agent && (
        <>
          <AgentFields
            id="plan-run"
            model={{
              value: model,
              options: withSaved(modelOptions(agent), model),
              onChange: (value) => {
                setModel(value);
                setEffort(null);
              },
            }}
            effort={{ value: effortValue, options: withSaved(effortOptions(modelEntry), effortValue), onChange: setEffort }}
            permission={{ value: permissionValue, options: withSaved(permissionOptions(agent), permissionValue), onChange: setPermission }}
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">会话没有人守着：需要逐条确认的权限会让它停下来等你。</p>
        </>
      )}
      <Field label="补充说明" htmlFor="plan-run-note">
        <textarea id="plan-run-note" rows={3} maxLength={3000} value={note} placeholder="可选：每个会话都会看到的补充说明" onChange={(event) => setNote(event.target.value)} className={textareaClass} />
      </Field>
    </>
  );
}

/** Stops a plan's run, by default with everything it has going. */
export function StopPlanRunDialog({ projectId, plan, portalApi, onNotify, onSaved, onClose }: DialogProps) {
  const [work, setWork] = useState(true);
  const submit = async () => {
    if (!plan.run) return;
    const answer = await portalApi.projects.planRuns.stop(projectId, plan.run.id, { work });
    const problems = (answer.run as { problems?: Array<{ item?: number; error: string }> } | undefined)?.problems ?? [];
    onNotify(problems.length > 0
      ? `已停止，但有 ${problems.length} 处没有停下：${problems.map(({ item, error }) => (item ? `#${item} ${error}` : error)).join('；')}`
      : '全面贯彻已停止', problems.length > 0);
    onSaved();
  };
  return (
    <FormDialog title={`停止全面贯彻：${plan.root.title}`} submitLabel="停止" onSubmit={submit} onClose={onClose}>
      <p className="text-xs leading-relaxed text-muted-foreground">不再开始新的项，也不再改工单。之后可以从停下的地方继续。</p>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={work} onChange={(event) => setWork(event.target.checked)} />
        <span>正在做的会话，和它开始的持续攻坚、深化落实也停下</span>
      </label>
    </FormDialog>
  );
}
