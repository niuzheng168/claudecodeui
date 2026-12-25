#!/usr/bin/env node
// Turns a plan file into Azure DevOps work items: a root and the tree below it,
// with Parent and Predecessor links. SKILL.md beside it says how to write the file.
//
//   node plan.mjs context <organization>/<project>   item types, and the area, iteration and wording of the user's own items
//   node plan.mjs check  <plan.json>                  validates it, asking Azure DevOps too, and prints the tree; writes nothing
//   node plan.mjs create <plan.json>                  creates what has no id yet, then the links; safe to run again
//   node plan.mjs read   <work item URL> <plan.json>  writes an existing tree as a plan file, to add to it
//
// Plain Node and the Azure CLI's sign-in, no dependencies.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const API = 'api-version=7.1';
const REQUEST_TIMEOUT_MS = 30_000;
const PARENT = 'System.LinkTypes.Hierarchy-Reverse';
const CHILD = 'System.LinkTypes.Hierarchy-Forward';
const PREDECESSOR = 'System.LinkTypes.Dependency-Reverse';
const RELATED = 'System.LinkTypes.Related';
/** What delivery boards that read these trees take; a bigger plan would be cut short there. */
const MAX_DEPTH = 6;
const MAX_ITEMS = 200;
/** How far an item's pull requests go, as Codey's plan_run takes it. */
const UNTILS = ['merge', 'rollout', 'deployed'];
const ROOT = Symbol('root');

export class PlanError extends Error {}

const isId = (value) => Number.isSafeInteger(value) && value > 0;
const text = (value) => (typeof value === 'string' ? value.trim() : '');

// ---------------------------------------------------------------- the plan file

/** The plan as nodes, the root first and every parent before its children; throws with everything wrong at once. */
export function readPlan(plan) {
  const problems = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new PlanError('The plan must be a JSON object.');
  for (const name of ['organization', 'project']) if (!text(plan[name])) problems.push(`"${name}" is missing.`);
  if (!plan.root || typeof plan.root !== 'object') problems.push('"root" is missing.');
  const items = Array.isArray(plan.items) ? plan.items : [];
  if (plan.items !== undefined && !Array.isArray(plan.items)) problems.push('"items" must be a list.');

  const nodes = new Map([[ROOT, { key: ROOT, name: 'root', source: plan.root ?? {}, parent: null, after: [], outside: [] }]]);
  items.forEach((source, index) => {
    const key = text(source?.key);
    if (!key) problems.push(`items[${index}] has no "key".`);
    else if (nodes.has(key)) problems.push(`Two items have the key "${key}".`);
    else nodes.set(key, { key, name: key, source, parent: ROOT, after: [], outside: [] });
  });
  const ids = new Map();
  for (const node of nodes.values()) {
    const { id, title } = node.source;
    if (id !== undefined && !isId(id)) problems.push(`${node.name}: "id" must be a work item number.`);
    if (isId(id) && ids.has(id)) problems.push(`${node.name} and ${ids.get(id)} have the same id ${id}.`);
    if (isId(id)) ids.set(id, node.name);
    else if (!text(title)) problems.push(`${node.name} has no "title".`);
    if (text(title).length > 255) problems.push(`${node.name}: the title is longer than 255 characters.`);
    if (node.key === ROOT) continue;
    if (node.source.parent !== undefined) {
      if (nodes.has(node.source.parent)) node.parent = node.source.parent;
      else problems.push(`${node.name}: parent "${node.source.parent}" is not an item's key.`);
    }
    for (const entry of new Set(Array.isArray(node.source.after) ? node.source.after : [])) {
      if (nodes.has(entry)) node.after.push(entry);
      else if (isId(entry)) node.outside.push(entry);
      else problems.push(`${node.name}: "after" names "${entry}", which is neither an item's key nor a work item number.`);
    }
    if (node.source.until !== undefined && !UNTILS.includes(node.source.until)) problems.push(`${node.name}: "until" must be one of ${UNTILS.join(', ')}.`);
  }
  // What an item came out of is there already: it is named by its number, or by the key of an item with one.
  for (const node of nodes.values()) {
    const { source: from } = node.source;
    if (node.key === ROOT || from === undefined) continue;
    node.from = isId(from) ? from : nodes.get(from)?.source.id;
    if (!isId(node.from)) problems.push(`${node.name}: "source" names "${from}", which is neither a work item number nor the key of an item that exists.`);
  }
  if (nodes.size - 1 > MAX_ITEMS) problems.push(`${nodes.size - 1} items; at most ${MAX_ITEMS}.`);
  if (problems.length === 0) {
    // An item needs its parent and what it waits for to exist first; that order also finds every circle.
    const done = new Map();
    const visit = (node, trail) => {
      if (done.has(node.key)) return;
      if (trail.includes(node.name)) throw new PlanError(`These wait for each other: ${[...trail.slice(trail.indexOf(node.name)), node.name].join(' → ')}.`);
      const next = [...trail, node.name];
      if (node.parent) visit(nodes.get(node.parent), next);
      node.depth = node.parent ? nodes.get(node.parent).depth + 1 : 0;
      for (const key of node.after) visit(nodes.get(key), next);
      done.set(node.key, node);
    };
    for (const node of nodes.values()) visit(node, []);
    for (const node of nodes.values()) {
      for (let up = node.parent; up; up = nodes.get(up).parent) {
        if (node.after.includes(up)) problems.push(`${node.name} can't wait for ${nodes.get(up).name}, which holds it.`);
      }
    }
    const deepest = Math.max(...[...done.values()].map((node) => node.depth));
    if (deepest > MAX_DEPTH) problems.push(`The tree is ${deepest} levels deep; at most ${MAX_DEPTH}.`);
    if (problems.length === 0) return [...done.values()];
  }
  throw new PlanError(problems.join('\n'));
}

