import spawn from 'cross-spawn';

import { AppError } from '@/shared/index.js';
import type { AzureDevOpsTarget } from '@/shared/index.js';

const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const MAX_ITEMS = 1000;
const MAX_INTAKE_ITEMS = 200;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Plans per organization, and how much of each is read (codey/docs/codey-delivery-map.md §6). */
const MAX_PLANS = 20;
const MAX_PLAN_DEPTH = 6;
const MAX_PLAN_NODES = 200;
/** Items with their links come with every field, so fewer fit in one answer. */
const PLAN_BATCH = 50;
const MAX_PLAN_PRS = 20;
/** Items related to a plan's that are looked at for follow-ups, and an item's updates read at a time. */
const MAX_RELATED = 100;
const UPDATE_PAGE = 200;
const MAX_CHANGES = 20;
const IDENTITY_MS = 60 * 60_000;
const BASE_FIELDS = ['System.Id', 'System.TeamProject', 'System.Title', 'System.WorkItemType', 'System.State', 'System.AssignedTo'];
const INTAKE_FIELDS = [
  ...BASE_FIELDS, 'System.Rev', 'System.Tags', 'System.AreaPath', 'System.CreatedBy', 'System.CreatedDate', 'System.ChangedDate',
];
/** Closed in the stock processes: such an item is not received, and one awaiting the user leaves the intake. */
const CLOSED_STATES = ['Closed', 'Done', 'Removed', 'Resolved', 'Completed', 'Cut'];
type Json = Record<string, any>;

export type AzureDevOpsScope = { organization: string; project: string };
/** Items by ID, or the items a saved query returns. */
export type AzureDevOpsItemsInput = AzureDevOpsScope & ({ ids: number[] } | { queryId: string });
/** The plans of an organization: trees of work items below a root with this tag. */
export type AzureDevOpsPlansInput = {
  organization: string;
  tag: string;
  /**
   * For carrying the plans out: also who created each item (`createdBy`, `own` when this identity did, `assignedToMe`), and the follow-ups:
   * items only related to one of a plan's whose text starts with one of these markers and `ado:<organization>/<project>/<item>`.
   */
  run?: { followUps: string[] };
};
/** What others changed on an item after its update number `since`; without one, only the number of its last update. */
export type AzureDevOpsChangesInput = AzureDevOpsScope & { id: string; since: number | null };
export type AzureDevOpsUpdateInput = AzureDevOpsScope & {
  id: string;
  comment?: string;
  addTags?: string[];
  removeTags?: string[];
  /** `creator` assigns the item back to whoever opened it. */
  assignTo?: string;
  /** Moves the item to its type's state of that category (`Completed`: Closed, Done; `Removed`), unless it is closed already. */
  close?: 'completed' | 'removed';
  /** Moves an item nobody started yet to its type's first state of work (Active, Doing); any other is left as it is. */
  activate?: boolean;
  /** Puts the item below this one, unless it has a parent already. */
  parent?: number;
};
/** ADO's state categories that `close` moves an item to, and that count as closed already. */
const CLOSE_CATEGORY = { completed: 'Completed', removed: 'Removed' } as const;

function failure(message: string, statusCode = 502, code = 'ADO_REQUEST_FAILED') {
  return new AppError(message, { statusCode, code });
}

/** Never return CLI diagnostics: stdout may be a token, stderr may contain account data. */
async function localToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('az', [
      'account', 'get-access-token', '--resource', RESOURCE, '--query', 'accessToken', '--output', 'tsv', '--only-show-errors',
    ], { shell: false, windowsHide: true, timeout: 20000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0, exceeded = false;
    const unavailable = () => reject(failure('请在 main 节点以运行 Codey 的用户安装 Azure CLI，并完成 az login；需要对目标 ADO 项目的访问权限。', 503, 'ADO_AUTH_REQUIRED'));
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 32768) {
        exceeded = true;
        child.kill('SIGKILL');
        unavailable();
      } else chunks.push(chunk);
    });
    child.stderr?.resume();
    child.on('error', unavailable);
    child.on('close', code => {
      if (exceeded) return;
      const token = Buffer.concat(chunks).toString('utf8').trim();
      if (code !== 0 || !token || /\s/.test(token)) unavailable();
      else resolve(token);
    });
  });
}

