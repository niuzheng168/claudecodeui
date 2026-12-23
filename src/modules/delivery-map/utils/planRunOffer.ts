import { readWords, type PortalWords } from '@/modules/delivery-map/utils/deliveryPlans';

/**
 * What the dialog of 一键全面贯彻 works with: the Portal's offer for a plan
 * (codey's src/workbench-plan-runs.mjs), the settings a session filled in for
 * it, and the agents its machine has.
 */

/** How an item is done: its session changes the code here (`local`), carries out what the item says (`operate`), or a way the Portal adds. */
export type PlanHow = string;
/** A way of doing items the Portal adds to those of its own (codey's src/plan-run-hows.mjs), in its words; an `away` one takes no place here. */
export type AddedPlanHow = { id: string; label: PortalWords; hint: PortalWords; away: boolean };
/** How far an item's PRs go, which its session or the plan's judges: to the merge, through the rollout, or through it before the next items start. */
export type PlanUntil = 'merge' | 'rollout' | 'deployed';
export type PlanSession = { nodeId: string; sessionId: string };

export type OfferedPlanItem = {
  id: number;
  title: string;
  step: string;
  waitsFor: number[];
  /** Goes on in the session it had. */
  paused: boolean;
  /** Nobody began it, so how it is done can be chosen. */
  open: boolean;
  /** Why it is left unticked at first. */
  note: string;
  assignedTo: string;
  pullRequests: number;
  selectable: boolean;
  checked: boolean;
};

export type PlanRunChoice = {
  how: Record<number, PlanHow>;
  until: Record<number, PlanUntil>;
  session: PlanSession | null;
  maxParallel: number;
  updateItems: boolean;
  nodeId: string;
  path: string;
  provider: string;
  model: string;
  effort: string;
  permission: string;
  note: string;
};

export type PlanRunOffer = {
  items: OfferedPlanItem[];
  places: Array<{ nodeId: string; path: string; task: boolean }>;
  choice: PlanRunChoice;
  addedHows: AddedPlanHow[];
  run: { id: string; status: string } | null;
  /** Why it cannot start at all, such as no directory of the project on the session's machine. */
  problem: string;
};

/** What a session filled in: `running` while it is at it. */
export type PlanDraft =
  | { state: 'running' }
  | { state: 'failed'; error: string }
  | { state: 'done'; note: string; how: Record<number, PlanHow>; until: Record<number, PlanUntil> };

export type PlanRunAgent = {
  models: Array<{ value: string; label: string; efforts: string[]; defaultEffort: string }>;
  defaultModel: string;
  permissionModes: string[];
  defaultPermission: string;
};
/** A machine's agents, or why no session can start there; null when it is too old to list them. */
export type PlanRunMachine = { name: string; startable: boolean; error: string; agents: Record<string, PlanRunAgent> | null };

type Json = Record<string, unknown>;
const UNTILS = ['merge', 'rollout', 'deployed'] as const;
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const byItem = <Value extends string>(value: unknown, values: readonly Value[]): Record<number, Value> => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {}).filter((entry): entry is [string, Value] => (values as readonly unknown[]).includes(entry[1])),
);

const textByItem = (value: unknown): Record<number, string> => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
);

/** Used by the dialog: the Portal's answer to `plan-runs/options`. */
export function readPlanRunOffer(value: unknown): PlanRunOffer {
  const offer = isRecord(value) ? value : {};
  const choice = isRecord(offer.choice) ? offer.choice : {};
  const session = isRecord(choice.session) && text(choice.session.nodeId) && text(choice.session.sessionId)
    ? { nodeId: text(choice.session.nodeId), sessionId: text(choice.session.sessionId) } : null;
  const run = isRecord(offer.run) && text(offer.run.id) ? { id: text(offer.run.id), status: text(offer.run.status) } : null;
  return {
    items: records(offer.items).filter((item) => Number.isSafeInteger(item.id)).map((item) => ({
      id: item.id as number, title: text(item.title), step: text(item.step), note: text(item.note), assignedTo: text(item.assignedTo),
      waitsFor: (Array.isArray(item.waitsFor) ? item.waitsFor : []).filter((id): id is number => Number.isFinite(id)),
      paused: item.paused === true, open: item.open === true, pullRequests: Number(item.pullRequests) || 0, selectable: item.selectable === true, checked: item.checked === true,
    })),
    places: records(offer.places).map((place) => ({ nodeId: text(place.nodeId), path: text(place.path), task: place.task === true })),
    choice: {
      how: textByItem(choice.how), until: byItem(choice.until, UNTILS), session,
      maxParallel: Number(choice.maxParallel) || 2, updateItems: choice.updateItems !== false, nodeId: text(choice.nodeId), path: text(choice.path),
      provider: text(choice.provider), model: text(choice.model), effort: text(choice.effort), permission: text(choice.permission), note: text(choice.note),
    },
    addedHows: records(offer.addedHows).filter((how) => text(how.id)).map((how) => ({
      id: text(how.id), label: readWords(how.label) ?? { zh: text(how.id), en: text(how.id) }, hint: readWords(how.hint) ?? { zh: '', en: '' }, away: how.away === true,
    })),
    run, problem: text(offer.problem),
  };
}

/** Used by the dialog: where a session is with filling in the settings. */
export function readPlanDraft(value: unknown): PlanDraft {
  const draft = isRecord(value) && isRecord(value.draft) ? value.draft : {};
  if (draft.state === 'running') return { state: 'running' };
  if (draft.state !== 'done') return { state: 'failed', error: text(draft.error) };
  return { state: 'done', note: text(draft.note), how: textByItem(draft.how), until: byItem(draft.until, UNTILS) };
}

/** Used by the dialog: a machine's start options. */
export function readPlanRunMachine(value: unknown): PlanRunMachine {
  const machine = isRecord(value) ? value : {};
  return {
    name: text(machine.machine), startable: machine.startable === true, error: text(machine.error),
    agents: isRecord(machine.agents) ? Object.fromEntries(Object.entries(machine.agents).filter((entry): entry is [string, Json] => isRecord(entry[1])).map(([name, agent]) => [name, {
      models: records(agent.models).map((model) => ({ value: text(model.value), label: text(model.label) || text(model.value), efforts: texts(model.efforts), defaultEffort: text(model.defaultEffort) })),
      defaultModel: text(agent.defaultModel), permissionModes: texts(agent.permissionModes), defaultPermission: text(agent.defaultPermissionMode),
    }])) : null,
  };
}
