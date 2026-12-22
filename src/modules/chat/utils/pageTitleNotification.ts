import { getPageTitle, getWorkspacePageTitle, isUnifiedShell } from '@/shared/utils';

const COMPLETION_TITLE_INDICATOR = '[Done]';
const TITLE_INDICATOR_CLEAR_DELAY_MS = 2000;

let clearTimer: number | null = null;
let returnListenersAttached = false;

const getIndicatorPrefix = () => `${COMPLETION_TITLE_INDICATOR} `;

const stripIndicator = (title: string): string => {
  const workspaceTitle = getWorkspacePageTitle();
  if (workspaceTitle) {
    if (title === workspaceTitle || title.startsWith(`${workspaceTitle} · `)) {
      return title;
    }
    const markedWorkspaceTitle = `${workspaceTitle} ${COMPLETION_TITLE_INDICATOR}`;
    if (title === markedWorkspaceTitle || title.startsWith(`${markedWorkspaceTitle} · `)) {
      return `${workspaceTitle}${title.slice(markedWorkspaceTitle.length)}`;
    }
  }
  const prefix = getIndicatorPrefix();
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
};

const pageIsActive = (): boolean => (
  document.visibilityState === 'visible' && document.hasFocus()
);

const removeReturnListeners = (): void => {
  if (!returnListenersAttached || typeof window === 'undefined') {
    return;
  }

  document.removeEventListener('visibilitychange', handleUserReturn);
  window.removeEventListener('focus', handleUserReturn, true);
  window.removeEventListener('click', handleUserReturn, true);
  returnListenersAttached = false;
};

const clearTitleIndicator = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  removeReturnListeners();
  removePageInactiveListener();

  const title = stripIndicator(document.title);
  if (document.title !== title) {
    document.title = title;
  }
};

const removePageInactiveListener = (): void => {
  document.removeEventListener('visibilitychange', handlePageInactive);
};

const scheduleClear = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
  }

  clearTimer = window.setTimeout(() => {
    clearTitleIndicator();
  }, TITLE_INDICATOR_CLEAR_DELAY_MS);

  removePageInactiveListener();
  document.addEventListener('visibilitychange', handlePageInactive, { once: true });
};

function handleUserReturn(): void {
  if (!pageIsActive()) {
    return;
  }

  // Background completions keep the marker indefinitely. A tab click normally
  // surfaces as visibility/focus, while an in-page click is a useful fallback.
  scheduleClear();
}

function handlePageInactive(): void {
  if (document.visibilityState !== 'hidden') {
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
}

export const showCompletionTitleIndicator = (): void => {
  // The Workbench page names itself, for every machine at once.
  if (typeof document === 'undefined' || typeof window === 'undefined' || isUnifiedShell()) {
    return;
  }

  const baseTitle = stripIndicator(document.title || getPageTitle(null, null));
  const workspaceTitle = getWorkspacePageTitle();
  document.title = workspaceTitle
    && (baseTitle === workspaceTitle || baseTitle.startsWith(`${workspaceTitle} · `))
    ? `${workspaceTitle} ${COMPLETION_TITLE_INDICATOR}${baseTitle.slice(workspaceTitle.length)}`
    : `${getIndicatorPrefix()}${baseTitle}`;

  if (pageIsActive()) {
    scheduleClear();
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
};
