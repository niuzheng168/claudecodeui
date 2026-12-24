import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { usePlanDraft } from '@/modules/delivery-map/hooks/usePlanDraft';
import type { PlanRunApi } from '@/modules/delivery-map/hooks/usePlanRunApi';
import { portalWords, type DeliveryPlan } from '@/modules/delivery-map/utils/deliveryPlans';
import {
  readPlanRunMachine, readPlanRunOffer,
  type OfferedPlanItem, type PlanHow, type PlanRunMachine, type PlanRunOffer, type PlanSession, type PlanUntil,
} from '@/modules/delivery-map/utils/planRunOffer';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn, startsCopilotNatively } from '@/shared/utils';

const FIELD = 'w-full rounded-md border border-input bg-background text-sm shadow-sm outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50';
const LINK = 'rounded-sm font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50';
const PROVIDERS: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', antigravity: 'Google Antigravity', copilot: 'GitHub Copilot' };
const PARALLEL = [1, 2, 3, 4, 5];
/** Modes that go through a turn without the user, who is not there to answer. */
const UNATTENDED = new Set(['bypassPermissions', 'auto']);

export type PlanRunDialogProps = {
  projectId: string;
  plan: Pick<DeliveryPlan, 'organization' | 'root' | 'run'>;
  /** The session whose page this is; none on the project page. */
  session: PlanSession | null;
  api: PlanRunApi;
  machineName?: (nodeId: string) => string;
  onNotify?: (message: string, failed?: boolean) => void;
  /** The plan's run changed: read it again. */
  onSaved: () => void;
  onClose: () => void;
};

type FrameProps = {
  title: string;
  submitLabel: string;
  /** Keeps it from being sent while something is still coming in. */
  waiting?: boolean;
  /** Throws to keep the dialog open with the message in it. */
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
};

