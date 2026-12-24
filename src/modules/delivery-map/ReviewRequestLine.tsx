import { Send, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ACTIVE_DRIVE_STATUSES, type SessionPullRequestsState, type usePrReviewChat } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import type { PrAutoDriveState } from '@/shared/types';
import { cn, formatCompactMoment } from '@/shared/utils';

const LINK = 'font-medium text-primary hover:underline disabled:opacity-50';

function Line({ icon, tone = 'text-muted-foreground', children }: { icon?: ReactNode; tone?: string; children: ReactNode }) {
  return <p className={cn('flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-snug', tone)}>{icon}{children}</p>;
}

/** Rendered by the review panel: whether the drive asked the Teams review chat about this PR, will, or cannot. */
export default function ReviewRequestLine({ drive, state, reviewChat, onSetChat }: {
  drive: PrAutoDriveState;
  state: SessionPullRequestsState;
  reviewChat: ReturnType<typeof usePrReviewChat>;
  onSetChat: () => void;
}) {
  const { t } = useTranslation();
  if (!state.canRequestReview) return null;
  const request = drive.reviewRequest;
  const topic = request?.chatTopic || reviewChat.chat?.topic || '';
  const busy = state.busyPrUrl === drive.prUrl;
  const users = <Users className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  const setRequest = (label: string, requestReview: boolean) => (
    <button type="button" disabled={busy} onClick={() => { void state.updateDrive(drive.prUrl, { requestReview }); }} className={LINK}>{label}</button>
  );

  if (request?.state === 'sent' || request?.state === 'already_posted') {
    const time = formatCompactMoment(request.at);
    return (
      <Line icon={<Send className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />}>
        <span>
          {request.state === 'already_posted'
            ? t('sessionPullRequests.review.alreadyPosted', { topic, defaultValue: `Already in Teams "${topic}"; not posted again` })
            : request.again
              ? t('sessionPullRequests.review.sentAgain', { topic, defaultValue: `New commits: review requested again in Teams "${topic}"` })
              : t('sessionPullRequests.review.sent', { topic, defaultValue: `Review requested in Teams "${topic}"` })}
          {time ? ` · ${time}` : ''}
          {request.remindedAt ? ` · ${t('sessionPullRequests.review.reminded', { time: formatCompactMoment(request.remindedAt), defaultValue: `reminded ${formatCompactMoment(request.remindedAt)}` })}` : ''}
        </span>
        {request.messageUrl && (
          <a href={request.messageUrl} target="_blank" rel="noopener noreferrer" className={LINK}>
            {t('sessionPullRequests.review.openMessage', { defaultValue: 'Open message' })}
          </a>
        )}
      </Line>
    );
  }
  if (!ACTIVE_DRIVE_STATUSES.has(drive.status)) return null;
  // Without a chat nobody is asked; say so where the request would show.
  if (!reviewChat.chat) {
    if (!reviewChat.loaded || !reviewChat.available || !drive.config.requestReview) return null;
    return (
      <Line icon={users}>
        <span>{t('sessionPullRequests.review.noChat', { defaultValue: 'No Teams review chat is set on this machine, so nobody is asked to review.' })}</span>
        <button type="button" onClick={onSetChat} className={LINK}>{t('sessionPullRequests.review.setChat', { defaultValue: 'Set it' })}</button>
      </Line>
    );
  }
  if (request?.state === 'failed') {
    const exhausted = (request.attempts ?? 1) >= 3;
    return (
      <Line tone="text-red-700 dark:text-red-300">
        <span className="min-w-0 break-words">
          {t('sessionPullRequests.review.failed', { error: request.error ?? '', defaultValue: `Teams review request failed: ${request.error ?? ''}` })}
          {exhausted ? '' : ` ${t('sessionPullRequests.review.retrying', { defaultValue: '(retrying shortly)' })}`}
        </span>
        {exhausted && setRequest(t('buttons.retry', { defaultValue: 'Retry' }), true)}
      </Line>
    );
  }
  return drive.config.requestReview ? (
    <Line icon={users}>
      <span>{t('sessionPullRequests.review.pending', { topic, defaultValue: `Once CI passes and it needs approval, ask for review in Teams "${topic}" (again after new commits)` })}</span>
      {setRequest(t('sessionPullRequests.review.skip', { defaultValue: "Don't post" }), false)}
    </Line>
  ) : (
    <Line icon={users}>
      <span>{t('sessionPullRequests.review.off', { defaultValue: 'Not asking for review in Teams' })}</span>
      {setRequest(t('sessionPullRequests.review.turnOn', { defaultValue: 'Ask when ready' }), true)}
    </Line>
  );
}