const childrenOf = (nodes, key) => nodes.filter((node) => node.parent === key);

/** The tree for people: what exists, what is new, and what waits for what, in the file's order. */
export function renderTree(plan, nodes) {
  const order = new Map([ROOT, ...(plan.items ?? []).map((item) => text(item.key))].map((key, index) => [key, index]));
  const names = new Map(nodes.map((node) => [node.key, node]));
  const describe = (node) => {
    const { source } = node;
    const waits = [...node.after.map((key) => names.get(key).name), ...node.outside.map((id) => `#${id}`)];
    return [
      node.key === ROOT ? '' : `[${node.name}]`,
      isId(source.id) ? `#${source.id}` : `new ${typeOf(node)}`,
      text(source.title),
      source.state ? `(${source.state})` : '',
      waits.length > 0 ? `← after ${waits.join(', ')}` : '',
      node.from ? `· came out of #${node.from}` : '',
      source.assignedTo !== undefined && !isId(source.id) ? `@${text(source.assignedTo) || 'nobody'}` : '',
      text(source.how) ? `· ${text(source.how)}${text(source.howWhy) ? `: ${text(source.howWhy)}` : ''}` : '',
    ].filter(Boolean).join(' ');
  };
  const lines = [describe(names.get(ROOT))];
  const walk = (key, indent) => {
    const children = childrenOf(nodes, key).sort((a, b) => order.get(a.key) - order.get(b.key));
    children.forEach((node, index) => {
      const last = index === children.length - 1;
      lines.push(`${indent}${last ? '└─' : '├─'} ${describe(node)}`);
      walk(node.key, `${indent}${last ? '   ' : '│  '}`);
    });
  };
  walk(ROOT, '');
  return lines.join('\n');
}

const leavesOf = (nodes) => nodes.filter((node) => node.key !== ROOT && childrenOf(nodes, node.key).length === 0);

/** Items as the `items` of Codey's plan_run tool. */
export const runItems = (nodes) => nodes.map(({ source, from }) => ({
  id: source.id, ...(text(source.how) ? { how: text(source.how) } : {}), ...(source.until ? { until: source.until } : {}),
  ...(from ? { source: from } : {}), ...(text(source.why) ? { why: text(source.why) } : {}),
}));

const typeOf = (node) => text(node.source.type) || (node.key === ROOT ? 'Feature' : 'Task');
/** Marks a tree delivery boards show; an empty list leaves it off. */
const tagsOf = (node) => (Array.isArray(node.source.tags) ? node.source.tags : node.key === ROOT ? ['autopilot'] : []).map(text).filter(Boolean);

// ---------------------------------------------------------------- Azure DevOps

