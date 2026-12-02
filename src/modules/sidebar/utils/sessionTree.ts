export type SessionTreeNode<T> = {
  item: T;
  id: string;
  parentId: string | null;
  depth: number;
  children: SessionTreeNode<T>[];
};

type SessionTreeAccessors<T> = {
  getId: (item: T) => string;
  getParentId: (item: T) => string | null | undefined;
};

const normalizeParentId = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Resolves each item's effective in-list parent while breaking cycles and
 * ignoring missing or self-referential parents. Every unique item id appears
 * exactly once.
 */
function resolveEffectiveParents<T>(
  items: readonly T[],
  { getId, getParentId }: SessionTreeAccessors<T>,
): {
  orderedIds: string[];
  itemById: Map<string, T>;
  parentById: Map<string, string | null>;
} {
  const orderedIds: string[] = [];
  const itemById = new Map<string, T>();
  const rawParentById = new Map<string, string | null>();

  for (const item of items) {
    const id = getId(item);
    if (!id || itemById.has(id)) {
      continue;
    }
    orderedIds.push(id);
    itemById.set(id, item);
    const parentId = normalizeParentId(getParentId(item));
    rawParentById.set(id, parentId && parentId !== id ? parentId : null);
  }

  const parentById = new Map<string, string | null>();
  for (const id of orderedIds) {
    const candidate = rawParentById.get(id) ?? null;
    if (!candidate || !itemById.has(candidate)) {
      parentById.set(id, null);
      continue;
    }

    // Walk up already-accepted edges from `candidate`. Rejecting any edge that
    // leads back to `id` guarantees a forest with zero cycles and zero drops.
    let createsCycle = false;
    let cursor: string | null = candidate;
    const seen = new Set<string>([id]);
    while (cursor) {
      if (seen.has(cursor)) {
        createsCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = parentById.get(cursor) ?? null;
    }

    parentById.set(id, createsCycle ? null : candidate);
  }

  return { orderedIds, itemById, parentById };
}

/**
 * Builds a parent-child session forest from an already-sorted flat session
 * list. Root order preserves the input order (parent recency), and children
 * under each parent preserve their relative input order as well.
 */
export function buildSessionTree<T>(
  items: readonly T[],
  accessors: SessionTreeAccessors<T>,
): SessionTreeNode<T>[] {
  if (items.length === 0) {
    return [];
  }

  const { orderedIds, itemById, parentById } = resolveEffectiveParents(items, accessors);
  const childIdsByParent = new Map<string, string[]>();
  const rootIds: string[] = [];

  for (const id of orderedIds) {
    const parentId = parentById.get(id) ?? null;
    if (!parentId) {
      rootIds.push(id);
      continue;
    }
    const siblings = childIdsByParent.get(parentId);
    if (siblings) {
      siblings.push(id);
    } else {
      childIdsByParent.set(parentId, [id]);
    }
  }

  const buildNode = (id: string, depth: number): SessionTreeNode<T> => {
    const childIds = childIdsByParent.get(id) ?? [];
    return {
      item: itemById.get(id) as T,
      id,
      parentId: parentById.get(id) ?? null,
      depth,
      children: childIds.map((childId) => buildNode(childId, depth + 1)),
    };
  };

  return rootIds.map((rootId) => buildNode(rootId, 0));
}

/**
 * Returns every in-list ancestor id of `targetId`, nearest parent first, so a
 * collapsed subtree can auto-expand when one of its descendants is selected.
 */
export function findAncestorIds<T>(
  items: readonly T[],
  accessors: SessionTreeAccessors<T>,
  targetId: string | null | undefined,
): string[] {
  if (!targetId || items.length === 0) {
    return [];
  }

  const { itemById, parentById } = resolveEffectiveParents(items, accessors);
  if (!itemById.has(targetId)) {
    return [];
  }

  const ancestors: string[] = [];
  const seen = new Set<string>([targetId]);
  let cursor = parentById.get(targetId) ?? null;
  while (cursor && !seen.has(cursor)) {
    ancestors.push(cursor);
    seen.add(cursor);
    cursor = parentById.get(cursor) ?? null;
  }

  return ancestors;
}

/**
 * Counts every descendant beneath `node` so collapsed parent badges accurately
 * report how many nested sessions (including grandchildren) are hidden.
 */
export function countDescendants<T>(node: SessionTreeNode<T>): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countDescendants(child);
  }
  return total;
}