function text(value: unknown, limit = 1024): string {
  if (typeof value === 'string') return value.slice(0, limit);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object' && 'displayName' in value) return text(value.displayName, limit);
  return '';
}

/** Descriptions are plain text only; the UI never inserts upstream HTML into the DOM. */
function description(html: unknown, limit = 32000): string {
  return text(html, 128000)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, entity => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ', '&#39;': "'",
    })[entity] ?? entity)
    .replace(/\n{3,}/g, '\n\n')
    .trim().slice(0, limit);
}

function tags(value: unknown): string[] {
  return text(value, 4000).split(';').map(tag => tag.trim()).filter(Boolean).slice(0, 64);
}

/** A comment is plain text: escaped, with line breaks kept. */
function commentHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
    .replace(/\r?\n/g, '<br>');
}

function itemUrl(scope: AzureDevOpsScope, project: string, id: unknown) {
  return `https://dev.azure.com/${encodeURIComponent(scope.organization)}/${encodeURIComponent(project || scope.project)}/_workitems/edit/${id}`;
}

function itemView(raw: Json, target: AzureDevOpsTarget, columns: { referenceName: string }[], detail = false) {
  const fields: Json = raw.fields ?? {};
  const project = text(fields['System.TeamProject'], 128) || target.project;
  return {
    id: raw.id, title: text(fields['System.Title']), type: text(fields['System.WorkItemType'], 100),
    state: text(fields['System.State'], 100), assignedTo: text(fields['System.AssignedTo'], 200), project,
    url: itemUrl(target, project, raw.id),
    values: Object.fromEntries(columns.map(column => [column.referenceName, text(fields[column.referenceName])])),
    ...(detail ? { description: description(fields['System.Description']) } : {}),
  };
}

function validId(id: unknown): id is number {
  return Number.isInteger(id) && Number(id) > 0 && Number(id) <= 2147483647;
}

function intakeView(raw: Json, scope: AzureDevOpsScope) {
  const fields: Json = raw.fields ?? {};
  const state = text(fields['System.State'], 100);
  return {
    id: raw.id, rev: Number(raw.rev ?? fields['System.Rev']) || 0, project: text(fields['System.TeamProject'], 128),
    title: text(fields['System.Title'], 500), type: text(fields['System.WorkItemType'], 100), state, closed: CLOSED_STATES.includes(state),
    tags: tags(fields['System.Tags']), areaPath: text(fields['System.AreaPath'], 400),
    createdBy: text(fields['System.CreatedBy'], 200), assignedTo: text(fields['System.AssignedTo'], 200),
    createdAt: text(fields['System.CreatedDate'], 64), changedAt: text(fields['System.ChangedDate'], 64),
    url: itemUrl(scope, text(fields['System.TeamProject'], 128), raw.id),
  };
}

