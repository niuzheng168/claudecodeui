import type { ReactNode } from 'react';

export type PaletteGroupId =
  | 'preview'
  | 'actions'
  | 'workspace'
  | 'views'
  | 'projects'
  | 'sessions'
  | 'messages'
  | 'files'
  | 'commits'
  | 'branches'
  | 'git'
  | 'machines'
  | 'shared'
  | 'machine-settings';

export type PaletteItem = {
  id: string;
  group: PaletteGroupId;
  groupLabel: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: 'default' | 'online' | 'offline' | 'waiting' | 'running';
  keywords?: readonly string[];
  /** Found for this very search by something else than its texts. */
  isMatch?: boolean;
  icon: ReactNode;
  onSelect: () => void;
};

const GROUP_ORDER: readonly PaletteGroupId[] = [
  'preview',
  'actions',
  'workspace',
  'views',
  'projects',
  'sessions',
  'messages',
  'files',
  'commits',
  'branches',
  'git',
  'machines',
  'shared',
  'machine-settings',
];

/** How many of a group to list at once; the rest show as the search narrows. */
const GROUP_LIMITS: Partial<Record<PaletteGroupId, { browse: number; search: number }>> = {
  sessions: { browse: 8, search: 20 },
  messages: { browse: 0, search: 10 },
  files: { browse: 0, search: 12 },
  commits: { browse: 0, search: 8 },
  branches: { browse: 0, search: 8 },
};

export function searchTokens(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesTokens(item: PaletteItem, tokens: readonly string[]): boolean {
  if (item.isMatch || tokens.length === 0) return true;
  const corpus = [item.label, item.subtitle ?? '', item.badge ?? '', ...(item.keywords ?? [])]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => corpus.includes(token));
}

export type PaletteSection = { group: PaletteGroupId; label: string; items: PaletteItem[] };

/** The groups a search leaves, each cut to what fits. */
export function paletteSections(items: readonly PaletteItem[], tokens: readonly string[]): PaletteSection[] {
  const byGroup = new Map<PaletteGroupId, PaletteItem[]>();
  for (const item of items) {
    const bucket = byGroup.get(item.group) ?? [];
    const limits = GROUP_LIMITS[item.group];
    if (limits && bucket.length >= (tokens.length > 0 ? limits.search : limits.browse)) continue;
    if (!matchesTokens(item, tokens)) continue;
    bucket.push(item);
    byGroup.set(item.group, bucket);
  }
  return GROUP_ORDER.flatMap((group) => {
    const list = byGroup.get(group);
    return list?.length ? [{ group, label: list[0].groupLabel, items: list }] : [];
  });
}
