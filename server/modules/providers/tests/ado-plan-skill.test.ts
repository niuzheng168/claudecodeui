import assert from 'node:assert/strict';
import test from 'node:test';

import { codeyBundledSkillFile } from '@/modules/providers/shared/skills/codey-bundled-skills.js';

// The bundled `codey-ado-plan` skill's script runs by itself with Node, outside the server's build.
const skill = await import(new URL('../../../../shared/skills/codey-ado-plan/plan.mjs', import.meta.url).href);

type Patch = Array<{ op: string; path: string; value: any }>;
type Item = { id: number; rev: number; fields: Record<string, any>; relations: Array<{ rel: string; url: string }> };

const PARENT = 'System.LinkTypes.Hierarchy-Reverse';
const CHILD = 'System.LinkTypes.Hierarchy-Forward';
const PREDECESSOR = 'System.LinkTypes.Dependency-Reverse';
const RELATED = 'System.LinkTypes.Related';

/** Azure DevOps as far as the script uses it; `writes` are the requests that change something. */
function fakeAdo(seed: Item[] = []) {
  const items = new Map(seed.map((item) => [item.id, item]));
  const writes: string[] = [];
  let nextId = 100;
  let failCreate: ((title: string) => Response | Error | null) | null = null;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  /** What it saves of a description: tags it does not know are gone, a bare bracket is escaped. */
  const saved = (value: string) => value.replace(/<(?!\/?(?:br|b)>)[a-z/!][^<>]*>/gi, '').replace(/<(?!\/?(?:br|b)>)/g, '&lt;');
  const apply = (item: Item, patch: Patch) => {
    for (const { path, value } of patch) {
      if (path.startsWith('/fields/')) item.fields[path.slice('/fields/'.length)] = path.endsWith('Description') ? saved(value) : value;
      if (path === '/relations/-') {
        item.relations.push(value);
        const other = items.get(Number(value.url.split('/').at(-1)));
        if (value.rel === PARENT) other?.relations.push({ rel: CHILD, url: `https://dev.azure.com/contoso/_apis/wit/workItems/${item.id}` });
      }
    }
  };
  const fetch = async (address: string, init: RequestInit) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://dev.azure.com');
    assert.equal((init.headers as Record<string, string>).authorization, 'Bearer secret');
    const route = decodeURIComponent(url.pathname.replace('/contoso', ''));
    const body = init.body ? JSON.parse(String(init.body)) as Patch : [];
    if (route === '/_apis/connectionData') return json({ authenticatedUser: { properties: { Account: { $value: 'me@contoso.com' } } } });
    const one = /^\/_apis\/wit\/workitems\/(\d+)$/.exec(route);
    if (one && init.method === 'GET') return items.has(Number(one[1])) ? json(items.get(Number(one[1]))) : json({ message: `TF401232: Work item ${one[1]} does not exist` }, 404);
    if (one && init.method === 'PATCH') {
      const item = items.get(Number(one[1]))!;
      assert.deepEqual(body[0], { op: 'test', path: '/rev', value: item.rev });
      writes.push(`patch ${item.id}`);
      apply(item, body.slice(1));
      item.rev += 1;
      return json(item);
    }
    if (route === '/_apis/wit/workitems') return json({ value: url.searchParams.get('ids')!.split(',').map((id) => items.get(Number(id))).filter(Boolean) });
    const type = /^\/Platform\/_apis\/wit\/workitems\/\$(.+)$/.exec(route)?.[1];
    assert.ok(type, route);
    if (!['Feature', 'Task'].includes(type)) return json({ message: `VS402323: Work item type ${type} does not exist` }, 404);
    if (url.searchParams.get('validateOnly') === 'true') {
      const checked: Item = { id: -1, rev: 0, fields: {}, relations: [] };
      apply(checked, body);
      return json(checked);
    }
    const item: Item = { id: nextId, rev: 1, fields: { 'System.WorkItemType': type, 'System.State': 'New', 'System.TeamProject': 'Platform' }, relations: [] };
    const title = body.find(({ path }) => path === '/fields/System.Title')!.value;
    const failure = failCreate?.(title);
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    nextId += 1;
    items.set(item.id, item);
    apply(item, body);
    writes.push(`create ${title}`);
    return json(item);
  };
  return {
    items, writes, json,
    failWith: (fail: typeof failCreate) => { failCreate = fail; },
    ado: skill.connect('contoso', { token: 'secret', fetch }),
  };
}