/** A form that is sent once; a click beside it does not throw away what was typed. */
function PlanRunFrame({ title, submitLabel, waiting = false, onSubmit, onClose, children }: FrameProps) {
  const { t } = useTranslation();
  // Keeps the buttons off while the answer is on its way.
  const [busy, setBusy] = useState(false);
  // Why it could not be sent.
  const [error, setError] = useState('');
  const beside = useRef(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const submit = async () => {
    if (busy || waiting) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit();
      if (open.current) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => {
      if (!next && !beside.current) onClose();
      beside.current = false;
    }}>
      <DialogContent
        aria-label={title}
        className="flex max-h-dvh max-w-2xl flex-col overflow-hidden max-sm:rounded-none max-sm:border-x-0 sm:max-h-[88dvh]"
        onPointerDownOutside={() => { beside.current = true; }}
      >
        <form className="flex min-h-0 flex-col text-sm" noValidate onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}>
          <DialogTitle className="not-sr-only break-words px-5 pb-3 pt-5 text-base font-semibold text-foreground">{title}</DialogTitle>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-4">{children}</div>
          {error && <p className="break-words border-t border-border px-5 pt-3 text-xs text-destructive" role="alert">{error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>{t('buttons.cancel')}</Button>
            <Button type="submit" size="sm" disabled={busy || waiting}>
              {(busy || waiting) && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
              {submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Select({ id, label, value, options, onChange }: {
  id: string; label: string; value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <label className="block text-xs text-muted-foreground" htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={cn(FIELD, 'h-9 pl-2 pr-8')}>
        {options.map(([option, name]) => <option key={option} value={option}>{name}</option>)}
      </select>
    </div>
  );
}

const reasonOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));

/**
 * 一键全面贯彻 (codey/docs/codey-delivery-map.md §7), opened from a plan on a
 * session's page, in its chat and, by workbench-shell, on the project page:
 * which work items to carry out, and how each is done. The session the plan was made in fills the rest in:
 * how each item is best done, how far its PRs go and the note for the sessions
 * that do them; they run beside it, with its agent. The classic project page
 * has the same dialog (codey's public/workbench-plan-runs.js): change both.
 */
export function PlanRunDialog({ projectId, plan, session, api, machineName = (nodeId) => nodeId, onNotify, onSaved, onClose }: PlanRunDialogProps) {
  const { t } = useTranslation();
  // What the Portal offers, once it read the work items and PRs anew.
  const [offer, setOffer] = useState<PlanRunOffer | null>(null);
  // Why it could not.
  const [error, setError] = useState('');
  // What is still on its way to the fields, which must be there before it can start.
  const [waiting, setWaiting] = useState(false);
  // What the fields hold, for the request; it throws when something is missing.
  const read = useRef<(() => Record<string, unknown>) | null>(null);
  const { organization, root } = plan;
  useEffect(() => {
    let current = true;
    api.options(projectId, { organization, root: root.id, ...(session ? { node: session.nodeId, session: session.sessionId } : {}) }).then(
      (value) => { if (current) setOffer(readPlanRunOffer(value)); },
      (reason: unknown) => { if (current) setError(reasonOf(reason)); },
    );
    return () => { current = false; };
  }, [api, organization, projectId, root.id, session]);
  const status = offer?.run?.status ?? plan.run?.status;
  const kind = status === 'running' ? 'change' : status === 'stopped' ? 'resume' : 'start';
  const submit = async () => {
    if (!read.current) throw new Error(error || t('deliveryMap.run.dialog.stillReading'));
    await api.save(projectId, { organization, root: root.id, ...read.current() });
    if (kind !== 'change') onNotify?.(t('deliveryMap.run.dialog.started'));
    onSaved();
  };
  return (
    <PlanRunFrame
      title={t(`deliveryMap.run.dialog.title.${kind}`, { title: root.title })}
      submitLabel={waiting ? t('deliveryMap.run.dialog.waiting') : t(`deliveryMap.run.dialog.submit.${kind}`)}
      waiting={waiting || (!offer && !error)}
      onSubmit={submit}
      onClose={onClose}
    >
      <p className="text-xs leading-relaxed text-muted-foreground">{t('deliveryMap.run.dialog.hint')}{kind !== 'change' && ` ${t('deliveryMap.run.dialog.confirmHint')}`}</p>
      {offer ? <PlanRunFields projectId={projectId} plan={plan} session={session} api={api} machineName={machineName} offer={offer} read={read} onWaiting={setWaiting} />
        : error ? <p role="alert" className="text-xs text-destructive">{error}</p> : (
          <p className="flex items-center gap-2 py-4 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{t('deliveryMap.run.dialog.reading')}</p>
        )}
    </PlanRunFrame>
  );
}

type FieldsProps = Pick<PlanRunDialogProps, 'projectId' | 'plan' | 'session' | 'api'> & {
  machineName: (nodeId: string) => string;
  offer: PlanRunOffer;
  read: { current: (() => Record<string, unknown>) | null };
  onWaiting: (waiting: boolean) => void;
};

function PlanRunFields({ projectId, plan, session, api, machineName, offer, read, onWaiting }: FieldsProps) {
  const { t, i18n } = useTranslation();
  const { choice, items, places, addedHows } = offer;
  // The ticked items.
  const [chosen, setChosen] = useState<ReadonlySet<number>>(() => new Set(items.filter((item) => item.checked && item.selectable).map((item) => item.id)));
  // How the user has an item done, over what the session filled in.
  const [picked, setPicked] = useState<Record<number, PlanHow>>({});
  // The note as typed; null while it is what the session wrote, or the run had.
  const [typed, setTyped] = useState<string | null>(null);
  // How many sessions are at work here at a time.
  const [parallel, setParallel] = useState(choice.maxParallel);
  // Whether the work items' states follow the work.
  const [updateItems, setUpdateItems] = useState(choice.updateItems);
  // Where the sessions run, which only the project page may have to ask.
  const [place, setPlace] = useState(() => places.find((entry) => entry.nodeId === choice.nodeId && entry.path === choice.path) ?? places[0] ?? null);
  // The agent of the sessions; null follows what this one, or the last run, had.
  const [agentChoice, setAgentChoice] = useState<{ provider: string; model?: string; effort?: string; permission?: string } | null>(null);
  // Whether its fields are open; one line says what it is otherwise.
  const [agentOpen, setAgentOpen] = useState(false);

  // A run that is not through yet has its settings; anew, the session fills them in.
  const settled = offer.run !== null && offer.run.status !== 'done';
  const { draft, start: startDraft, skip } = usePlanDraft({ api, projectId, plan: { organization: plan.organization, root: plan.root.id }, session: choice.session });
  const drafting = draft?.state === 'running';
  const filled = draft?.state === 'done' ? draft : null;
  const asking = useRef(false);
  useEffect(() => {
    if (settled || asking.current) return;
    asking.current = true;
    void startDraft();
  }, [settled, startDraft]);
  useEffect(() => { onWaiting(drafting); }, [drafting, onWaiting]);

  const howOf = (id: number): PlanHow => picked[id] ?? filled?.how[id] ?? choice.how[id] ?? 'local';
  const untilOf = (id: number): PlanUntil | undefined => filled?.until[id] ?? choice.until[id];
  const note = typed ?? filled?.note ?? (drafting ? '' : choice.note);

  // The agents of the machine, with the one it was asked about.
  const [machine, setMachine] = useState<{ nodeId: string; value: PlanRunMachine } | null>(null);
  const nodeId = place?.nodeId ?? '';
  useEffect(() => {
    if (!nodeId) return undefined;
    let current = true;
    api.machine(projectId, nodeId).then(
      (value) => { if (current) setMachine({ nodeId, value: readPlanRunMachine(value) }); },
      (reason: unknown) => { if (current) setMachine({ nodeId, value: { name: '', startable: false, error: t('deliveryMap.run.dialog.machineFailed', { reason: reasonOf(reason) }), agents: null } }); },
    );
    return () => { current = false; };
  }, [api, nodeId, projectId, t]);
  const known = machine?.nodeId === nodeId ? machine.value : null;
  const provider = agentChoice?.provider ?? choice.provider;
  const agent = known?.agents?.[provider] ?? null;
  const same = provider === choice.provider;
  // What was used before is kept while the machine still offers it.
  const offered = (values: string[] | undefined, value: string) => (value && values?.includes(value) ? value : '');
  const model = offered(agent?.models.map((entry) => entry.value), agentChoice?.model ?? (same ? choice.model : ''));
  const modelEntry = agent?.models.find((entry) => entry.value === (model || agent.defaultModel));
  const effort = offered(modelEntry?.efforts, agentChoice?.effort ?? ((same && agentChoice?.model === undefined ? choice.effort : '') || (modelEntry?.efforts.includes('xhigh') ? 'xhigh' : '')));
  const permission = offered(agent?.permissionModes, agentChoice?.permission ?? ((same ? choice.permission : '') || 'bypassPermissions'));
  const permissionText = (mode: string) => t(`deliveryMap.run.dialog.permission.${mode}`, { defaultValue: mode });
  const change = (fields: Partial<NonNullable<typeof agentChoice>>) => setAgentChoice((current) => ({ ...(current ?? { provider }), ...fields }));
  // A machine from before the native harness has Copilot at most through a generic bridge.
  const agentProblem = known?.startable && provider === 'copilot' && !startsCopilotNatively(known.agents?.copilot)
    ? t('deliveryMap.run.dialog.copilotTooOld', { machine: known.name || machineName(nodeId) }) : '';
  const problem = offer.problem || (known && !known.startable ? known.error || t('deliveryMap.run.dialog.notStartable') : '');

  const hows = [
    { id: 'local', label: t('deliveryMap.run.dialog.how.local') },
    ...addedHows.map(({ id, label }) => ({ id, label: portalWords(label, i18n.language) })),
    { id: 'operate', label: t('deliveryMap.run.dialog.how.operate') },
  ];
  const howHint = [t('deliveryMap.run.dialog.howHint.local'), ...addedHows.map(({ hint }) => portalWords(hint, i18n.language)), t('deliveryMap.run.dialog.howHint.operate')]
    .filter(Boolean).join(i18n.language.startsWith('zh') ? '' : ' ');

  const starts = items.filter((item) => chosen.has(item.id) && (item.open || item.paused));
  const here = starts.filter((item) => !addedHows.some((how) => how.away && how.id === howOf(item.id))).length;

  useEffect(() => {
    read.current = () => {
      if (chosen.size === 0) throw new Error(t('deliveryMap.run.dialog.pickOne'));
      if (!place) throw new Error(problem || t('deliveryMap.run.dialog.notStartable'));
      if (!known) throw new Error(t('deliveryMap.run.dialog.stillReading'));
      if (problem || agentProblem) throw new Error(problem || agentProblem);
      const ids = items.filter((item) => chosen.has(item.id)).map((item) => item.id);
      const untils = ids.flatMap((id) => { const until = untilOf(id); return until ? [[id, until]] : []; });
      return {
        items: ids, how: Object.fromEntries(ids.map((id) => [id, howOf(id)])), until: Object.fromEntries(untils), session: choice.session,
        maxParallel: parallel, updateItems, nodeId: place.nodeId, path: place.path, provider, note: note.trim(), ...(agent ? { model, effort, permission } : {}),
      };
    };
  });

  const itemText = (item: OfferedPlanItem) => {
    if (item.note) return t(`deliveryMap.run.dialog.note.${item.note}`, { name: item.assignedTo, defaultValue: item.note });
    if (item.step === 'waiting') return t('deliveryMap.run.dialog.item.waiting', { ids: item.waitsFor.map((id) => `#${id}`).join(', ') });
    if (item.step === 'queued') return t(`deliveryMap.run.dialog.item.${item.paused ? 'paused' : 'ready'}`);
    if (item.pullRequests > 0 && item.selectable) return t('deliveryMap.run.dialog.item.pullRequests', { count: item.pullRequests });
    return t(`deliveryMap.run.step.${item.step}`, { defaultValue: item.step });
  };
  const others = session && choice.session && (session.nodeId !== choice.session.nodeId || session.sessionId !== choice.session.sessionId);

  return (
    <>
      <fieldset>
        <legend className="mb-1 text-xs text-muted-foreground">{t('deliveryMap.run.dialog.items', { count: chosen.size })}</legend>
        <ul className="max-h-[42dvh] divide-y divide-border/60 overflow-y-auto rounded-md border border-border">
          {items.map((item) => {
            const on = chosen.has(item.id);
            const until = untilOf(item.id);
            return (
              <li key={item.id} className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                <label className="flex min-w-0 flex-1 basis-56 items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    checked={on}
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
                    <span className="block text-[11px] text-muted-foreground">
                      {[itemText(item), on && until && howOf(item.id) !== 'operate' ? t(`deliveryMap.run.dialog.until.${until}`) : ''].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </label>
                {item.open && on && (
                  <select
                    aria-label={t('deliveryMap.run.dialog.howOf', { id: item.id })}
                    value={howOf(item.id)}
                    disabled={drafting}
                    onChange={(event) => setPicked((current) => ({ ...current, [item.id]: event.target.value as PlanHow }))}
                    className={cn(FIELD, 'ml-6 h-8 w-auto shrink-0 pl-2 pr-8 text-xs sm:ml-0')}
                  >
                    {hows.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                  </select>
                )}
              </li>
            );
          })}
        </ul>
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{howHint}</p>
      </fieldset>

      <div className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <label className="text-xs text-muted-foreground" htmlFor="plan-run-note">{t('deliveryMap.run.dialog.noteLabel')}</label>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
            {drafting ? (
              <>
                <span role="status" className="inline-flex items-center gap-1.5"><Loader2 className="size-3 animate-spin" aria-hidden="true" />{t(session ? 'deliveryMap.run.dialog.drafting' : 'deliveryMap.run.dialog.draftingElsewhere')}</span>
                <button type="button" className={LINK} onClick={skip}>{t('deliveryMap.run.dialog.skip')}</button>
              </>
            ) : draft?.state === 'failed' ? <span role="alert" className="text-destructive">{t('deliveryMap.run.dialog.draftFailed', { reason: draft.error || t('deliveryMap.run.dialog.noAnswer') })}</span>
              : filled && typed === null ? <span>{t('deliveryMap.run.dialog.drafted')}</span> : null}
            {choice.session && !drafting && (
              <button type="button" className={LINK} onClick={() => {
                setTyped(null);
                setPicked({});
                void startDraft(true);
              }}>
                {t(draft || settled ? 'deliveryMap.run.dialog.redraft' : 'deliveryMap.run.dialog.draft')}
              </button>
            )}
          </span>
        </div>
        <textarea
          id="plan-run-note"
          rows={note ? 10 : 4}
          maxLength={6000}
          value={note}
          disabled={drafting}
          placeholder={t(drafting ? 'deliveryMap.run.dialog.notePending' : 'deliveryMap.run.dialog.notePlaceholder')}
          onChange={(event) => setTyped(event.target.value)}
          className={cn(FIELD, 'px-3 py-2 leading-relaxed')}
        />
      </div>

      {here > 0 && (
        <Select
          id="plan-run-parallel"
          label={t(here < starts.length ? 'deliveryMap.run.dialog.parallelHere' : 'deliveryMap.run.dialog.parallel')}
          value={String(parallel)}
          options={PARALLEL.map((count) => [String(count), t('deliveryMap.run.dialog.parallelCount', { count })] as const)}
          onChange={(value) => setParallel(Number(value))}
        />
      )}

      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={updateItems} onChange={(event) => setUpdateItems(event.target.checked)} />
        <span>{t('deliveryMap.run.dialog.updateItems')}</span>
      </label>

      {places.length > 1 && (
        <Select
          id="plan-run-place"
          label={t('deliveryMap.run.dialog.place')}
          value={place ? `${place.nodeId}\n${place.path}` : ''}
          options={places.map((entry) => [`${entry.nodeId}\n${entry.path}`, `${machineName(entry.nodeId)} · ${entry.path}`] as const)}
          onChange={(value) => {
            setPlace(places.find((entry) => `${entry.nodeId}\n${entry.path}` === value) ?? places[0]!);
            setAgentChoice(null);
          }}
        />
      )}
      {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : (
        <div className="space-y-2">
          <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            <span className="min-w-0 break-words">
              {t(others || !session ? 'deliveryMap.run.dialog.runsOn' : 'deliveryMap.run.dialog.runsHere', { machine: known?.name || machineName(nodeId) })}
              {' '}
              <span className="text-foreground">
                {known ? [PROVIDERS[provider] ?? provider, modelEntry?.label ?? '', effort || modelEntry?.defaultEffort || '', permissionText(permission || agent?.defaultPermission || 'default')].filter(Boolean).join(' · ')
                  : t('deliveryMap.run.dialog.readingMachine')}
              </span>
            </span>
            <button type="button" className={LINK} aria-expanded={agentOpen} onClick={() => setAgentOpen((open) => !open)}>{t(`deliveryMap.run.dialog.${agentOpen ? 'agentClose' : 'agentOpen'}`)}</button>
          </p>
          {agentProblem && <p role="alert" className="text-xs text-destructive">{agentProblem}</p>}
          {agentOpen && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Select
                id="plan-run-provider"
                label="Agent"
                value={provider}
                options={Object.entries(PROVIDERS).filter(([id]) => id !== 'copilot' || id === provider || startsCopilotNatively(known?.agents?.copilot))}
                onChange={(value) => setAgentChoice({ provider: value })}
              />
              {agent && (
                <>
                  <Select
                    id="plan-run-model"
                    label={t('deliveryMap.run.dialog.model')}
                    value={model}
                    options={[['', t('deliveryMap.run.dialog.byDefault', { value: agent.defaultModel })], ...agent.models.map((entry) => [entry.value, entry.label] as const)]}
                    onChange={(value) => change({ model: value, effort: undefined })}
                  />
                  <Select
                    id="plan-run-effort"
                    label="Effort"
                    value={effort}
                    options={[['', t('deliveryMap.run.dialog.byDefault', { value: modelEntry?.defaultEffort ?? '' })], ...(modelEntry?.efforts ?? []).map((entry) => [entry, entry] as const)]}
                    onChange={(value) => change({ effort: value })}
                  />
                  <Select
                    id="plan-run-permission"
                    label={t('deliveryMap.run.dialog.permissionLabel')}
                    value={permission}
                    options={[['', t('deliveryMap.run.dialog.byDefault', { value: agent.defaultPermission && permissionText(agent.defaultPermission) })], ...agent.permissionModes.map((mode) => [mode, permissionText(mode)] as const)]}
                    onChange={(value) => change({ permission: value })}
                  />
                </>
              )}
            </div>
          )}
          {agent && !agentProblem && !UNATTENDED.has(permission) && <p className="text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">{t('deliveryMap.run.dialog.attended')}</p>}
        </div>
      )}
    </>
  );
}

/** Stops a plan's run, by default with everything it has going. Used where PlanRunDialog is. */
export function StopPlanRunDialog({ projectId, plan, api, onNotify, onSaved, onClose }: PlanRunDialogProps) {
  const { t } = useTranslation();
  // Whether its sessions and drives stop too.
  const [work, setWork] = useState(true);
  const submit = async () => {
    if (!plan.run) return;
    const answer = await api.stop(projectId, plan.run.id, { work }) as { run?: { problems?: Array<{ item?: number; error: string }> } } | null;
    const problems = answer?.run?.problems ?? [];
    onNotify?.(problems.length > 0
      ? t('deliveryMap.run.stopDialog.problems', { count: problems.length, problems: problems.map(({ item, error }) => (item ? `#${item} ${error}` : error)).join('；') })
      : t('deliveryMap.run.stopped'), problems.length > 0);
    onSaved();
  };
  return (
    <PlanRunFrame title={t('deliveryMap.run.stopDialog.title', { title: plan.root.title })} submitLabel={t('deliveryMap.run.stopDialog.submit')} onSubmit={submit} onClose={onClose}>
      <p className="text-xs leading-relaxed text-muted-foreground">{t('deliveryMap.run.stopDialog.hint')}</p>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={work} onChange={(event) => setWork(event.target.checked)} />
        <span>{t('deliveryMap.run.stopDialog.work')}</span>
      </label>
    </PlanRunFrame>
  );
}
