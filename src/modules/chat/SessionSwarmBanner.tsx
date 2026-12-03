import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  MessageSquare,
  Network,
  RefreshCw,
  Users,
  X,
} from 'lucide-react';

import type {
  AntigravitySwarmMember,
  AntigravitySwarmMemberMessage,
  AntigravitySwarmSnapshot,
} from '@/shared/types';

type SessionSwarmBannerProps = {
  swarm: AntigravitySwarmSnapshot | null;
  loading: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onRefresh: () => void;
  onLoadMemberMessages: (memberName: string) => Promise<AntigravitySwarmMemberMessage[]>;
};

type SwarmTab = 'board' | 'members' | 'overview';

function renderMentionText(text: string) {
  const parts = text.split(/(@#?[A-Za-z0-9][A-Za-z0-9_-]*)/g);
  return parts.map((part, index) => {
    if (part.startsWith('@')) {
      return (
        <span
          key={index}
          className="rounded bg-primary/15 px-1 py-0.5 font-medium text-primary"
        >
          {part}
        </span>
      );
    }
    return <span key={index}>{part}</span>;
  });
}

function statusPillClasses(status: AntigravitySwarmMember['status']): string {
  switch (status) {
    case 'working':
      return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
    case 'waiting':
      return 'bg-muted text-muted-foreground';
    case 'stopped':
      return 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
    case 'killed':
      return 'bg-rose-500/15 text-rose-600 dark:text-rose-400';
  }
}

/**
 * Antigravity Desktop-style live Swarm banner and expandable Swarm Board
 * (Message Board, Roster + Worker Transcript Inspector, and optional Overview).
 */
export function SessionSwarmBanner({
  swarm,
  loading,
  expanded,
  onToggleExpanded,
  onRefresh,
  onLoadMemberMessages,
}: SessionSwarmBannerProps) {
  const { t } = useTranslation('chat');
  const [activeTab, setActiveTab] = useState<SwarmTab>('board');
  const [selectedChannel, setSelectedChannel] = useState<string>('all');
  const [selectedMember, setSelectedMember] = useState<string | null>(null);
  const [memberMessages, setMemberMessages] = useState<AntigravitySwarmMemberMessage[]>([]);
  const [memberLoading, setMemberLoading] = useState(false);

  const loadMember = useCallback(async (name: string) => {
    setSelectedMember(name);
    setMemberLoading(true);
    try {
      const messages = await onLoadMemberMessages(name);
      setMemberMessages(messages);
    } finally {
      setMemberLoading(false);
    }
  }, [onLoadMemberMessages]);

  // Refresh the inspected member's transcript whenever the swarm board advances.
  useEffect(() => {
    if (!expanded || !selectedMember || !swarm) return;
    let cancelled = false;
    void onLoadMemberMessages(selectedMember).then((messages) => {
      if (!cancelled) setMemberMessages(messages);
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, onLoadMemberMessages, selectedMember, swarm?.boardHead, swarm?.members.length]);

  const counts = useMemo(() => {
    const members = swarm?.members ?? [];
    let working = 0;
    let waiting = 0;
    let killed = 0;
    for (const member of members) {
      if (member.role === 'coordinator') continue;
      if (member.status === 'working') working += 1;
      else if (member.status === 'killed') killed += 1;
      else waiting += 1;
    }
    return { totalWorkers: working + waiting + killed, working, waiting, killed };
  }, [swarm]);

  const filteredPosts = useMemo(() => {
    const posts = swarm?.posts ?? [];
    if (selectedChannel === 'all') return posts;
    return posts.filter((post) => (post.channel || 'main') === selectedChannel);
  }, [selectedChannel, swarm]);

  if (!swarm && !expanded) return null;

  const hasOverview = Boolean(swarm?.overview);
  const effectiveTab: SwarmTab = activeTab === 'overview' && !hasOverview ? 'board' : activeTab;

  return (
    <section
      aria-label={t('swarm.title', { defaultValue: 'Swarm' })}
      className="shrink-0 border-b border-border/50 bg-card/70"
    >
      <div className="mx-auto flex w-full max-w-[54.25rem] items-center gap-2 px-4 py-2">
        <Network
          className={`h-4 w-4 shrink-0 ${counts.working > 0 ? 'text-emerald-500' : 'text-primary'}`}
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="truncate font-semibold text-foreground">
              {swarm?.title || t('swarm.title', { defaultValue: 'Swarm' })}
            </span>
            {swarm?.source === 'desktop' && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                Desktop
              </span>
            )}
            {swarm ? (
              <>
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  {counts.working > 0 && (
                    <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden />
                      {t('swarm.workingCount', { count: counts.working, defaultValue: '{{count}} working' })}
                    </span>
                  )}
                  {counts.waiting > 0 && (
                    <span>
                      {counts.working > 0 ? '· ' : ''}
                      {t('swarm.waitingCount', { count: counts.waiting, defaultValue: '{{count}} waiting' })}
                    </span>
                  )}
                  {counts.totalWorkers === 0 && (
                    <span>{t('swarm.noWorkersYet', { defaultValue: 'Coordinator ready' })}</span>
                  )}
                </span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {t('swarm.postsCount', { count: swarm.posts.length, defaultValue: '{{count}} posts' })}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground">
                {t('swarm.emptyHint', { defaultValue: 'No swarm in this conversation yet. Run /swarm <task> to start one.' })}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onToggleExpanded}
            aria-expanded={expanded}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 text-xs font-medium text-foreground hover:bg-accent"
          >
            <span>{t(expanded ? 'swarm.hideBoard' : 'swarm.openBoard', { defaultValue: expanded ? 'Hide Board' : 'Swarm Board' })}</span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={t('swarm.refresh', { defaultValue: 'Refresh swarm' })}
            title={t('swarm.refresh', { defaultValue: 'Refresh swarm' })}
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mx-auto w-full max-w-[54.25rem] border-t border-border/40 px-4 pb-3 pt-2">
          {!swarm ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {t('swarm.emptyBoard', {
                defaultValue: 'No active swarm in this conversation. Send /swarm <task> to spin up parallel workers on a shared board.',
              })}
            </p>
          ) : (
            <>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1" role="tablist" aria-label="Swarm views">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveTab === 'board'}
                    onClick={() => setActiveTab('board')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      effectiveTab === 'board'
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    <MessageSquare className="h-3.5 w-3.5" aria-hidden />
                    <span>{t('swarm.tabBoard', { defaultValue: 'Board' })}</span>
                    <span className="tabular-nums opacity-75">({swarm.posts.length})</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveTab === 'members'}
                    onClick={() => setActiveTab('members')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      effectiveTab === 'members'
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    <Users className="h-3.5 w-3.5" aria-hidden />
                    <span>{t('swarm.tabMembers', { defaultValue: 'Members' })}</span>
                    <span className="tabular-nums opacity-75">({swarm.members.length})</span>
                  </button>
                  {hasOverview && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveTab === 'overview'}
                      onClick={() => setActiveTab('overview')}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        effectiveTab === 'overview'
                          ? 'bg-primary/15 text-primary'
                          : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      <span>{t('swarm.tabOverview', { defaultValue: 'Overview' })}</span>
                    </button>
                  )}
                </div>

                {effectiveTab === 'board' && swarm.channels.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {['all', ...swarm.channels].map((channel) => (
                      <button
                        key={channel}
                        type="button"
                        onClick={() => setSelectedChannel(channel)}
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          selectedChannel === channel
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {channel === 'all' ? t('swarm.allChannels', { defaultValue: 'All' }) : `#${channel}`}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {effectiveTab === 'board' && (
                <div className="max-h-72 space-y-1.5 overflow-y-auto rounded-md border border-border/50 bg-background/60 p-2.5">
                  {filteredPosts.length === 0 ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">
                      {t('swarm.noPosts', { defaultValue: 'No messages posted to the board yet.' })}
                    </p>
                  ) : (
                    filteredPosts.map((post) => {
                      const isDone = /\[done\]/i.test(post.text);
                      const isStall = /\[stall\]/i.test(post.text);
                      return (
                        <div
                          key={post.seq}
                          className="rounded-md border border-border/40 bg-card/60 px-2.5 py-2 text-xs"
                        >
                          <div className="mb-1 flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[10px] text-muted-foreground">#{post.seq}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveTab('members');
                                void loadMember(post.agent);
                              }}
                              className={`rounded px-1.5 py-0.5 font-semibold hover:underline ${
                                post.agent === 'coordinator'
                                  ? 'bg-primary/15 text-primary'
                                  : 'bg-muted text-foreground'
                              }`}
                            >
                              @{post.agent}
                            </button>
                            {post.channel && post.channel !== 'main' && (
                              <span className="rounded bg-muted/80 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                                #{post.channel}
                              </span>
                            )}
                            {post.kind === 'brief' && (
                              <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                brief
                              </span>
                            )}
                            {isDone && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                done
                              </span>
                            )}
                            {isStall && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                stall
                              </span>
                            )}
                            {post.time && (
                              <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                                {post.time}
                              </span>
                            )}
                          </div>
                          <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90 [overflow-wrap:anywhere]">
                            {renderMentionText(post.text)}
                          </p>
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {effectiveTab === 'members' && (
                <div className="space-y-2">
                  <div className="grid max-h-60 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                    {swarm.members.map((member) => {
                      const isSelected = selectedMember === member.name;
                      return (
                        <button
                          key={member.name}
                          type="button"
                          onClick={() => void loadMember(member.name)}
                          className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left text-xs transition-colors ${
                            isSelected
                              ? 'border-primary/60 bg-primary/5'
                              : 'border-border/50 bg-background/60 hover:bg-accent/60'
                          }`}
                        >
                          <div className="flex w-full items-center gap-1.5">
                            <span className="truncate font-semibold text-foreground">@{member.name}</span>
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {member.role}
                            </span>
                            <span className={`ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${statusPillClasses(member.status)}`}>
                              {member.status === 'working' && (
                                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden />
                              )}
                              {member.status}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                            {member.model && <span className="font-mono">{member.model}</span>}
                            <span className="tabular-nums">{member.stepCount} steps</span>
                            {member.unreadCount > 0 && (
                              <span className="rounded bg-amber-500/15 px-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                {member.unreadCount} unread
                              </span>
                            )}
                          </div>
                          {member.lastError ? (
                            <p className="line-clamp-1 flex items-center gap-1 text-[11px] text-rose-600 dark:text-rose-400">
                              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
                              <span className="truncate">{member.lastError}</span>
                            </p>
                          ) : member.lastActivity ? (
                            <p className="line-clamp-1 w-full text-[11px] text-muted-foreground">
                              {member.lastActivity}
                            </p>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  {selectedMember && (
                    <div className="rounded-md border border-border/60 bg-background/80 p-2.5">
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-foreground">
                          {t('swarm.memberTranscript', {
                            member: selectedMember,
                            defaultValue: '@{{member}} transcript',
                          })}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void loadMember(selectedMember)}
                            disabled={memberLoading}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                            aria-label="Reload member transcript"
                          >
                            <RefreshCw className={`h-3 w-3 ${memberLoading ? 'animate-spin' : ''}`} aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedMember(null)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                            aria-label="Close member transcript"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </div>
                      </div>
                      <div className="max-h-48 space-y-1.5 overflow-y-auto text-xs">
                        {memberLoading && memberMessages.length === 0 ? (
                          <p className="py-3 text-center text-muted-foreground">
                            {t('swarm.loadingTranscript', { defaultValue: 'Loading transcript…' })}
                          </p>
                        ) : memberMessages.length === 0 ? (
                          <p className="py-3 text-center text-muted-foreground">
                            {t('swarm.noMemberTranscript', { defaultValue: 'No transcript steps recorded yet.' })}
                          </p>
                        ) : (
                          memberMessages.map((entry) => (
                            <div
                              key={`${entry.stepIndex}-${entry.type}`}
                              className="rounded border border-border/40 bg-card/50 px-2 py-1.5"
                            >
                              <div className="mb-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                <span className="font-mono">#{entry.stepIndex}</span>
                                <span className="font-medium uppercase">{entry.source}</span>
                                {entry.toolNames && entry.toolNames.length > 0 && (
                                  <span className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                                    {entry.toolNames.join(', ')}
                                  </span>
                                )}
                              </div>
                              {entry.content && (
                                <p className="whitespace-pre-wrap break-words text-foreground/90 [overflow-wrap:anywhere]">
                                  {entry.content}
                                </p>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {effectiveTab === 'overview' && swarm.overview && (
                <div className="max-h-72 space-y-2 overflow-y-auto rounded-md border border-border/50 bg-background/60 p-3 text-xs">
                  {swarm.overview.headline && (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold text-foreground">{swarm.overview.headline}</p>
                      {swarm.overview.phase && (
                        <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                          {swarm.overview.phase.label}
                        </span>
                      )}
                    </div>
                  )}
                  {swarm.overview.attention && swarm.overview.attention.length > 0 && (
                    <div className="space-y-1">
                      {swarm.overview.attention.map((item) => (
                        <div key={item.id} className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5">
                          <div className="font-medium text-foreground">{item.title}</div>
                          {item.why && <div className="text-[11px] text-muted-foreground">{item.why}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                  {swarm.overview.workstreams && swarm.overview.workstreams.length > 0 && (
                    <div className="space-y-1">
                      {swarm.overview.workstreams.map((ws) => (
                        <div key={ws.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/40 bg-card/60 px-2.5 py-1.5">
                          <div className="min-w-0">
                            <span className="font-medium text-foreground">{ws.title}</span>
                            {ws.note && <p className="text-[11px] text-muted-foreground">{ws.note}</p>}
                          </div>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {ws.state}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