export function azureCliToken() {
  try {
    // `az` is a .cmd on Windows, which only a shell runs; the arguments are fixed.
    return execFileSync('az', ['account', 'get-access-token', '--resource', RESOURCE, '--query', 'accessToken', '--output', 'tsv', '--only-show-errors'], {
      encoding: 'utf8', timeout: 60_000, windowsHide: true, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (error?.code === 'ENOENT') throw new PlanError('The Azure CLI (az) is not installed on this machine.');
    throw new PlanError(`The Azure CLI has no usable sign-in on this machine; the user has to run \`az login\`. ${String(error?.stderr ?? '').trim().split('\n').at(-1) ?? ''}`.trim());
  }
}

/** Calls one organization; `send(method, path, body, type)` answers the JSON or throws with what Azure DevOps said. */
export function connect(organization, { token = azureCliToken(), fetch = globalThis.fetch } = {}) {
  const base = `https://dev.azure.com/${encodeURIComponent(organization)}`;
  const send = async (method, route, body, type = 'application/json') => {
    let response;
    try {
      response = await fetch(`${base}${route}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': type } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw Object.assign(new PlanError(`Azure DevOps did not answer: ${error?.cause?.message ?? error?.message ?? error}`), { unanswered: true });
    }
    const answer = await response.json().catch(() => null);
    if (response.status >= 200 && response.status < 300 && answer) return answer;
    // A sign-in page instead of JSON: signed in, but not to this organization.
    if (response.status === 401 || response.status === 203 || (response.status >= 300 && response.status < 400) || !answer) {
      throw Object.assign(new PlanError(`Azure DevOps refused this machine's sign-in for ${organization} (HTTP ${response.status}).`), { unanswered: response.status >= 500 });
    }
    throw Object.assign(new PlanError(String(answer.message ?? `HTTP ${response.status}`)), { status: response.status, unanswered: response.status >= 500 });
  };
  return { base, send };
}

const itemUrl = (ado, id) => `${ado.base}/_apis/wit/workItems/${id}`;
const pageUrl = (ado, plan, id) => `${ado.base}/${encodeURIComponent(plan.project)}/_workitems/edit/${id}`;
const linkedId = (relation) => Number(String(relation.url ?? '').split('/').at(-1));
const patchType = 'application/json-patch+json';

async function signedInAs(ado) {
  const { authenticatedUser } = await ado.send('GET', '/_apis/connectionData');
  const account = authenticatedUser?.properties?.Account?.$value;
  if (!account) throw new PlanError('Azure DevOps did not say who is signed in; set "assignedTo" in the plan.');
  return account;
}

function fieldsOf(plan, node, assignedTo) {
  const { source } = node;
  const add = (field, value) => ({ op: 'add', path: `/fields/${field}`, value });
  const owner = source.assignedTo !== undefined ? text(source.assignedTo) : assignedTo;
  const description = text(source.description);
  return [
    add('System.Title', text(source.title)),
    ...(text(plan.areaPath) ? [add('System.AreaPath', text(plan.areaPath))] : []),
    ...(text(plan.iterationPath) ? [add('System.IterationPath', text(plan.iterationPath))] : []),
    ...(owner ? [add('System.AssignedTo', owner)] : []),
    ...(tagsOf(node).length > 0 ? [add('System.Tags', tagsOf(node).join('; '))] : []),
    ...(description ? [add('System.Description', description), { op: 'add', path: '/multilineFieldsFormat/System.Description', value: 'Markdown' }] : []),
    ...Object.entries(source.fields ?? {}).map(([field, value]) => add(field, value)),
  ];
}

/**
 * What Azure DevOps dropped from the texts it was sent, by its answer: it takes
 * `<…>` for HTML, in code too, and saves the rest without a word.
 */
function droppedFrom(changes, answer) {
  const plain = (value) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/["'\s]/g, '');
  return changes.flatMap(({ path: field, value }) => {
    const kept = answer?.fields?.[field.slice('/fields/'.length)];
    if (typeof value !== 'string' || typeof kept !== 'string') return [];
    return [...new Set(value.match(/<[^<>\n]*>?/g) ?? [])].filter((piece) => !plain(kept).includes(plain(piece))).map((piece) => (piece.length > 60 ? `${piece.slice(0, 59)}…` : piece));
  });
}

const createRoute = (plan, node, query = '') => `/${encodeURIComponent(plan.project)}/_apis/wit/workitems/$${encodeURIComponent(typeOf(node))}?${query}${API}`;

/** Reads the items the plan says exist and has Azure DevOps validate the new ones, writing nothing; throws with everything wrong. */
export async function checkPlan(plan, ado) {
  const nodes = readPlan(plan);
  const assignedTo = plan.assignedTo !== undefined ? text(plan.assignedTo) : await signedInAs(ado);
  const problems = [];
  const existing = new Map();
  for (const node of nodes) {
    try {
      if (isId(node.source.id)) {
        existing.set(node.key, await ado.send('GET', `/_apis/wit/workitems/${node.source.id}?$expand=relations&${API}`));
      } else {
        const fields = fieldsOf(plan, node, assignedTo);
        const dropped = droppedFrom(fields, await ado.send('POST', createRoute(plan, node, 'validateOnly=true&'), fields, patchType));
        if (dropped.length > 0) problems.push(`${node.name}: Azure DevOps would drop ${dropped.join(' ')} from the text. Write it without angle brackets, {commit} for a placeholder.`);
      }
    } catch (error) {
      if (!(error instanceof PlanError) || error.unanswered) throw error;
      problems.push(`${node.name}: ${error.message}`);
    }
  }
  for (const id of new Set(nodes.flatMap((node) => node.outside))) {
    await ado.send('GET', `/_apis/wit/workitems/${id}?fields=System.Id&${API}`).catch((error) => {
      if (error.unanswered) throw error;
      problems.push(`#${id}: ${error.message}`);
    });
  }
  for (const node of nodes) {
    const parent = existing.get(node.key)?.relations?.find((relation) => relation.rel === PARENT);
    const planned = node.parent ? nodes.find((entry) => entry.key === node.parent).source.id : null;
    if (parent && node.parent && linkedId(parent) !== planned) problems.push(`${node.name} (#${node.source.id}) already sits under #${linkedId(parent)}.`);
  }
  if (problems.length > 0) throw new PlanError(problems.join('\n'));
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const changes = nodes.filter((node) => existing.has(node.key)).flatMap((node) => {
    const missing = missingFrom(ado, existing.get(node.key), node, byKey);
    return missing.length > 0 ? [`#${node.source.id}: ${missing.map(({ says }) => says).join(', ')}`] : [];
  });
  return { nodes, existing, assignedTo, byKey, changes };
}

/** What an item that exists still lacks: its place in the tree, what it waits for, and the plan's tags, in words and as changes. Nothing else of it is touched. */
function missingFrom(ado, item, node, byKey) {
  const has = (rel, id) => (item.relations ?? []).some((relation) => relation.rel === rel && linkedId(relation) === id);
  const known = (key) => [byKey.get(key).source.id, byKey.get(key).name];
  const links = [
    ...(node.parent ? [[PARENT, 'under', ...known(node.parent)]] : []),
    ...node.after.map((key) => [PREDECESSOR, 'after', ...known(key)]),
    ...node.outside.map((id) => [PREDECESSOR, 'after', id, `#${id}`]),
    ...(node.from ? [[RELATED, 'related to', node.from, `#${node.from}`]] : []),
  ].filter(([rel, , id]) => !has(rel, id));
  const current = String(item.fields?.['System.Tags'] ?? '').split(';').map((tag) => tag.trim()).filter(Boolean);
  const tags = tagsOf(node).filter((tag) => !current.some((entry) => entry.toLowerCase() === tag.toLowerCase()));
  return [
    ...links.map(([rel, word, id, name]) => ({ says: `${word} ${name}`, change: { op: 'add', path: '/relations/-', value: { rel, url: itemUrl(ado, id) } } })),
    // Adding tags merges them with the item's own.
    ...(tags.length > 0 ? [{ says: `tagged ${tags.join(', ')}`, change: { op: 'add', path: '/fields/System.Tags', value: tags.join('; ') } }] : []),
  ];
}

/**
 * Creates what the plan has no id for, each with its links, and gives items
 * that exist the links they lack. `save` runs after every item, so a run that
 * stops halfway goes on from there instead of creating things twice.
 */
export async function createPlan(plan, ado, { save, log = () => {} }) {
  const { nodes, existing, assignedTo, byKey } = await checkPlan(plan, ado);
  const created = [];
  for (const node of nodes) {
    const item = existing.get(node.key);
    if (item) {
      const missing = missingFrom(ado, item, node, byKey);
      if (missing.length === 0) continue;
      await ado.send('PATCH', `/_apis/wit/workitems/${node.source.id}?${API}`, [{ op: 'test', path: '/rev', value: item.rev }, ...missing.map(({ change }) => change)], patchType);
      log(`#${node.source.id} now ${missing.map(({ says }) => says).join(', ')}`);
      continue;
    }
    if (node.source.unconfirmed) {
      throw new PlanError(`${node.name}: the last run got no answer when it created "${text(node.source.title)}". Look for it in Azure DevOps: `
        + 'if it is there, set its "id" in the plan; then remove "unconfirmed" and run again.');
    }
    let answer;
    const fields = fieldsOf(plan, node, assignedTo);
    try {
      answer = await ado.send('POST', createRoute(plan, node), [
        ...fields, ...missingFrom(ado, {}, { ...node, source: { tags: [] } }, byKey).map(({ change }) => change),
      ], patchType);
    } catch (error) {
      if (error.unanswered) {
        node.source.unconfirmed = true;
        save(plan);
      }
      throw new PlanError(`${node.name} was not created: ${error.message}${created.length > 0 ? `\n${created.length} created before it are recorded in the plan; run again to go on.` : ''}`);
    }
    node.source.id = answer.id;
    created.push(node);
    save(plan);
    log(`#${answer.id} ${text(node.source.title)}`);
    const dropped = droppedFrom(fields, answer);
    if (dropped.length > 0) log(`#${answer.id} was saved without ${dropped.join(' ')}; correct its text.`);
  }
  const leaves = leavesOf(nodes);
  return { created: created.length, rootUrl: pageUrl(ado, plan, plan.root.id), nodes, items: runItems(leaves), added: runItems(leaves.filter((node) => created.includes(node))) };
}

/** `https://dev.azure.com/<org>/<project>/_workitems/edit/<id>`, or the same on `<org>.visualstudio.com`. */
export function parseItemUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new PlanError(`Not a work item URL: ${value}`); }
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const old = /^([a-z0-9-]+)\.visualstudio\.com$/i.exec(url.hostname);
  const organization = old ? old[1] : url.hostname === 'dev.azure.com' ? parts.shift() : null;
  if (old && parts[0]?.toLowerCase() === 'defaultcollection') parts.shift();
  const [project, area, page, id] = parts;
  if (!organization || area?.toLowerCase() !== '_workitems' || page?.toLowerCase() !== 'edit' || !/^\d+$/.test(id ?? '')) {
    throw new PlanError(`Not a work item URL: ${value}`);
  }
  return { organization, project, id: Number(id) };
}

/** The tree below an existing item as a plan; its items are keyed by their numbers. */
export async function readTree({ organization, project, id }, ado) {
  const load = async (ids) => (await ado.send('GET', `/_apis/wit/workitems?ids=${ids.join(',')}&$expand=relations&${API}`)).value;
  const [root] = await load([id]);
  const found = new Map([[id, { item: root, parent: null }]]);
  let level = [root];
  let truncated = false;
  for (let depth = 1; level.length > 0; depth += 1) {
    const next = level.flatMap((item) => (item.relations ?? []).filter((relation) => relation.rel === CHILD).map((relation) => [linkedId(relation), item.id]))
      .filter(([child]) => !found.has(child));
    if (next.length === 0) break;
    if (depth > MAX_DEPTH || found.size - 1 + next.length > MAX_ITEMS) { truncated = true; break; }
    const items = new Map((await load(next.map(([child]) => child))).map((item) => [item.id, item]));
    level = [];
    for (const [child, parent] of next) {
      if (!items.has(child)) continue;
      found.set(child, { item: items.get(child), parent });
      level.push(items.get(child));
    }
  }
  const field = (item, name) => item.fields[`System.${name}`];
  const common = (item) => ({ id: item.id, type: field(item, 'WorkItemType'), title: field(item, 'Title'), state: field(item, 'State') });
  const tags = String(field(root, 'Tags') ?? '').split(';').map((tag) => tag.trim()).filter(Boolean);
  return {
    truncated,
    plan: {
      organization, project: field(root, 'TeamProject') ?? project, areaPath: field(root, 'AreaPath'), iterationPath: field(root, 'IterationPath'),
      root: { ...common(root), tags },
      items: [...found.values()].slice(1).map(({ item, parent }) => {
        const after = (item.relations ?? []).filter((relation) => relation.rel === PREDECESSOR).map(linkedId)
          .map((other) => (other !== id && found.has(other) ? String(other) : other));
        return { key: String(item.id), ...common(item), ...(parent === id ? {} : { parent: String(parent) }), ...(after.length > 0 ? { after } : {}) };
      }),
    },
  };
}

/** What new items in a project usually look like: its types, and where the user's own latest items sit and how they are titled. */
export async function readContext(organization, project, ado) {
  const at = `/${encodeURIComponent(project)}/_apis/wit`;
  const categories = (await ado.send('GET', `${at}/workitemtypecategories?${API}`)).value;
  const types = (name) => categories.find((category) => category.referenceName === `Microsoft.${name}Category`)?.workItemTypes.map((type) => type.name) ?? [];
  const { workItems } = await ado.send('POST', `${at}/wiql?$top=100&${API}`, {
    query: 'SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.CreatedBy] = @Me ORDER BY [System.ChangedDate] DESC',
  });
  const recent = workItems.length === 0 ? [] : (await ado.send('GET',
    `/_apis/wit/workitems?ids=${workItems.map((item) => item.id).join(',')}&fields=System.Title,System.WorkItemType,System.AreaPath,System.IterationPath&${API}`)).value;
  const usual = (name) => {
    const counts = new Map();
    for (const item of recent) counts.set(item.fields[`System.${name}`], (counts.get(item.fields[`System.${name}`]) ?? 0) + 1);
    return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 5));
  };
  return {
    signedInAs: await signedInAs(ado),
    types: { epic: types('Epic'), feature: types('Feature'), requirement: types('Requirement'), task: types('Task'), bug: types('Bug') },
    yourLatestItems: { count: recent.length, types: usual('WorkItemType'), areaPaths: usual('AreaPath'), iterationPaths: usual('IterationPath'), titles: recent.slice(0, 8).map((item) => item.fields['System.Title']) },
  };
}