const plan = () => ({
  organization: 'contoso', project: 'Platform', areaPath: 'Platform\\Checkout',
  root: { title: 'Order export', description: '## Goal\nExport orders.' } as Record<string, any>,
  items: [
    { key: 'rollout', title: 'Rollout · all regions', after: ['service'] },
    { key: 'api', parent: 'service', title: 'API', assignedTo: '' },
    { key: 'service', title: 'Service · orchestrator', after: ['design'] },
    { key: 'design', title: 'Design · pipeline' },
  ] as Array<Record<string, any>>,
});
const links = (item: Item, rel: string) => item.relations.filter((relation) => relation.rel === rel).map((relation) => Number(relation.url.split('/').at(-1)));

test('the skill ships with its script', () => {
  assert.match(codeyBundledSkillFile('codey-ado-plan') ?? '', /codey-ado-plan[\\/]SKILL\.md$/);
});

test('creates a plan parents and predecessors first, with links, assignees and the root tag', async () => {
  const { ado, items, writes } = fakeAdo();
  const file = plan();
  const saves: number[] = [];
  const result = await skill.createPlan(file, ado, { save: (next: any) => saves.push(next.items.filter((item: any) => item.id).length) });
  assert.deepEqual(writes, ['create Order export', 'create Design · pipeline', 'create Service · orchestrator', 'create Rollout · all regions', 'create API']);
  assert.deepEqual(saves, [0, 1, 2, 3, 4], 'saved after every item');
  assert.equal(result.rootUrl, 'https://dev.azure.com/contoso/Platform/_workitems/edit/100');

  const [root, design, service, rollout, api] = [100, 101, 102, 103, 104].map((id) => items.get(id)!);
  assert.equal(root.fields['System.WorkItemType'], 'Feature');
  assert.equal(root.fields['System.Tags'], 'autopilot');
  assert.equal(root.fields['System.AreaPath'], 'Platform\\Checkout');
  assert.equal(root.fields['System.AssignedTo'], 'me@contoso.com');
  assert.deepEqual([design, service, rollout, api].map((item) => links(item, PARENT)), [[100], [100], [100], [102]]);
  assert.deepEqual([design, service, rollout, api].map((item) => links(item, PREDECESSOR)), [[], [101], [102], []]);
  assert.equal(service.fields['System.Tags'], undefined);
  assert.equal(api.fields['System.AssignedTo'], undefined, 'an empty assignee leaves it unassigned');

  // Running it again finds nothing left to do.
  assert.equal((await skill.createPlan(file, ado, { save: () => assert.fail('nothing to save') })).created, 0);
  assert.equal(writes.length, 5);
});

test('a run that fails halfway goes on where it stopped', async () => {
  const { ado, writes, failWith, json } = fakeAdo();
  const file = plan();
  failWith((title) => (title.startsWith('Rollout') ? json({ message: 'TF401320: Rule Error' }, 400) : null));
  await assert.rejects(skill.createPlan(file, ado, { save: () => {} }), /rollout was not created: TF401320[^]*3 created before it/);
  failWith(null);
  await skill.createPlan(file, ado, { save: () => {} });
  assert.equal(writes.filter((write) => write.startsWith('create')).length, 5, 'each item was created once');
});

test('an item that may exist after all is never created blindly again', async () => {
  const { ado, writes, failWith } = fakeAdo();
  const file = plan();
  failWith((title) => (title.startsWith('Design') ? new TypeError('socket hang up') : null));
  await assert.rejects(skill.createPlan(file, ado, { save: () => {} }), /design was not created: Azure DevOps did not answer/);
  failWith(null);
  await assert.rejects(skill.createPlan(file, ado, { save: () => {} }), /Look for it in Azure DevOps/);
  assert.deepEqual(writes, ['create Order export']);
});