const PR_ARTIFACT = /^vstfs:\/\/\/Git\/PullRequestId\/([a-f0-9-]{36})(?:%2F|\/)([a-f0-9-]{36})(?:%2F|\/)(\d{1,10})$/i;
const PR_LINK = /^https:\/\/(?:github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|(?:dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)\/[^\s?#]+\/pullrequest\/\d+)/i;

const linkedItems = (relations: Json[], rel: string): number[] => [...new Set(relations.filter(entry => entry?.rel === rel)
  .map(entry => Number(/\/workItems\/(\d+)$/i.exec(text(entry.url))?.[1])).filter(validId))];

/** This node's sign-in, as Azure DevOps names it. */
type Identity = { id: string; name: string };
/** What reading plans for a run adds to their items. */
type RunReading = { me: Identity | null; followUps: string[] };

const isMe = (who: unknown, me: Identity | null): boolean => {
  const { id, uniqueName } = (who ?? {}) as Json;
  return me !== null && ((Boolean(me.id) && text(id) === me.id) || (Boolean(me.name) && text(uniqueName, 256).toLowerCase() === me.name));
};

/** The item a follow-up says it came from: `<marker> ado:<organization>/<project>/<item>` at the start of its text. */
function followUpOf(raw: Json, organization: string, markers: string[]): number | null {
  const start = text(raw.fields?.['System.Description'], 600).replace(/<[^>]*>/g, ' ').replace(/&#47;/g, '/');
  for (const marker of markers) {
    const found = new RegExp(`(?:^|[\\s(])${marker.replace(/[.\\]/g, '\\$&')} ado:([^/\\s]+)/([^/]+)/(\\d{1,10})(?!\\d)`).exec(start);
    if (found && found[1].toLowerCase() === organization.toLowerCase() && validId(Number(found[3]))) return Number(found[3]);
  }
  return null;
}

/** An item of a plan: what it waits for (`after`), and the pull requests it links as development links or plain ones. */
function planView(raw: Json, organization: string, run: RunReading | null) {
  const { rev: _rev, areaPath: _areaPath, createdBy, createdAt: _createdAt, closed: _closed, ...view } = intakeView(raw, { organization, project: '' });
  const relations: Json[] = Array.isArray(raw.relations) ? raw.relations : [];
  const pullRequests = new Set<string>();
  for (const entry of relations) {
    const url = text(entry?.url, 2048);
    const artifact = entry?.rel === 'ArtifactLink' ? PR_ARTIFACT.exec(url) : null;
    if (artifact) pullRequests.add(`https://dev.azure.com/${encodeURIComponent(organization)}/${artifact[1]}/_git/${artifact[2]}/pullrequest/${artifact[3]}`);
    const link = entry?.rel === 'Hyperlink' ? PR_LINK.exec(url) : null;
    if (link) pullRequests.add(link[0]);
  }
  const source = run ? followUpOf(raw, organization, run.followUps) : null;
  return {
    view: {
      ...view, after: linkedItems(relations, 'System.LinkTypes.Dependency-Reverse'), pullRequests: [...pullRequests].slice(0, MAX_PLAN_PRS),
      ...(run ? { createdBy, own: isMe(raw.fields?.['System.CreatedBy'], run.me), assignedToMe: isMe(raw.fields?.['System.AssignedTo'], run.me), ...(source ? { source } : {}) } : {}),
    },
    children: linkedItems(relations, 'System.LinkTypes.Hierarchy-Forward'),
    related: run?.followUps.length ? linkedItems(relations, 'System.LinkTypes.Related') : [],
  };
}

type PlanItem = ReturnType<typeof planView>['view'];
/** `mine`: the root is assigned to this identity, not just an item right below it. `outside`: what the plan waits for elsewhere. */
type Plan = { root: PlanItem; mine: boolean; nodes: (PlanItem & { parent: number })[]; outside: { id: number; title: string; state: string; url: string }[]; truncated: boolean;
  /** Open follow-ups of its items that are not below its root, when asked for. */
  followUps?: PlanItem[] };

/** `organization`: an API of the organization itself, not of work items. */
type Request = (suffix: string, options?: { method?: string; body?: unknown; patch?: boolean; apiVersion?: string; organization?: boolean }) => Promise<Json>;

/**
 * Owner-only Azure DevOps access through this node's `az login`. Reads queries
 * and items; writes only comments, tags, the assignee, a missing parent and a working or
 * closing state of one item at a time.
 */
export class AzureDevOpsService {
  private active = 0;
  private readonly identities = new Map<string, { at: number; me: Identity }>();
  constructor(private readonly options: { fetch?: typeof fetch; token?: () => Promise<string>; clock?: () => number } = {}) {}

  /** Without a project, `request` reaches the organization as a whole. */
  private async session<T>(scope: { organization: string; project?: string }, work: (request: Request) => Promise<T>): Promise<T> {
    if (this.active >= 4) throw failure('正在执行其他 ADO 查询，请稍后重试', 429, 'ADO_BUSY');
    this.active++;
    const signal = AbortSignal.timeout(60000);
    try {
      const token = await (this.options.token ?? localToken)();
      const home = `https://dev.azure.com/${encodeURIComponent(scope.organization)}/`;
      const base = `${home}${scope.project ? `${encodeURIComponent(scope.project)}/` : ''}_apis/wit/`;
      const request: Request = async (suffix, { method, body, patch = false, apiVersion = '7.1', organization = false } = {}) => {
        const response = await (this.options.fetch ?? fetch)(`${organization ? `${home}_apis/` : base}${suffix}${suffix.includes('?') ? '&' : '?'}api-version=${apiVersion}`, {
          method: method ?? (body ? 'POST' : 'GET'), redirect: 'error', signal,
          headers: {
            authorization: `Bearer ${token}`, accept: 'application/json',
            ...(body ? { 'content-type': patch ? 'application/json-patch+json' : 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          await response.body?.cancel();
          if ([401, 403].includes(response.status)) throw failure('当前 main 节点的 Azure 身份无权读取或修改此查询或工单，请检查 az login 和 ADO 权限。', 403, 'ADO_FORBIDDEN');
          if (response.status === 404) throw failure('查询或工单不存在，或当前 Azure 身份无权查看。', 404, 'ADO_NOT_FOUND');
          if (response.status === 429) throw failure('ADO 请求过于频繁，请稍后重试。', 429, 'ADO_RATE_LIMIT');
          if (patch && [409, 412].includes(response.status)) throw failure('工单刚被别人修改过，请刷新后重试。', 409, 'ADO_CONFLICT');
          if (patch && response.status === 400) throw failure('ADO 拒绝了这次修改，可能是指派的用户无效，或工单不允许修改这些字段、改成这个状态。', 400, 'ADO_UPDATE_INVALID');
          if (response.status === 400) throw failure('ADO 无法执行此查询；请检查查询条件和需要团队上下文的宏。', 400, 'ADO_QUERY_INVALID');
          throw failure('Azure DevOps 暂时不可用，请稍后重试。');
        }
        if (!response.headers.get('content-type')?.includes('application/json') || !response.body) {
          await response.body?.cancel();
          throw failure('ADO 没有返回有效数据，请检查 main 节点的 Azure 登录状态。');
        }
        const reader = response.body.getReader(), chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.length;
            if (bytes > MAX_RESPONSE_BYTES) throw failure('ADO 返回内容过大，请缩小查询范围。', 400, 'ADO_RESULT_TOO_LARGE');
            chunks.push(chunk.value);
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      };
      return await work(request);
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Fetch errors can include URLs, CLI errors can contain tokens: expose neither.
      throw failure('ADO 读取失败或超时，请检查主节点网络和 Azure 登录后重试。');
    } finally { this.active--; }
  }

  private now() { return (this.options.clock ?? Date.now)(); }
  private fetchedAt() { return new Date(this.now()).toISOString(); }

  /** Who this node is in the organization; null when it does not say, and then nothing counts as its own. */
  private async identity(organization: string, request: Request): Promise<Identity | null> {
    const key = organization.toLowerCase(), known = this.identities.get(key);
    if (known && this.now() - known.at < IDENTITY_MS) return known.me;
    try {
      const { authenticatedUser: user } = await request('connectionData', { apiVersion: '7.1-preview.1', organization: true });
      const me = { id: text(user?.id, 64), name: text(user?.properties?.Account?.$value, 256).toLowerCase() };
      if (!me.id && !me.name) return null;
      this.identities.set(key, { at: this.now(), me });
      return me;
    } catch { return null; }
  }

  async read(target: AzureDevOpsTarget) {
    return this.session(target, async request => {
      if (target.kind === 'item') {
        const item = itemView(await request(`workitems/${target.id}`), target, [], true);
        return { contract: 1, title: item.title, queryType: 'item', items: [item], columns: [], relations: [], missingIds: [], truncated: false, fetchedAt: this.fetchedAt() };
      }
      const metadata = await request(`queries/${target.id}`);
      if (metadata.isFolder) throw failure('请选择具体的已保存查询，不是查询文件夹。', 400, 'ADO_QUERY_INVALID');
      const result = await request(`wiql/${target.id}?$top=${MAX_ITEMS + 1}`);
      const columns: { referenceName: string; name: string }[] = (result.columns ?? [])
        .filter((column: Json) => typeof column.referenceName === 'string' && /^[A-Za-z0-9_.-]{1,200}$/.test(column.referenceName))
        .slice(0, 32).map((column: Json) => ({ referenceName: column.referenceName, name: text(column.name, 120) }));
      const ids = new Set<number>();
      const relations: { sourceId: number | null; targetId: number; rel: string }[] = [];
      for (const reference of result.workItems ?? []) if (validId(reference.id)) ids.add(reference.id);
      for (const relation of result.workItemRelations ?? []) {
        const sourceId = validId(relation.source?.id) ? relation.source.id : null;
        const targetId = relation.target?.id;
        if (sourceId) ids.add(sourceId);
        if (validId(targetId)) {
          ids.add(targetId);
          relations.push({ sourceId, targetId, rel: text(relation.rel, 120) });
        }
      }
      const selected = [...ids].slice(0, MAX_ITEMS), selectedSet = new Set(selected);
      const fields = [...new Set([...BASE_FIELDS, ...columns.map(column => column.referenceName)])];
      const items = [];
      for (let offset = 0; offset < selected.length; offset += 200) {
        // This POST is the read-only batch API. ADO limits each batch to 200 IDs.
        const batch = await request('workitemsbatch', { body: {
          ids: selected.slice(offset, offset + 200), fields, errorPolicy: 'Omit',
          ...(typeof result.asOf === 'string' ? { asOf: result.asOf } : {}),
        } });
        // `Omit` leaves a null in place of an item that is gone or hidden.
        for (const raw of batch.value ?? []) if (selectedSet.has(raw?.id)) items.push(itemView(raw, target, columns));
      }
      const byId = new Map(items.map(item => [item.id, item]));
      return {
        contract: 1, title: text(metadata.name) || `Query ${target.id}`, queryType: text(result.queryType, 32),
        columns, items: selected.filter(id => byId.has(id)).map(id => byId.get(id)!),
        relations: relations.filter(edge => selectedSet.has(edge.targetId) && (!edge.sourceId || selectedSet.has(edge.sourceId))),
        missingIds: selected.filter(id => !byId.has(id)),
        truncated: ids.size > MAX_ITEMS || (result.workItems?.length ?? 0) > MAX_ITEMS ||
          (result.workItemRelations?.length ?? 0) > MAX_ITEMS,
        fetchedAt: this.fetchedAt(), asOf: text(result.asOf, 64),
      };
    });
  }

  /**
   * Metadata of received items (codey/docs/codey-ado-intake.md §4): up to 200
   * by ID, or the first 200 a saved query returns. No text, so it is cheap to poll.
   */
  async items(input: AzureDevOpsItemsInput) {
    return this.session(input, async request => {
      let ids: number[], truncated = false, asOf: unknown;
      if ('queryId' in input) {
        const result = await request(`wiql/${input.queryId}?$top=${MAX_INTAKE_ITEMS + 1}`);
        const found = new Set<number>();
        for (const reference of result.workItems ?? []) if (validId(reference.id)) found.add(reference.id);
        for (const relation of result.workItemRelations ?? []) {
          for (const end of [relation.source, relation.target]) if (validId(end?.id)) found.add(end.id);
        }
        ids = [...found].slice(0, MAX_INTAKE_ITEMS);
        truncated = found.size > MAX_INTAKE_ITEMS || (result.workItems?.length ?? 0) > MAX_INTAKE_ITEMS ||
          (result.workItemRelations?.length ?? 0) > MAX_INTAKE_ITEMS;
        asOf = result.asOf;
      } else ids = input.ids.slice(0, MAX_INTAKE_ITEMS);
      const items = ids.length ? ((await request('workitemsbatch', { body: {
        ids, fields: INTAKE_FIELDS, errorPolicy: 'Omit', ...(typeof asOf === 'string' ? { asOf } : {}),
      } })).value ?? []).filter((raw: Json) => ids.includes(raw?.id)).map((raw: Json) => intakeView(raw, input)) : [];
      const found = new Set(items.map((item: { id: number }) => item.id));
      return { contract: 1, items, missingIds: ids.filter(id => !found.has(id)), truncated, fetchedAt: this.fetchedAt() };
    });
  }

  /** One item with its text and newest comments, as plain text, for triage and for the session that works on it. */
  async item(input: AzureDevOpsScope & { id: string }) {
    return this.session(input, async request => {
      const raw = await request(`workitems/${input.id}`);
      let comments: { author: string; at: string; text: string }[] = [];
      try {
        const page = await request(`workItems/${input.id}/comments?$top=5&order=desc`, { apiVersion: '7.1-preview.4' });
        comments = (page.comments ?? []).slice(0, 5).map((comment: Json) => ({
          author: text(comment.createdBy, 200), at: text(comment.createdDate, 64), text: description(comment.text, 2000),
        })).filter((comment: { text: string }) => comment.text);
      } catch (error) {
        // Comments help but are optional; an account without them still triages.
        if (!(error instanceof AppError) || error.code === 'ADO_BUSY') throw error;
      }
      const fields: Json = raw.fields ?? {};
      return {
        contract: 1,
        item: {
          ...intakeView(raw, input),
          description: description(fields['System.Description'], 16000),
          reproSteps: description(fields['Microsoft.VSTS.TCM.ReproSteps'], 8000),
          comments,
        },
      };
    });
  }

  /**
   * The open plans that are this identity's: roots with the tag that are
   * assigned to it, or have an item right below them that is; each with the
   * tree below, down to six levels and 200 items. With `run`, also what
   * carrying one out has to know (`AzureDevOpsPlansInput`).
   */
  async plans(input: AzureDevOpsPlansInput) {
    return this.session(input, async request => {
      const run: RunReading | null = input.run ? { me: await this.identity(input.organization, request), followUps: input.run.followUps } : null;
      const closed = CLOSED_STATES.map(state => `'${state}'`).join(', ');
      const root = (alias: string) => `${alias}[System.Tags] CONTAINS '${input.tag}' AND ${alias}[System.State] NOT IN (${closed})`;
      const query = (where: string) => request('wiql?$top=200', { body: { query: `SELECT [System.Id] FROM ${where}` } });
      const [own, contributed] = await Promise.all([
        query(`WorkItems WHERE ${root('')} AND [System.AssignedTo] = @Me ORDER BY [System.ChangedDate] DESC`),
        query(`WorkItemLinks WHERE ${root('[Source].')} AND [System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward'`
          + ' AND [Target].[System.AssignedTo] = @Me MODE (MustContain)'),
      ]);
      const mine = new Set<number>((own.workItems ?? []).map((item: Json) => item?.id).filter(validId));
      const found = new Set(mine);
      for (const relation of contributed.workItemRelations ?? []) if (!relation?.source && validId(relation?.target?.id)) found.add(relation.target.id);

      const read = async (ids: number[]) => {
        const items = new Map<number, ReturnType<typeof planView>>();
        for (let offset = 0; offset < ids.length; offset += PLAN_BATCH) {
          const batch = await request('workitemsbatch', { body: { ids: ids.slice(offset, offset + PLAN_BATCH), $expand: 'Relations', errorPolicy: 'Omit' } });
          for (const raw of batch.value ?? []) if (validId(raw?.id)) items.set(raw.id, planView(raw, input.organization, run));
        }
        return items;
      };
      const plans = new Map<number, Plan>();
      /** Items related to a plan's, by the plan. */
      const related = new Map<number, Set<number>>();
      let level: { root: number; parent: number; id: number }[] = [];
      for (const [id, { view, children }] of await read([...found].slice(0, MAX_PLANS))) {
        // CONTAINS also finds longer tags that start the same.
        if (!view.tags.some(tag => tag.toLowerCase() === input.tag.toLowerCase())) continue;
        plans.set(id, { root: view, mine: mine.has(id), nodes: [], outside: [], truncated: false });
        level.push(...children.map(child => ({ root: id, parent: id, id: child })));
      }
      const placed = new Set(plans.keys());
      for (let depth = 1; level.length; depth++) {
        const counts = new Map<number, number>();
        const accepted = level.filter(({ root: planId, id }) => {
          if (placed.has(id)) return false;
          const count = counts.get(planId) ?? plans.get(planId)!.nodes.length;
          if (depth > MAX_PLAN_DEPTH || count >= MAX_PLAN_NODES) {
            plans.get(planId)!.truncated = true;
            return false;
          }
          placed.add(id);
          counts.set(planId, count + 1);
          return true;
        });
        const items = await read(accepted.map(({ id }) => id));
        level = accepted.flatMap(({ root: planId, parent, id }) => {
          const item = items.get(id);
          if (!item) return [];
          plans.get(planId)!.nodes.push({ ...item.view, parent });
          if (item.related.length) related.set(planId, new Set([...(related.get(planId) ?? []), ...item.related]));
          return item.children.map(child => ({ root: planId, parent: id, id: child }));
        });
      }

      // A follow-up of a plan's item is only related to it, so nothing of the tree leads there.
      const strangers = [...new Set([...related.values()].flatMap(ids => [...ids]))].filter(id => !placed.has(id)).slice(0, MAX_RELATED);
      const neighbours = await read(strangers);
      for (const [id, plan] of run ? plans : []) {
        const inside = new Set(plan.nodes.map(node => node.id));
        const followUps = [...(related.get(id) ?? [])].flatMap(other => neighbours.get(other)?.view ?? [])
          .filter(view => view.source && inside.has(view.source) && !CLOSED_STATES.includes(view.state));
        if (followUps.length) plan.followUps = followUps;
      }

      const waits = new Map([...plans].map(([id, plan]) => {
        const inside = new Set([id, ...plan.nodes.map(node => node.id)]);
        return [id, [...new Set(plan.nodes.flatMap(node => node.after))].filter(other => !inside.has(other)).slice(0, PLAN_BATCH)];
      }));
      const others = await read([...new Set([...waits.values()].flat())]);
      for (const [id, ids] of waits) {
        plans.get(id)!.outside = ids.flatMap(other => {
          const view = others.get(other)?.view;
          return view ? [{ id: view.id, title: view.title, state: view.state, url: view.url }] : [];
        });
      }
      return { contract: 1, organization: input.organization, plans: [...plans.values()], truncated: found.size > MAX_PLANS, fetchedAt: this.fetchedAt() };
    });
  }

  /**
   * What others changed on one item since an update of it: their comments as
   * plain text, and the state, tags, assignee and pull requests, oldest first,
   * the last 20. What this identity did itself is left out: its own sessions
   * did that. `last` is where to go on from.
   */
  async changes(input: AzureDevOpsChangesInput) {
    return this.session(input, async request => {
      const me = await this.identity(input.organization, request);
      const updates: Json[] = [];
      let last = input.since ?? 0;
      for (;;) {
        const page: Json[] = (await request(`workitems/${input.id}/updates?$top=${UPDATE_PAGE}&$skip=${last}`)).value ?? [];
        if (input.since !== null) updates.push(...page);
        last += page.length;
        if (page.length < UPDATE_PAGE) break;
      }
      const changes = updates.filter(update => !isMe(update.revisedBy, me)).flatMap(update => {
        const fields: Json = update.fields ?? {};
        const to = (name: string) => (name in fields ? fields[name]?.newValue : undefined);
        const [before, after] = [tags(fields['System.Tags']?.oldValue), tags(fields['System.Tags']?.newValue)];
        const comment = description(to('System.History'), 1500);
        const pullRequests = (update.relations?.added ?? []).flatMap((entry: Json) => {
          const artifact = entry?.rel === 'ArtifactLink' ? PR_ARTIFACT.exec(text(entry.url, 2048)) : null;
          return artifact ? [`https://dev.azure.com/${encodeURIComponent(input.organization)}/${artifact[1]}/_git/${artifact[2]}/pullrequest/${artifact[3]}`] : [];
        });
        const change = {
          ...(comment ? { comment } : {}), ...(to('System.State') ? { state: text(to('System.State'), 100) } : {}),
          ...('System.AssignedTo' in fields ? { assignedTo: text(to('System.AssignedTo'), 200) } : {}),
          ...(after.some(tag => !before.includes(tag)) ? { addedTags: after.filter(tag => !before.includes(tag)) } : {}),
          ...(before.some(tag => !after.includes(tag)) ? { removedTags: before.filter(tag => !after.includes(tag)) } : {}),
          ...(pullRequests.length ? { pullRequests } : {}),
        };
        return Object.keys(change).length
          ? [{ by: text(update.revisedBy, 200).replace(/ <[^>]*>$/, ''), at: text(to('System.ChangedDate'), 64), ...change }] : [];
      });
      return { contract: 1, last, changes: changes.slice(-MAX_CHANGES) };
    });
  }

  /**
   * Writes a comment, tag changes, the assignee, a missing parent and/or a working or closing state in one
   * JSON Patch that tests the revision it was computed from, so a concurrent
   * edit is not lost.
   */
  async update(input: AzureDevOpsUpdateInput) {
    return this.session(input, async request => {
      const current = await request(`workitems/${input.id}?${input.parent ? '$expand=relations' : 'fields=System.Tags,System.CreatedBy,System.WorkItemType,System.State'}`);
      const fields: Json = current.fields ?? {};
      // Each process names its states; their categories are the same everywhere.
      let state = '';
      const type = text(fields['System.WorkItemType'], 100);
      const states: Json[] = type && (input.close || input.activate) ? ((await request(`workitemtypes/${encodeURIComponent(type)}/states`)).value ?? []) : [];
      const category = (name: unknown) => states.find(entry => entry?.name === name)?.category;
      if (input.close) {
        const target = states.find(entry => entry?.category === CLOSE_CATEGORY[input.close!] && typeof entry.name === 'string');
        if (!target) {
          const kind = type ? `${type} ` : '这种';
          throw failure(input.close === 'removed' ? `${kind}工单没有「已移除」类的状态，请改成完成或不改状态。`
            : `读不到${kind}工单的完成状态，请在 ADO 里手动关闭，或不改状态。`, 400, 'ADO_UPDATE_INVALID');
        }
        if (!Object.values(CLOSE_CATEGORY).includes(category(fields['System.State']))) state = text(target.name, 100);
      } else if (input.activate && category(fields['System.State']) === 'Proposed') {
        state = text(states.find(entry => entry?.category === 'InProgress' && typeof entry.name === 'string')?.name, 100);
      }
      const remove = new Set((input.removeTags ?? []).map(tag => tag.toLowerCase()));
      const existing = tags(fields['System.Tags']);
      const next = existing.filter(tag => !remove.has(tag.toLowerCase()));
      for (const tag of input.addTags ?? []) if (!next.some(value => value.toLowerCase() === tag.toLowerCase())) next.push(tag);
      const operations: Json[] = [{ op: 'test', path: '/rev', value: current.rev }];
      // ADO merges an `add` into the existing tags, so only `replace` can remove one.
      if (next.join(';') !== existing.join(';')) {
        operations.push({ op: existing.length ? 'replace' : 'add', path: '/fields/System.Tags', value: next.join('; ') });
      }
      if (input.comment) operations.push({ op: 'add', path: '/fields/System.History', value: commentHtml(input.comment) });
      if (input.assignTo) {
        const creator = fields['System.CreatedBy'];
        const assignee = input.assignTo === 'creator' ? text(creator?.uniqueName, 256) : input.assignTo;
        if (!assignee) throw failure('读不到工单创建者，无法指派回去；请在退回时指定指派给谁。', 400, 'ADO_UPDATE_INVALID');
        operations.push({ op: 'add', path: '/fields/System.AssignedTo', value: assignee });
      }
      if (state) operations.push({ op: 'add', path: '/fields/System.State', value: state });
      if (input.parent && !linkedItems(current.relations ?? [], 'System.LinkTypes.Hierarchy-Reverse').length) {
        operations.push({ op: 'add', path: '/relations/-', value: {
          rel: 'System.LinkTypes.Hierarchy-Reverse', url: `https://dev.azure.com/${encodeURIComponent(input.organization)}/_apis/wit/workItems/${input.parent}`,
        } });
      }
      if (operations.length === 1) return { contract: 1, id: current.id, rev: current.rev, changed: false };
      const updated = await request(`workitems/${input.id}`, { method: 'PATCH', body: operations, patch: true });
      return { contract: 1, id: updated.id, rev: updated.rev, changed: true, ...(state ? { state } : {}) };
    });
  }
}
