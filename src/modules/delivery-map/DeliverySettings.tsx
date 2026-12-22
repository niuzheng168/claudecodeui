import { Link2, Loader2, Users } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { splitPullRequestLinks, type SessionPullRequestsState, type usePrReviewChat } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import type { PrReviewChat } from '@/shared/types';
import { cn } from '@/shared/utils';

const FIELD = 'min-w-0 flex-1 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary/60';
const SUBMIT = 'inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50';
const LINK = 'font-medium text-primary hover:underline disabled:opacity-50';

/** Rendered by DeliveryMap: links PRs the session did not create itself. */
export function LinkPullRequestsForm({ state }: { state: SessionPullRequestsState }) {
  const { t } = useTranslation();
  // The links typed so far.
  const [input, setInput] = useState('');
  // Whether they are being linked.
  const [busy, setBusy] = useState(false);
  // What the node said were not PR links.
  const [invalid, setInvalid] = useState<string[]>([]);
  const placeholder = t('sessionPullRequests.link.placeholder', { defaultValue: 'Paste PR links to link them to this session' });

  const submit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    const urls = splitPullRequestLinks(input);
    if (urls.length === 0 || busy) return;
    setBusy(true);
    setInvalid([]);
    const result = await state.linkPullRequests(urls);
    setBusy(false);
    if (result) {
      setInput('');
      setInvalid(result.invalid);
    }
  };

  return (
    <form onSubmit={(event) => { void submit(event); }} className="space-y-1.5">
      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <Link2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        {t('deliveryMap.link')}
      </h3>
      <div className="flex items-start gap-1.5">
        {/* A textarea, because a text input drops the line breaks between pasted links. */}
        <textarea
          rows={input.includes('\n') ? 3 : 1}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) void submit(event);
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          className={cn(FIELD, 'min-h-8 resize-none py-1.5 leading-[18px]')}
        />
        <button type="submit" disabled={busy || !input.trim()} className={SUBMIT}>
          {busy && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
          <span>{t('sessionPullRequests.link.submit', { defaultValue: 'Link' })}</span>
        </button>
      </div>
      {invalid.length > 0 && (
        <p className="break-words text-xs text-red-700 dark:text-red-300">
          {t('sessionPullRequests.link.invalid', { links: invalid.join(', '), defaultValue: `Not PR links: ${invalid.join(', ')}` })}
        </p>
      )}
    </form>
  );
}

/** Rendered by DeliveryMap: the Teams group chat ready PRs are posted to for review. `focus` counts requests to edit it from elsewhere on the map. */
export function ReviewChatSetting({ reviewChat, focus }: { reviewChat: ReturnType<typeof usePrReviewChat>; focus: number }) {
  const { t } = useTranslation();
  // Whether the chat's name is being typed, and what it says so far.
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState('');
  // The chats to pick from when several share that name.
  const [candidates, setCandidates] = useState<PrReviewChat[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { chat } = reviewChat;

  const edit = () => {
    setEditing(true);
    setInput(chat?.topic ?? '');
    setCandidates([]);
  };
  useEffect(() => {
    if (focus > 0) {
      setEditing(true);
      setCandidates([]);
    }
  }, [focus]);
  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing, focus]);

  const submit = async (event: FormEvent | React.MouseEvent, chatId?: string) => {
    event.preventDefault();
    const topic = input.trim();
    if (!topic) return;
    const found = await reviewChat.save(topic, chatId);
    if (found && found.length > 1) setCandidates(found);
    else if (found) {
      setCandidates([]);
      setEditing(false);
    }
  };
  const placeholder = t('sessionPullRequests.reviewChat.placeholder', { defaultValue: 'Group chat name' });

  return (
    <div className="space-y-1.5 text-xs text-muted-foreground">
      <div className="flex min-h-4 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <Users className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <h3 className="font-semibold text-foreground">{t('sessionPullRequests.reviewChat.label', { defaultValue: 'Teams review chat:' })}</h3>
        <span className={cn('min-w-0 truncate', chat && 'text-foreground')}>
          {chat?.topic || (reviewChat.loaded ? t('sessionPullRequests.reviewChat.none', { defaultValue: 'not set' }) : '…')}
        </span>
        {!editing && (
          <button type="button" onClick={edit} className={LINK}>
            {chat
              ? t('sessionPullRequests.reviewChat.change', { defaultValue: 'Change' })
              : t('sessionPullRequests.reviewChat.set', { defaultValue: 'Set' })}
          </button>
        )}
        {chat && !editing && (
          <button type="button" disabled={reviewChat.saving} onClick={() => { void reviewChat.clear(); }} className={LINK}>
            {t('sessionPullRequests.reviewChat.clear', { defaultValue: 'Clear' })}
          </button>
        )}
      </div>
      {editing ? (
        <form onSubmit={(event) => { void submit(event); }} className="flex items-center gap-1.5">
          <input ref={inputRef} type="text" value={input} onChange={(event) => setInput(event.target.value)} placeholder={placeholder} aria-label={placeholder} className={cn(FIELD, 'h-8')} />
          <button type="submit" disabled={reviewChat.saving || !input.trim()} className={SUBMIT}>
            {reviewChat.saving && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
            <span>{t('sessionPullRequests.reviewChat.save', { defaultValue: 'Save' })}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(false);
              setCandidates([]);
            }}
            className="h-8 shrink-0 px-1 hover:text-foreground"
          >
            {t('buttons.cancel', { defaultValue: 'Cancel' })}
          </button>
        </form>
      ) : (
        <p className="leading-relaxed">
          {t('sessionPullRequests.reviewChat.hint', {
            defaultValue: 'Auto-Land posts a PR there once its CI passes and it needs approval, and again when new commits need a fresh approval.',
          })}
        </p>
      )}
      {editing && candidates.length > 1 && (
        <div className="flex flex-col gap-0.5">
          <span>{t('sessionPullRequests.reviewChat.pick', { defaultValue: 'Several chats have that name; pick one:' })}</span>
          {candidates.map((candidate) => (
            <button
              key={candidate.chatId}
              type="button"
              onClick={(event) => { void submit(event, candidate.chatId); }}
              className="truncate rounded px-1.5 py-0.5 text-left text-foreground hover:bg-accent"
              title={candidate.chatId}
            >
              {candidate.topic} <span className="text-muted-foreground">({candidate.chatId.slice(3, 11)}…)</span>
            </button>
          ))}
        </div>
      )}
      {reviewChat.error && <p className="text-red-700 dark:text-red-300">{reviewChat.error}</p>}
      {reviewChat.loaded && !reviewChat.available && (
        <p>{t('sessionPullRequests.reviewChat.unavailable', { defaultValue: 'Agency is not installed on this machine, so it cannot post to Teams.' })}</p>
      )}
    </div>
  );
}
