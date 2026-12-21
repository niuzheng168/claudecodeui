import type { EditorTab, EditorTabId, TabDisplayMeta } from '@/modules/code-editor/types/editorTabs';
import { normalizeRootKey, normalizeTabPath } from '@/modules/code-editor/utils/tabIdentity';

const MAX_DISAMBIGUATION_SEGMENTS = 3;

function getParentSegmentsReversed(filePath: string): string[] {
  const normalized = normalizeTabPath(filePath);
  const parts = normalized.split('/').filter((segment) => segment.length > 0);
  // Drop filename itself, keep parent directories nearest-first.
  if (parts.length <= 1) {
    return [];
  }
  return parts.slice(0, -1).reverse();
}

function getRootSignature(tab: EditorTab): string {
  const rootKey = normalizeRootKey(tab.file.nodeId, tab.file.fileApiBasePath, tab.file.rootKey);
  const explicit = (tab.file.fileRootBadge ?? tab.file.fileRootLabel ?? '').trim();
  if (explicit) {
    return `${rootKey}::${explicit}`;
  }
  const projectScope = (tab.file.projectId ?? '').trim();
  return `${rootKey}::${projectScope}`;
}

function extractRootBadgeText(
  tab: EditorTab,
  shareSameFirstSegment: boolean,
  firstSegmentCounts: ReadonlyMap<string, number>,
): string | null {
  const explicitBadge = tab.file.fileRootBadge?.trim();
  if (explicitBadge) {
    return explicitBadge;
  }

  const label = tab.file.fileRootLabel?.trim();
  if (label) {
    const parts = label.split(/\s*·\s*/).map((part) => part.trim()).filter(Boolean);
    if (parts.length === 1) {
      return parts[0];
    }
    if (parts.length >= 2) {
      if (shareSameFirstSegment) {
        // Same machine across tabs: show repo@branch or repo.
        return parts.slice(1).join('@');
      }
      if ((firstSegmentCounts.get(parts[0]) ?? 0) > 1) {
        // Multiple roots on the same machine alongside other machines: disambiguate with machine·repo.
        return `${parts[0]}·${parts[1]}`;
      }
      return parts[0];
    }
  }

  const rootKey = normalizeRootKey(tab.file.nodeId, tab.file.fileApiBasePath, tab.file.rootKey);
  if (rootKey !== 'standalone') {
    return rootKey;
  }

  return null;
}

function buildTooltip(tab: EditorTab): string {
  const base = [tab.file.fileRootLabel, tab.file.path].filter(Boolean).join(' · ');
  return tab.mode === 'diff' ? `${base} (Diff)` : base;
}

/**
 * Pure function computing per-tab display metadata:
 * 1. Shortest unique parent-directory suffix for tabs that share a filename
 *    across different paths (capped at 3 segments with `…/` prefix).
 * 2. Compact multi-root badge when open tabs span >= 2 distinct roots.
 * 3. Native tooltip text.
 */
export function computeTabDisambiguation(
  tabs: readonly EditorTab[],
): ReadonlyMap<EditorTabId, TabDisplayMeta> {
  const result = new Map<EditorTabId, TabDisplayMeta>();
  if (tabs.length === 0) {
    return result;
  }

  // 1. Multi-root badge eligibility
  const distinctRoots = new Set(tabs.map(getRootSignature));
  const showRootBadges = distinctRoots.size > 1;

  let shareSameFirstSegment = false;
  const firstSegmentCounts = new Map<string, number>();
  if (showRootBadges) {
    const uniqueRootLabels = new Set<string>();
    const firstSegments = new Set<string>();
    for (const tab of tabs) {
      const label = tab.file.fileRootLabel?.trim();
      if (!label) continue;
      if (!uniqueRootLabels.has(label)) {
        uniqueRootLabels.add(label);
        const first = label.split(/\s*·\s*/)[0]?.trim();
        if (first) {
          firstSegments.add(first);
          firstSegmentCounts.set(first, (firstSegmentCounts.get(first) ?? 0) + 1);
        }
      }
    }
    shareSameFirstSegment = uniqueRootLabels.size > 1 && firstSegments.size === 1;
  }

  // 2. Group tabs by lowercase filename for parent-directory disambiguation
  const byFileName = new Map<string, EditorTab[]>();
  for (const tab of tabs) {
    const key = tab.file.name.toLowerCase();
    const list = byFileName.get(key);
    if (list) {
      list.push(tab);
    } else {
      byFileName.set(key, [tab]);
    }
  }

  const disambiguationByPath = new Map<string, string | null>();
  for (const group of byFileName.values()) {
    const uniquePaths = Array.from(new Set(group.map((tab) => normalizeTabPath(tab.file.path))));
    if (uniquePaths.length <= 1) {
      for (const path of uniquePaths) {
        disambiguationByPath.set(path, null);
      }
      continue;
    }

    const segmentsByPath = new Map<string, string[]>(
      uniquePaths.map((path) => [path, getParentSegmentsReversed(path)]),
    );

    for (const path of uniquePaths) {
      const segments = segmentsByPath.get(path) ?? [];
      if (segments.length === 0) {
        disambiguationByPath.set(path, null);
        continue;
      }

      let chosenDepth = segments.length;
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(0, depth).reverse().join('/');
        let hasCollision = false;
        for (const otherPath of uniquePaths) {
          if (otherPath === path) continue;
          const otherSegments = segmentsByPath.get(otherPath) ?? [];
          const otherCandidate = otherSegments.slice(0, depth).reverse().join('/');
          if (otherCandidate === candidate) {
            hasCollision = true;
            break;
          }
        }
        if (!hasCollision) {
          chosenDepth = depth;
          break;
        }
      }

      if (chosenDepth > MAX_DISAMBIGUATION_SEGMENTS) {
        const tail = segments.slice(0, MAX_DISAMBIGUATION_SEGMENTS).reverse().join('/');
        disambiguationByPath.set(path, `…/${tail}`);
      } else {
        disambiguationByPath.set(path, segments.slice(0, chosenDepth).reverse().join('/'));
      }
    }
  }

  // 3. Assemble display meta per tab
  for (const tab of tabs) {
    const normalizedPath = normalizeTabPath(tab.file.path);
    const disambiguation = disambiguationByPath.get(normalizedPath) ?? null;
    const rootBadge = showRootBadges
      ? extractRootBadgeText(tab, shareSameFirstSegment, firstSegmentCounts)
      : null;

    result.set(tab.id, {
      disambiguation,
      rootBadge,
      tooltip: buildTooltip(tab),
    });
  }

  return result;
}