test('builds on an existing root: reads its tree, adds to it, and touches only links and tags', async () => {
  const at = (id: number) => `https://dev.azure.com/contoso/_apis/wit/workItems/${id}`;
  const existing = (id: number, title: string, relations: Item['relations'], tags = '') => ({
    id, rev: 7, relations,
    fields: { 'System.WorkItemType': 'Task', 'System.Title': title, 'System.State': 'Active', 'System.TeamProject': 'Platform', 'System.AreaPath': 'Platform', 'System.Tags': tags },
  });
  const { ado, items, writes } = fakeAdo([
    existing(1, 'Root', [{ rel: CHILD, url: at(2) }, { rel: CHILD, url: at(3) }], 'Q4'),
    existing(2, 'Design', [{ rel: PARENT, url: at(1) }]),
    existing(3, 'Service', [{ rel: PARENT, url: at(1) }, { rel: PREDECESSOR, url: at(2) }, { rel: PREDECESSOR, url: at(9) }]),
    existing(9, 'Elsewhere', []),
  ]);
  const { plan: file, truncated } = await skill.readTree(skill.parseItemUrl('https://contoso.visualstudio.com/DefaultCollection/Platform/_workitems/edit/1'), ado);
  assert.equal(truncated, false);
  assert.deepEqual(file.items.map((item: any) => [item.key, item.parent, item.after]), [['2', undefined, undefined], ['3', undefined, ['2', 9]]]);
  assert.deepEqual((await skill.checkPlan(file, ado)).changes, [], 'a tree read back needs no change');

  file.items.push({ key: 'docs', title: 'Docs', after: ['3'] });
  file.items[0].after = [9];
  file.root.tags.push('autopilot');
  assert.deepEqual((await skill.checkPlan(file, ado)).changes, ['#1: tagged autopilot', '#2: after #9']);
  assert.deepEqual(writes, [], 'checking writes nothing');
  await skill.createPlan(file, ado, { save: () => {} });
  assert.deepEqual([...writes].sort(), ['create Docs', 'patch 1', 'patch 2']);
  assert.equal(items.get(2)!.fields['System.Title'], 'Design');
  assert.deepEqual(links(items.get(100)!, PREDECESSOR), [3]);

  // An item that sits elsewhere is not moved.
  file.items.push({ key: 'moved', id: 3, title: 'x' });
  await assert.rejects(skill.checkPlan(file, ado), /same id 3/);
  file.items.pop();
  file.items[1].parent = 'docs';
  file.items[2].after = [];
  await assert.rejects(skill.checkPlan(file, ado), /3 \(#3\) already sits under #1/);
});

test('a plan that cannot work is refused with everything wrong in it', async () => {
  const broken = (change: (file: ReturnType<typeof plan>) => void) => {
    const file = plan();
    change(file);
    return () => skill.readPlan(file);
  };
  assert.throws(broken((file) => { file.items[0].after = ['nope']; file.items[1].parent = 'gone'; file.items[3].title = ' '; }),
    /"after" names "nope"[^]*parent "gone"[^]*design has no "title"/);
  assert.throws(broken((file) => { file.items[3].after = ['rollout']; }), /wait for each other: .*rollout/);
  assert.throws(broken((file) => { file.items[2].parent = 'api'; }), /wait for each other/, 'parents in a circle');
  assert.throws(broken((file) => { file.items[1].after = ['service']; }), /api can't wait for service, which holds it/);
  assert.throws(broken((file) => { file.items[2].after = ['api']; }), /wait for each other/, 'a group on its own child');

  const { ado, writes } = fakeAdo();
  const wrongType = plan();
  wrongType.items[1].type = 'Story';
  await assert.rejects(skill.createPlan(wrongType, ado, { save: () => {} }), /api: VS402323/);
  assert.deepEqual(writes, [], 'nothing is created when any item would be refused');
});

test('text Azure DevOps would drop is reported before anything is created', async () => {
  const { ado, writes } = fakeAdo();
  const file = plan();
  file.root.description = 'If 3 < 4, a line<br>break and <b>bold</b> stay.';
  file.items[1].description = 'Push `registry:<commit>` as release-<suffix>.';
  file.items[1].title = 'API <v2>';
  await assert.rejects(skill.createPlan(file, ado, { save: () => {} }), /api: Azure DevOps would drop <commit> <suffix> from the text\. Write it without angle brackets/);
  assert.deepEqual(writes, []);
  file.items[1].description = 'Push `registry:{commit}` as release-{suffix}.';
  assert.equal((await skill.createPlan(file, ado, { save: () => {} })).created, 5);
});

test('the tree says how each item is done, and what is created comes as plan_run takes it', async () => {
  const { ado, items } = fakeAdo();
  const file = plan();
  Object.assign(file.items[1], { how: 'local', howWhy: 'needs the user\'s sign-in', until: 'deployed' });
  assert.match(skill.renderTree(file, skill.readPlan(file)), /\[api\] new Task API @nobody · local: needs the user's sign-in/);
  const first = await skill.createPlan(file, ado, { save: () => {} });
  assert.deepEqual(first.items, [{ id: 101 }, { id: 103 }, { id: 104, how: 'local', until: 'deployed' }], 'the pieces of work, not the group');
  assert.deepEqual(first.added, first.items);

  // Something more turns up while the API is written, and the API is not through without it.
  file.items.push({ key: 'quota', title: 'Quota', source: 'api', why: 'The API runs into it.' });
  file.items[1].after = ['quota'];
  const second = await skill.createPlan(file, ado, { save: () => {} });
  assert.deepEqual(second.added, [{ id: 105, source: 104, why: 'The API runs into it.' }]);
  assert.deepEqual([links(items.get(105)!, RELATED), links(items.get(105)!, PARENT), links(items.get(104)!, PREDECESSOR)], [[104], [100], [105]]);
  assert.deepEqual((await skill.checkPlan(file, ado)).changes, []);

  file.items.push({ key: 'late', title: 'Late', source: 'later', until: 'soon' });
  assert.throws(() => skill.readPlan(file), /"until" must be one of merge, rollout, deployed[^]*"source" names "later"/);
});
