export type AdoTarget = {
  organization: string;
  project: string;
  kind: 'query' | 'item';
  id: string;
  url: string;
};

export type AdoScope = {
  label: string;
  url: string;
};

export type AdoWorkItemLike = {
  id: string | number;
  [key: string]: unknown;
};

export type AdoQueryRelation = {
  sourceId?: string | number | null;
  targetId: string | number;
};

export type AdoQueryResult<T extends AdoWorkItemLike = AdoWorkItemLike> = {
  queryType?: string;
  items?: readonly T[];
  relations?: readonly AdoQueryRelation[];
};

/** Parse browser links, never arbitrary API URLs. Shared by the Portal and its UI. */
export function readAdoTarget(input: unknown, scopeUrl = ''): AdoTarget {
  let text = typeof input === 'string' ? input.trim() : '';
  if (/^[1-9]\d{0,9}$/.test(text)) {
    if (!scopeUrl) throw new Error('输入工单编号时，请选择组织/项目，或粘贴完整工单链接');
    const scope = readAdoTarget(scopeUrl);
    text = `https://dev.azure.com/${encodeURIComponent(scope.organization)}/${encodeURIComponent(scope.project)}/_workitems/edit/${text}`;
  }
  if (!text || text.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(text)) {
    throw new Error('请输入有效的 Azure DevOps 链接');
  }
  let url: URL;
  let parts: string[];
  try {
    url = new URL(text);
    parts = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent);
  } catch {
    throw new Error('Azure DevOps 链接格式不正确');
  }
  const legacy = /^([a-z0-9][a-z0-9-]{0,99})\.visualstudio\.com$/i.exec(url.hostname);
  if (legacy) {
    if (
      parts[0]?.toLowerCase() === 'defaultcollection'
      && ['_queries', '_workitems'].includes(parts[2]?.toLowerCase() ?? '')
    ) {
      parts.shift();
    }
    parts.unshift(legacy[1]);
  }
  if (
    url.protocol !== 'https:'
    || (url.hostname !== 'dev.azure.com' && !legacy)
    || url.port
    || url.username
    || url.password
    || ![4, 5].includes(parts.length)
    || parts.some((part) => !part || /[/\\?#\u0000-\u001f\u007f]/.test(part) || part === '.' || part === '..')
  ) {
    throw new Error('仅支持 dev.azure.com 或 <组织>.visualstudio.com 上的 Query 或 Work Item 页面链接');
  }
  const [organization, project, section, action, id] = parts;
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/i.test(organization) || project.length > 128) {
    throw new Error('组织或项目名称格式不正确');
  }
  const kind: 'query' | 'item' | '' =
    section.toLowerCase() === '_queries' && action.toLowerCase() === 'query'
      ? 'query'
      : section.toLowerCase() === '_workitems' && action.toLowerCase() === 'edit'
        ? 'item'
        : '';
  if (kind === 'query' && [...url.searchParams.keys()].some((key) => key.toLowerCase() === 'tempqueryid')) {
    throw new Error(
      '这是临时查询（tempQueryId），不能作为已保存的 Query 添加。请先在 ADO 中「另存为」到 My Queries 或 Shared Queries，再复制保存后的 Query 链接。',
    );
  }
  if (
    kind !== 'query' && kind !== 'item'
  ) {
    throw new Error('Query ID 或 Work Item 编号格式不正确');
  }
  if (
    kind === 'query'
      ? !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id ?? '')
      : !/^[1-9]\d{0,9}$/.test(id ?? '') || Number(id) > 2147483647
  ) {
    throw new Error('Query ID 或 Work Item 编号格式不正确');
  }
  const normalizedOrg = organization.toLowerCase();
  const normalizedId = (id ?? '').toLowerCase();
  return {
    organization: normalizedOrg,
    project,
    kind,
    id: normalizedId,
    url: `https://dev.azure.com/${normalizedOrg}/${encodeURIComponent(project)}/${kind === 'query' ? '_queries/query' : '_workitems/edit'}/${normalizedId}`,
  };
}

/** Project/organization choices for numeric IDs; never infer a scope across organizations. */
export function adoScopes(links: readonly { url: string }[] = []): AdoScope[] {
  const scopes = new Map<string, AdoScope>();
  for (const link of links) {
    const target = readAdoTarget(link.url);
    const key = `${target.organization}/${target.project}`;
    if (!scopes.has(key)) scopes.set(key, { label: key, url: target.url });
  }
  return [...scopes.values()];
}

/** Preserve query order and graph edges; cycles and multi-parent links must not recurse forever. */
export function adoRows<T extends AdoWorkItemLike>(
  result?: AdoQueryResult<T> | null,
): Array<{ item: T; depth: number }> {
  const items = result?.items ?? [];
  if (result?.queryType !== 'tree') return items.map((item) => ({ item, depth: 0 }));
  const byId = new Map<string | number, T>(items.map((item) => [item.id, item]));
  const children = new Map<string | number, Array<string | number>>();
  const childIds = new Set<string | number>();
  const roots: Array<string | number> = [];
  for (const relation of result.relations ?? []) {
    if (!byId.has(relation.targetId)) continue;
    if (!relation.sourceId || !byId.has(relation.sourceId)) {
      roots.push(relation.targetId);
    } else {
      childIds.add(relation.targetId);
      const list = children.get(relation.sourceId);
      if (list) list.push(relation.targetId);
      else children.set(relation.sourceId, [relation.targetId]);
    }
  }
  const rows: Array<{ item: T; depth: number }> = [];
  const seen = new Set<string | number>();
  const visit = (id: string | number, depth: number) => {
    if (seen.has(id)) return;
    const item = byId.get(id);
    if (!item) return;
    seen.add(id);
    rows.push({ item, depth: Math.min(depth, 12) });
    for (const child of children.get(id) ?? []) visit(child, depth + 1);
  };
  for (const id of [...roots, ...items.filter((item) => !childIds.has(item.id)).map((item) => item.id)]) {
    visit(id, 0);
  }
  for (const item of items) {
    if (!seen.has(item.id)) visit(item.id, 0);
  }
  return rows;
}