// ---------------------------------------------------------------- command line

function loadPlan(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PlanError(`Can't read the plan ${file}: ${error.message}`);
  }
}

/** Replaces the file in one step, so a run cut off while writing never loses the ids. */
function savePlan(file, plan) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

async function main([command, target, file]) {
  if (command === 'context' && /^[^/]+\/[^/]+$/.test(target ?? '')) {
    const [organization, project] = target.split('/');
    console.log(JSON.stringify(await readContext(organization, project, connect(organization)), null, 2));
  } else if (command === 'check' && target) {
    const plan = loadPlan(target);
    readPlan(plan);
    const { nodes, assignedTo, changes } = await checkPlan(plan, connect(plan.organization));
    const fresh = nodes.filter((node) => !isId(node.source.id)).length;
    console.log(`${plan.organization}/${plan.project} · area ${plan.areaPath || '(project default)'} · iteration ${plan.iterationPath || '(project default)'} · assigned to ${assignedTo || 'nobody'} · root tags ${tagsOf(nodes[0]).join(', ') || 'none'}`);
    console.log(`\n${renderTree(plan, nodes)}\n\n${fresh} to create, ${nodes.length - fresh} exist. Azure DevOps accepts the new ones; nothing was written.`);
    if (changes.length > 0) console.log(`\nItems that exist would change:\n${changes.join('\n')}`);
    const undecided = leavesOf(nodes).filter((node) => !isId(node.source.id) && !(text(node.source.how) && text(node.source.howWhy))).map((node) => node.name);
    if (undecided.length > 0) console.log(`\nWithout "how" and "howWhy", which the user should see with the tree: ${undecided.join(', ')}`);
  } else if (command === 'create' && target) {
    const plan = loadPlan(target);
    readPlan(plan);
    const result = await createPlan(plan, connect(plan.organization), { save: (next) => savePlan(target, next), log: (line) => console.log(line) });
    console.log(`\n${renderTree(plan, result.nodes)}\n\n${result.created} created. ${result.rootUrl}`);
    // What was there before belongs to a run already, if there is one.
    const some = result.added.length > 0 && result.added.length < result.items.length;
    console.log(`\nplan_run ${some ? 'add, of the new ones' : 'start'}: ${JSON.stringify({ root: `${plan.organization}/${plan.root.id}`, items: some ? result.added : result.items })}`);
  } else if (command === 'read' && target && file) {
    if (existsSync(file)) throw new PlanError(`${file} exists; name a new file.`);
    const address = parseItemUrl(target);
    const { plan, truncated } = await readTree(address, connect(address.organization));
    savePlan(file, plan);
    console.log(`${renderTree(plan, readPlan(plan))}\n\nWritten to ${file}.${truncated ? ` The tree goes on past ${MAX_DEPTH} levels or ${MAX_ITEMS} items; the rest was left out.` : ''}`);
  } else {
    throw new PlanError('Usage: plan.mjs context <organization>/<project> | check <plan.json> | create <plan.json> | read <work item URL> <new plan.json>');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof PlanError ? error.message : error);
    process.exitCode = 1;
  });
}
