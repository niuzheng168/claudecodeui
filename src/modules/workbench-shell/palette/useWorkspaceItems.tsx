import { useMemo } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  FileText,
  GitCommit,
  GitMerge,
  Globe,
  MessageSquare,
  PanelTop,
  RefreshCw,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  WORKSPACE_TABS,
  useBranchesSource,
  useCommitsSource,
  useFilesSource,
  useGitActions,
  useSessionMessageSearch,
} from '@/modules/command-palette';
import type { WorkspacePalette } from '@/modules/command-palette';
import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PaletteItem } from '@/modules/workbench-shell/palette/paletteItems';
import { SETTINGS_MAIN_TABS } from '@/shared/constants';
import type { SettingsMainTab } from '@/shared/types';
import { getPortPreviewHref, parsePortPreviewInput } from '@/shared/utils';

const SETTINGS_LABEL_KEYS: Partial<Record<SettingsMainTab, string>> = { api: 'apiTokens' };

/**
 * What the palette offers in the workspace on screen: its tabs, files, commits,
 * branches, Git actions, what was said in the project's sessions, a port of the
 * machine and the machine's settings. Rendered inside that machine's transport,
 * which the sources of CloudCLI's own palette ask.
 */
export function useWorkspaceItems(workspace: WorkspacePalette | null, machine: string, query: string): PaletteItem[] {
  const { t } = useTranslation();
  const actions = useWorkbenchActions();
  const project = workspace?.project ?? null;
  const projectId = project?.projectId;
  const isSearching = Boolean(query.trim());
  const messages = useSessionMessageSearch(projectId, query, isSearching);
  const files = useFilesSource(projectId, isSearching);
  const commits = useCommitsSource(projectId, isSearching);
  const branches = useBranchesSource(projectId, isSearching);
  const { fetch, pull, push, checkout } = useGitActions(projectId);

  return useMemo<PaletteItem[]>(() => {
    if (!workspace) return [];
    const { transport, showTab, openFile, openSettings } = workspace;
    const items: PaletteItem[] = [];

    const previewAddress = parsePortPreviewInput(query, transport.basePath);
    if (previewAddress) {
      items.push({
        id: 'preview:port',
        group: 'preview',
        groupLabel: t('commandPalette.groupPortPreview'),
        label: t('commandPalette.openPortPreview', {
          address: previewAddress.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        }),
        subtitle: machine,
        isMatch: true,
        icon: <Globe className="h-4 w-4" aria-hidden />,
        onSelect: () => {
          window.open(getPortPreviewHref(previewAddress, transport.basePath) ?? previewAddress, '_blank', 'noopener');
        },
      });
    }

    if (project) {
      for (const tab of WORKSPACE_TABS) {
        items.push({
          id: `workspace:${tab.id}`,
          group: 'workspace',
          groupLabel: '当前工作区',
          label: t(tab.labelKey),
          subtitle: `${project.displayName} · ${machine}`,
          keywords: [tab.keywords],
          icon: <PanelTop className="h-4 w-4" aria-hidden />,
          onSelect: () => showTab(tab.id),
        });
      }
    }

    for (const match of messages) {
      items.push({
        id: `message:${match.sessionId}`,
        group: 'messages',
        groupLabel: '会话内容',
        label: match.label,
        subtitle: match.snippet,
        isMatch: true,
        icon: <MessageSquare className="h-4 w-4" aria-hidden />,
        onSelect: () => actions.openSession(transport.nodeId, match.sessionId),
      });
    }

    for (const file of files) {
      items.push({
        id: `file:${file.path}`,
        group: 'files',
        groupLabel: t('commandPalette.groupFiles'),
        label: file.name,
        subtitle: file.path,
        icon: <FileText className="h-4 w-4" aria-hidden />,
        onSelect: () => openFile(file.path),
      });
    }

    for (const commit of commits) {
      items.push({
        id: `commit:${commit.hash}`,
        group: 'commits',
        groupLabel: t('commandPalette.groupCommits'),
        label: commit.message,
        subtitle: `${commit.shortHash} · ${commit.author}`,
        icon: <GitCommit className="h-4 w-4" aria-hidden />,
        onSelect: () => showTab('git'),
      });
    }

    for (const branch of branches) {
      items.push({
        id: `branch:${branch.name}`,
        group: 'branches',
        groupLabel: t('commandPalette.groupBranches'),
        label: t('commandPalette.switchTo', { name: branch.name }),
        subtitle: `${project?.displayName ?? ''} · ${machine}`,
        icon: <GitMerge className="h-4 w-4" aria-hidden />,
        onSelect: () => {
          void checkout(branch.name);
          showTab('git');
        },
      });
    }

    if (projectId && isSearching) {
      const gitItems = [
        { id: 'fetch', labelKey: 'commandPalette.gitFetch', keywords: 'fetch remote 获取', icon: RefreshCw, run: fetch },
        { id: 'pull', labelKey: 'commandPalette.gitPull', keywords: 'pull merge upstream 拉取', icon: ArrowDownToLine, run: pull },
        { id: 'push', labelKey: 'commandPalette.gitPush', keywords: 'push origin remote 推送', icon: ArrowUpFromLine, run: push },
      ];
      for (const { id, labelKey, keywords, icon: Icon, run } of gitItems) {
        items.push({
          id: `git:${id}`,
          group: 'git',
          groupLabel: t('commandPalette.groupGit'),
          label: t(labelKey),
          subtitle: `${project?.displayName ?? ''} · ${machine}`,
          keywords: [keywords],
          icon: <Icon className="h-4 w-4" aria-hidden />,
          onSelect: () => {
            void run();
            showTab('git');
          },
        });
      }
    }

    if (isSearching) {
      for (const { id, label, keywords, icon: Icon } of SETTINGS_MAIN_TABS) {
        items.push({
          id: `machine-settings:${id}`,
          group: 'machine-settings',
          groupLabel: `${machine} 的设置`,
          label: t('commandPalette.settingsItem', {
            label: t(`settings:mainTabs.${SETTINGS_LABEL_KEYS[id] ?? id}`, { defaultValue: label }),
          }),
          keywords: ['settings', label, keywords],
          icon: <Icon className="h-4 w-4" />,
          onSelect: () => openSettings(id),
        });
      }
    }

    return items;
  }, [actions, branches, checkout, commits, fetch, files, isSearching, machine, messages, project, projectId, pull, push, query, t, workspace]);
}
