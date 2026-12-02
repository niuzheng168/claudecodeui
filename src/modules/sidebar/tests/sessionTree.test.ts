import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildSessionTree, countDescendants, findAncestorIds } from '@/modules/sidebar/utils/sessionTree';

type Row = {
  id: string;
  parentSessionId?: string | null;
};

const accessors = {
  getId: (row: Row) => row.id,
  getParentId: (row: Row) => row.parentSessionId,
};

test('buildSessionTree preserves parent recency root ordering and nests multi-level children', () => {
  const rows: Row[] = [
    { id: 'root-new', parentSessionId: null },
    { id: 'child-fresh-under-old', parentSessionId: 'root-old' },
    { id: 'root-old', parentSessionId: null },
    { id: 'grandchild', parentSessionId: 'child-fresh-under-old' },
    { id: 'child-second-under-old', parentSessionId: 'root-old' },
    { id: 'orphan', parentSessionId: 'archived-or-missing-parent' },
  ];

  const forest = buildSessionTree(rows, accessors);
  assert.deepEqual(
    forest.map((node) => node.id),
    ['root-new', 'root-old', 'orphan'],
  );
  assert.deepEqual(
    forest[1].children.map((node) => node.id),
    ['child-fresh-under-old', 'child-second-under-old'],
  );
  assert.deepEqual(
    forest[1].children[0].children.map((node) => node.id),
    ['grandchild'],
  );
  assert.equal(forest[1].children[0].depth, 1);
  assert.equal(forest[1].children[0].children[0].depth, 2);
  assert.equal(countDescendants(forest[0]), 0);
  assert.equal(countDescendants(forest[1]), 3);
  assert.equal(countDescendants(forest[1].children[0]), 1);
});

test('buildSessionTree breaks cycles and self-links without dropping any session', () => {
  const rows: Row[] = [
    { id: 'a', parentSessionId: 'b' },
    { id: 'b', parentSessionId: 'a' },
    { id: 'self', parentSessionId: 'self' },
    { id: 'c', parentSessionId: 'd' },
    { id: 'd', parentSessionId: 'e' },
    { id: 'e', parentSessionId: 'c' },
  ];

  const forest = buildSessionTree(rows, accessors);
  const visited: string[] = [];
  const walk = (nodes: typeof forest) => {
    for (const node of nodes) {
      visited.push(node.id);
      walk(node.children);
    }
  };
  walk(forest);
  assert.deepEqual(visited.sort(), ['a', 'b', 'c', 'd', 'e', 'self']);
});

test('findAncestorIds returns nearest parent first up to root and handles missing ids or cycles', () => {
  const rows: Row[] = [
    { id: 'root', parentSessionId: null },
    { id: 'child', parentSessionId: 'root' },
    { id: 'grand', parentSessionId: 'child' },
    { id: 'great', parentSessionId: 'grand' },
  ];

  assert.deepEqual(findAncestorIds(rows, accessors, 'great'), ['grand', 'child', 'root']);
  assert.deepEqual(findAncestorIds(rows, accessors, 'root'), []);
  assert.deepEqual(findAncestorIds(rows, accessors, 'unknown'), []);
  assert.deepEqual(findAncestorIds(rows, accessors, null), []);
});
