import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

import { ESCAPE_LAYER_SELECTOR } from '@/shared/constants';
import type { AudioPreviewSource, CachedSessionHistory, ChatMessage, ComposerHistoryMessage, LLMProvider, NativeTranscriptPosition, NormalizedMessage, Project, ProjectSession, QuickSettingsTab, SlashCommand } from '@/shared/types';

//----------------- NATIVE TRANSCRIPT ORDER ------------

/** Chat ordering and pagination accept only complete native positions; legacy/malformed metadata retains the timestamp compatibility path. */
export function nativeTranscriptPositionOf(message: NormalizedMessage): NativeTranscriptPosition | null {
  const position = message.nativePosition;
  return position && typeof position.turnId === 'string' && position.turnId
    && Number.isSafeInteger(position.itemIndex) && (position.itemIndex >= 0 || Boolean(position.orderScope))
    && Number.isFinite(Date.parse(position.turnStartedAt)) ? position : null;
}

/** Chat's history bridge and older-page guards compare canonical item positions before clocks. Returns null when the two positions cannot establish an order, never comparing different sessions/providers. */
export function compareNativeTranscriptPositions(left: NormalizedMessage, right: NormalizedMessage): number | null {
  if (left.provider !== right.provider || left.sessionId !== right.sessionId) return null;
  const a = nativeTranscriptPositionOf(left), b = nativeTranscriptPositionOf(right);
  if (!a || !b) return null;
  if (a.turnId === b.turnId) return a.orderScope === b.orderScope ? a.itemIndex - b.itemIndex : null;
  const difference = Date.parse(a.turnStartedAt) - Date.parse(b.turnStartedAt);
  return difference || null;
}

// ---------------------------

//----------------- COMPOSER INPUT HELPERS ------------

/** Chat's command palette and submit path recognize only server-advertised built-ins, not custom frontmatter claiming native support. */
export function isNativeCodexCommand(command: SlashCommand): boolean {
  return command.namespace === 'builtin'
    && (command.name === '/goal' || command.name === '/plan' || command.name === '/compact' || command.name === '/review')
    && command.metadata?.type === 'native' && command.metadata.provider === 'codex';
}

/** Claude Code's own commands (`/compact`, `/context`...), which chat sends to Claude as an ordinary message. */
export function isNativeClaudeCommand(command: SlashCommand): boolean {
  return command.namespace === 'builtin'
    && command.metadata?.type === 'native' && command.metadata.provider === 'claude';
}

/** Any harness-native slash command advertised by the server (`/goal`, `/plan`, `/compact`, `/review`, Claude CLI commands...). */
export function isNativeHarnessCommand(command: SlashCommand, provider?: LLMProvider): boolean {
  if (command.namespace !== 'builtin' || command.metadata?.type !== 'native') {
    return false;
  }
  return provider ? command.metadata.provider === provider : typeof command.metadata.provider === 'string';
}

/** Built-in commands (such as `/btw`) that require arguments and should complete into the input on selection. */
export function isCompleteOnlyCommand(command: SlashCommand): boolean {
  return command.namespace === 'builtin' && command.metadata?.completeOnly === true;
}

/** Chat's canonical keyboard handler and input shell recognize the same explicit mode chord, excluding AltGr. */
export function isComposerModeShortcut(event: {
  key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean;
  getModifierState?: (key: 'AltGraph') => boolean;
}): boolean {
  return event.key.toLowerCase() === 'm' && event.ctrlKey && event.altKey &&
    !event.metaKey && !event.shiftKey && !event.getModifierState?.('AltGraph');
}

/**
 * Whether the user types on an on-screen keyboard, which the composers of the
 * chat and shared-session modules check before Enter sends. A phone or tablet's
 * return key is labelled "new line", and Shift+Enter — the desktop combination
 * for a newline in Enter-to-send mode — cannot be typed on it at all.
 * `(pointer: coarse)` marks exactly those primary inputs; a touch laptop keeps
 * its fine primary pointer and with it the desktop Enter behaviour.
 */
export function isSoftKeyboardEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

function boundedComposerReference(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let size = 0;
  let result = '';
  for (const character of text) {
    const bytes = encoder.encode(character).length;
    if (size + bytes > maxBytes) break;
    size += bytes;
    result += character;
  }
  return result.trim();
}

function composerReferenceText(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, '[code omitted]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[credential omitted]')
    .replace(/\b(?:Bearer\s+\S+|(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{12,})/gi, '[credential omitted]')
    .replace(/\b(?:api[_-]?key|password|token|secret)\s*[:=]\s*["']?[^\s"',;]+/gi, '[credential omitted]')
    .trim();
}

/**
 * Voice rewrite and completion share visible-prose filtering, with independently supplied byte/message budgets.
 * Uses at most three user turns, excludes partial/internal records, and preserves Unicode while bounding UTF-8.
 */
export function selectComposerHistory(messages: ChatMessage[], limits = { messages: 6, bytes: 3000, messageBytes: 1000 }): ComposerHistoryMessage[] {
  const selected: ComposerHistoryMessage[] = [];
  let userTurns = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!['user', 'assistant'].includes(message.type) || message.isStreaming || message.isThinking ||
        message.isToolUse || message.isLocalCommand || message.isLocalCommandStdout ||
        message.isCompactSummary || message.compact || message.isSubagentContainer || message.isTaskNotification ||
        typeof message.content !== 'string' || !message.content.trim()) continue;
    if (message.type === 'user' && ++userTurns > 3) break;
    const content = composerReferenceText(message.content);
    if (!content) continue;
    const role = message.type as 'user' | 'assistant';
    const first = selected[0];
    if (role === 'assistant' && first?.role === role) first.content = `${content}\n${first.content}`;
    else selected.unshift({ role, content });
  }
  let remaining = limits.bytes;
  const result: ComposerHistoryMessage[] = [];
  for (const message of selected.slice(-limits.messages).reverse()) {
    const content = boundedComposerReference(message.content, Math.min(limits.messageBytes, remaining));
    if (!content) break;
    remaining -= new TextEncoder().encode(content).length;
    result.unshift({ role: message.role, content });
  }
  return result;
}

// ---------------------------

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

/**
 * Reports whether this build is deployed and updated by Codey rather than by
 * CloudCLI's built-in updater.
 */
export function isCodeyManagedDeployment(): boolean {
  return import.meta.env?.VITE_CODEY_MANAGED === 'true';
}

/**
 * True on the Portal's own Workbench page, the Unified React Shell: several
 * machines' workspaces share one document, and nothing here belongs to a single
 * machine unless its transport says so.
 */
export function isUnifiedShell(): boolean {
  return typeof window !== 'undefined'
    && Boolean((window as Window & { __CODEY_WORKBENCH__?: unknown }).__CODEY_WORKBENCH__);
}

/** Auth, API and WebSocket modules use cookie-backed Codey SSO, never a local JWT. */
export function isCodeyPortalSso(): boolean {
  return import.meta.env?.VITE_CODEY_PORTAL_SSO === 'true' || isUnifiedShell();
}

/** Auth failures in either an iframe or a standalone Workspace return to Codey login. */
export function returnToCodeyLogin(): void {
  if (typeof window === 'undefined') return;
  try { (window.top ?? window).location.replace('/portal-auth/login'); }
  catch { window.location.replace('/portal-auth/login'); }
}

/** Every provider exposed by the ordinary self-hosted CloudCLI build. */
const cloudCliProviders: readonly LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode', 'antigravity', 'copilot'];

/**
 * Returns the harnesses behind this deployment's model picker. Codey models
 * run with Codex, Claude Code or Antigravity; the model selection carries its
 * harness ID, while managed inference uses the configured Codey model API.
 * GitHub Copilot runs the models of its own account instead. A node may be too
 * old for it, which only the node can say: see `useOfferedProviders`.
 */
export function getEnabledProviders(
  codeyManaged = isCodeyManagedDeployment(),
): LLMProvider[] {
  return codeyManaged ? ['codex', 'claude', 'antigravity', 'copilot'] : [...cloudCliProviders];
}

/**
 * Returns the provider a new workspace should start with. This also provides a
 * safe fallback when a stored preference is unavailable in the current build.
 */
export function getDefaultProvider(
  codeyManaged = isCodeyManagedDeployment(),
): LLMProvider {
  return codeyManaged ? 'codex' : 'claude';
}

/**
 * Keeps a provider only when the current deployment exposes it; otherwise it
 * resolves to that deployment's default provider.
 */
export function resolveEnabledProvider(
  candidate: unknown,
  codeyManaged = isCodeyManagedDeployment(),
): LLMProvider {
  const enabledProviders = getEnabledProviders(codeyManaged);
  return enabledProviders.includes(candidate as LLMProvider)
    ? candidate as LLMProvider
    : getDefaultProvider(codeyManaged);
}

/**
 * Whether a node runs GitHub Copilot itself, from its row in
 * `GET /api/providers/capabilities`. This UI is served to nodes of every
 * version, and one from before the native harness reaches `copilot` through the
 * generic ACP bridge: no forking, no models of its own, no sign-in, MCP or
 * skills. Such a node keeps showing its old Copilot sessions, but is not
 * offered as if it had the harness.
 */
export function runsCopilotNatively(capabilities: { supportsSessionForking?: boolean } | null | undefined): boolean {
  return capabilities?.supportsSessionForking === true;
}

/**
 * The same question for a machine's start options (ADO intake and plan runs,
 * read through the Portal), which list permission modes rather than the
 * capability row: the native harness has `auto`, the generic bridge never did.
 */
export function startsCopilotNatively(agent: { permissionModes?: readonly string[] } | null | undefined): boolean {
  return agent?.permissionModes?.includes('auto') === true;
}

/**
 * Whether a message sent while a turn runs goes into that turn, as in Claude
 * Desktop and the Copilot CLI, rather than waiting in the queue for its end.
 * Chat's composer asks for each send; `supportsSteering` is the node's answer.
 */
export function sendsJoinRunningTurn(provider: LLMProvider, supportsSteering: boolean): boolean {
  return supportsSteering && (provider === 'claude' || provider === 'copilot');
}

// ---------------------------

//----------------- DEPLOYMENT PATHS ------------

/**
 * Normalizes a deployment path prefix to either `'/'` or `'/segment/'`.
 */
export function normalizeDeploymentBasePath(configuredBase: string): string {
  const normalized = `/${String(configuredBase || '/').trim().replace(/^\/+|\/+$/g, '')}`;
  return normalized === '/' ? '/' : `${normalized}/`;
}

/**
 * Returns the public path prefix that hosts this page. Codey sets it to
 * `/cloudcli/<node>/`; ordinary self-hosted installs keep `/`. The Unified React
 * Shell is `/workbench/`, which is no machine: what belongs to a machine there
 * takes the base path of that machine's transport.
 */
export function getDeploymentBasePath(): string {
  const runtimeBase =
    typeof window !== 'undefined'
      ? (window as Window & { __CLOUDCLI_BASE_PATH__?: string }).__CLOUDCLI_BASE_PATH__
      : '';
  return normalizeDeploymentBasePath(String(runtimeBase || import.meta.env?.BASE_URL || '/'));
}

/**
 * Pure base-path URL resolver used by per-node transports and standalone helpers.
 * Absolute/external URLs are returned unchanged, and already-prefixed URLs are
 * not prefixed twice.
 */
export function resolveBasePathUrl(basePath: string, value: string): string {
  if (!value || /^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//')) {
    return value;
  }

  const base = normalizeDeploymentBasePath(basePath);
  const path = `/${value.replace(/^\/+/, '')}`;
  if (base === '/') {
    return path;
  }

  const baseWithoutTrailingSlash = base.replace(/\/$/, '');
  return path === baseWithoutTrailingSlash || path.startsWith(`${baseWithoutTrailingSlash}/`)
    ? path
    : `${baseWithoutTrailingSlash}${path}`;
}

/**
 * Prefixes an application-owned root-relative URL with the active deployment
 * path. Absolute/external URLs are returned unchanged, and an already-prefixed
 * URL is not prefixed twice.
 */
export function withDeploymentBasePath(value: string): string {
  return resolveBasePathUrl(getDeploymentBasePath(), value);
}

/**
 * Shared UI icons use the build's static resource base, not the active node's
 * API/router prefix. In ordinary CloudCLI builds the two prefixes remain equal.
 */
export function withFrontendAssetBasePath(value: string): string {
  if (!value || /^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//')) return value;
  const base = String(import.meta.env?.BASE_URL || '/').replace(/\/+$/, '');
  const assetPath = `/${value.replace(/^\/+/, '')}`;
  return base && (assetPath === base || assetPath.startsWith(`${base}/`)) ? assetPath : `${base}${assetPath}`;
}

/**
 * Pure storage key namespacer for a specific node/deployment base path.
 */
export function scopedStorageKey(basePath: string, key: string): string {
  const base = normalizeDeploymentBasePath(basePath);
  return base === '/' ? key : `${key}:${base.replace(/^\/|\/$/g, '')}`;
}

/**
 * Namespaces browser persistence by deployment path so two Codey node
 * workspaces hosted on the same origin cannot overwrite each other's login.
 */
export function deploymentStorageKey(key: string): string {
  return scopedStorageKey(getDeploymentBasePath(), key);
}

// ---------------------------

//----------------- AUDIO PREVIEW SOURCES ------------

const AUDIO_MIME_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  weba: 'audio/webm',
};

/** Chat and code-editor previews share the same extension-to-MIME mapping for playable audio files. */
export function getAudioMimeType(filename: string): string | undefined {
  const extension = /\.([a-z\d]+)$/i.exec(filename)?.[1].toLowerCase() ?? '';
  return Object.prototype.hasOwnProperty.call(AUDIO_MIME_TYPES, extension) ? AUDIO_MIME_TYPES[extension] : undefined;
}

/** Chat Markdown accepts public HTTP(S) audio or literal file paths, leaving local authorization to the project API. */
export function resolveAudioSource(href?: string): AudioPreviewSource | null {
  const value = href?.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;

  if (/^https?:\/\//i.test(value) || value.startsWith('//')) {
    try {
      const url = new URL(value, 'https://audio.invalid');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      const pathname = decodeURIComponent(url.pathname);
      if (/[\u0000-\u001f\u007f]/.test(pathname)) return null;
      const mimeType = getAudioMimeType(pathname);
      return mimeType ? { kind: 'remote', value, mimeType } : null;
    } catch {
      return null;
    }
  }

  let filePath = value;
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname && url.hostname !== 'localhost') return null;
      filePath = url.pathname;
      if (/^\/[a-z]:\//i.test(filePath)) filePath = filePath.slice(1);
    } catch {
      return null;
    }
  } else if (/^sandbox:\/(?!\/)/i.test(value)) {
    filePath = value.slice('sandbox:'.length);
  } else if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:(?:[\\/]|%5c|%2f)/i.test(value)) {
    return null;
  }

  try {
    filePath = decodeURIComponent(filePath.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!filePath || /[\u0000-\u001f\u007f]/.test(filePath)) return null;
  const mimeType = getAudioMimeType(filePath);
  return mimeType ? { kind: 'file', value: filePath, mimeType } : null;
}

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- KEYBOARD ESCAPE LAYERS ------------

/** Whether a layer that dismisses itself on Escape is open; the ones of a workspace the unified shell keeps hidden do not count. */
export function hasOpenEscapeLayer(selector = ESCAPE_LAYER_SELECTOR): boolean {
  return Array.from(document.querySelectorAll(selector)).some((layer) => !layer.closest('[hidden]'));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI UI';

/**
 * Reads a session's own name: the persisted `summary` (the custom name the sessions API
 * returns for every provider, Cursor included), else the `name` a Cursor session object
 * may carry locally, else ''. Used by `getSessionTitle` and by the spoken session name,
 * which says nothing in place of a placeholder.
 */
export const getSessionOwnName = (session: ProjectSession): string =>
  (session.summary as string) || (session.name as string) || '';

/**
 * Resolves the human-readable label for a session: its own name (`getSessionOwnName`),
 * else the provider's placeholder. Reads the same fields in the same order as the
 * sidebar row, so the header, document title and sidebar never disagree about a
 * session's name.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  const title = getSessionOwnName(session);
  if (session.__provider === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

// Use the node API/router prefix, never the shared asset release or the
// current SPA route, so session navigation cannot rename or lose the node.
export const getWorkspacePageTitle = (): string | null => {
  const nodeId = getDeploymentBasePath().match(/^\/cloudcli\/([a-z0-9][a-z0-9_-]{0,31})\/$/i)?.[1];
  if (!nodeId) return null;

  const identity = typeof window !== 'undefined'
    ? (window as Window & { __CLOUDCLI_NODE__?: { id?: unknown; name?: unknown } }).__CLOUDCLI_NODE__
    : undefined;
  // Metadata belongs to this node only. A stale/foreign label must never
  // make another workspace look like the machine the user intended to open.
  const nodeName = identity?.id === nodeId && typeof identity.name === 'string'
    ? identity.name.trim() : '';
  return nodeName || nodeId;
};

/**
 * The Codey ID of a session on this machine, `codey://<node>/<session>`: what
 * an agent in any of the owner's sessions passes to the Codey `send_message`
 * tool to reach this one. Null outside a Codey-enrolled machine.
 */
export const getCodeySessionAddress = (
  sessionId: string,
  basePath: string = getDeploymentBasePath(),
): string | null => {
  const nodeId = basePath.match(/^\/cloudcli\/(n-[a-f0-9]{24})\/$/)?.[1];
  return nodeId && sessionId ? `codey://${nodeId}/${sessionId}` : null;
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/**
 * On a session another user shared, `localhost` is the owner's machine. The
 * Portal opens only the ports the owner shared with the viewer and says so for
 * the rest, so every such link goes there.
 */
const sharedSessionNode = (): string | null => {
  const shared = typeof window !== 'undefined'
    ? (window as Window & { __CODEY_SHARED_SESSION__?: { address?: unknown } }).__CODEY_SHARED_SESSION__
    : undefined;
  return typeof shared?.address === 'string' ? /^codey:\/\/(n-[a-f0-9]{24})\//.exec(shared.address)?.[1] ?? null : null;
};

/**
 * A link to a web server on this machine (`http://localhost:5173/…`), as an
 * agent prints it, opened from a Codey Workspace or a shared session's page:
 * the Portal's port preview `/preview/<node>/<port>[s]/…`, which reaches it
 * from any browser. Null for other links and outside Codey, where
 * `localhost` is already this machine.
 */
export const getPortPreviewHref = (
  href: string | undefined | null,
  basePath: string = getDeploymentBasePath(),
): string | null => {
  const nodeId = basePath.match(/^\/cloudcli\/([a-z0-9][a-z0-9-]{0,31})\/$/)?.[1] ?? sharedSessionNode();
  if (!nodeId || !href) return null;
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
    return null;
  }
  const tls = url.protocol === 'https:';
  const port = url.port || (tls ? '443' : '80');
  if (port === '0') return null;
  return `/preview/${nodeId}/${port}${tls ? 's' : ''}${url.pathname}${url.search}${url.hash}`;
};

/**
 * What the command palette's search names as a local server — `5173`,
 * `:5173`, `localhost:5173/docs` or a full loopback URL — as that URL, when
 * this Workspace can preview it.
 */
export const parsePortPreviewInput = (
  text: string,
  basePath: string = getDeploymentBasePath(),
): string | null => {
  const value = text.trim();
  const port = /^:?(\d{1,5})$/.exec(value)?.[1];
  const href = port ? `http://localhost:${port}/`
    : /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}(?:[/?#]|$)/i.test(value)
      ? (/^https?:\/\//i.test(value) ? value : `http://${value}`) : null;
  return href && getPortPreviewHref(href, basePath) ? href : null;
};

/**
 * Main, sidebar and completion notifications keep the authorized machine name
 * first in the tab title. Older portals fall back to the routed node ID;
 * standalone CloudCLI retains its session/project titles.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  const workspaceTitle = getWorkspacePageTitle();
  const displayName = selectedProject?.displayName?.trim();
  if (workspaceTitle) {
    const selectionTitle = selectedSession ? getSessionTitle(selectedSession) : displayName;
    return selectionTitle ? `${workspaceTitle} · ${selectionTitle}` : workspaceTitle;
  }

  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

// ---------------------------

//----------------- PERSISTENT SESSION HISTORY ------------

const MAX_CACHE_BYTES = 64 * 1024 * 1024;
// A reopen needs the recent confirmed window, not every page ever visited.
// Keeping the budget small also bounds JSON encoding/IDB cloning on phones.
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const RECENT_HISTORY_ROWS = 200;
const MAX_CACHE_ENTRIES = 40;
const CACHE_AGE_MS = 7 * 24 * 60 * 60_000;
const STORAGE_TIMEOUT_MS = 1500;

type CacheMetadata = { key: string; bytes: number; usedAt: number };
type CacheRecord = { key: string; owner: string; value: CachedSessionHistory; savedAt: number };

// Auth invalidation also fences delayed IndexedDB opens/writes from a prior login.
let epoch = 0;
const resetListeners = new Set<() => void>();

function databaseName(basePath?: string): string {
  return basePath ? scopedStorageKey(basePath, 'session-history-v1') : deploymentStorageKey('session-history-v1');
}

function generation(name: string): string {
  try { return localStorage.getItem(`${name}:generation`) ?? '0'; }
  catch { return '0'; }
}

function openDatabase(name: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const finish = (database: IDBDatabase | null) => {
      if (settled) { database?.close(); return; }
      settled = true;
      clearTimeout(timer);
      resolve(database);
    };
    const timer = setTimeout(() => finish(null), STORAGE_TIMEOUT_MS);
    try {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('history', { keyPath: 'key' });
        request.result.createObjectStore('metadata', { keyPath: 'key' });
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch { finish(null); }
  });
}

function validHistory(value: CachedSessionHistory, sessionId: string): boolean {
  return Boolean(value && value.sessionId === sessionId && Array.isArray(value.messages)
    && value.messages.every(message => message && message.sessionId === sessionId
      && typeof message.id === 'string' && typeof message.kind === 'string'
      && typeof message.timestamp === 'string')
    && Number.isFinite(value.fetchedAt) && value.fetchedAt > 0
    && Number.isSafeInteger(value.total) && value.total >= 0
    && Number.isSafeInteger(value.offset) && value.offset >= value.messages.length
    && typeof value.hasMore === 'boolean'
    && (value.hasNewer === undefined || typeof value.hasNewer === 'boolean')
    && (value.snapshotId === undefined || (typeof value.snapshotId === 'string' && value.snapshotId.length <= 64))
    && (value.syncCursor === undefined || (typeof value.syncCursor === 'string' && value.syncCursor.length <= 16384))
    && (value.beforeCursor === undefined || (typeof value.beforeCursor === 'string' && value.beforeCursor.length <= 16384))
    && (value.view === undefined || (Number.isFinite(value.view.visibleCount) && value.view.visibleCount >= -1
      && Number.isFinite(value.view.scrollTop) && value.view.scrollTop >= 0 && typeof value.view.scrolledUp === 'boolean'
      && (value.view.anchorId === undefined || (typeof value.view.anchorId === 'string' && value.view.anchorId.length <= 4096))
      && (value.view.anchorOffset === undefined || Number.isFinite(value.view.anchorOffset)))));
}

function historyReopenWindow(value: CachedSessionHistory): { value: CachedSessionHistory; bytes: number } | null {
  const encoder = new TextEncoder();
  // Measure only the candidate window, never stringify a multi-megabyte
  // transcript merely to discover that it no longer fits the disk budget.
  let bytes = encoder.encode(JSON.stringify({ ...value, messages: [] })).length;
  if (bytes > MAX_ENTRY_BYTES) return null;
  const anchorIndex = value.view?.scrolledUp && value.view.anchorId
    ? value.messages.findIndex(message => message.id === value.view!.anchorId) : -1;
  const desiredStart = Math.min(Math.max(0, value.messages.length - RECENT_HISTORY_ROWS),
    anchorIndex < 0 ? value.messages.length : anchorIndex);
  let start = value.messages.length;
  while (start > desiredStart) {
    const rowBytes = encoder.encode(JSON.stringify(value.messages[start - 1])).length + 1;
    if (bytes + rowBytes > MAX_ENTRY_BYTES) break;
    bytes += rowBytes;
    start--;
  }
  // A single oversized latest row cannot be stored faithfully. Invalidate the
  // stale entry instead of leaving an old "latest" checkpoint there forever.
  if (value.messages.length && start === value.messages.length) return null;
  if (start === 0) return { value, bytes };
  const messages = value.messages.slice(start);
  const canRestoreAnchor = anchorIndex >= start;
  return {
    value: {
      ...value, messages, hasMore: true, offset: value.offset - start,
      beforeCursor: typeof messages[0]?.historyPageBefore === 'string' ? messages[0].historyPageBefore : undefined,
      ...(value.view ? {
        view: {
          ...value.view, visibleCount: messages.length,
          // Absolute pixels belong to the old rendered prefix. Restore by
          // row/offset if retained, otherwise start at the current tail.
          scrollTop: 0, scrolledUp: canRestoreAnchor,
          ...(canRestoreAnchor ? {} : { anchorId: undefined, anchorOffset: undefined }),
        },
      } : {}),
    },
    bytes,
  };
}

export type SessionHistoryCacheOptions = {
  nodeId?: string;
  basePath?: string;
};

export type NodeSessionHistoryCache = {
  dispose: () => void;
  read: (sessionId: string) => Promise<CachedSessionHistory | null>;
  write: (value: CachedSessionHistory) => Promise<void>;
  onReset: (listener: () => void) => () => void;
};

/**
 * Used by chat's session store. Cached transcripts are partitioned by the active
 * node deployment and authenticated account. Storage refusal/quota/corruption
 * must degrade to memory/network, never prevent opening a conversation.
 */
export function createSessionHistoryCache(
  owner: string | null,
  options?: SessionHistoryCacheOptions,
): NodeSessionHistoryCache {
  const name = databaseName(options?.basePath);
  const createdEpoch = epoch;
  const createdGeneration = generation(name);
  let disposed = false;
  // Serialize commits and coalesce superseded writes so an earlier async IDB
  // open cannot overwrite a newer confirmed checkpoint or reading position.
  let writeQueue = Promise.resolve();
  const latestWrite = new Map<string, symbol>();
  const active = () => !disposed && owner !== null && createdEpoch === epoch && generation(name) === createdGeneration;
  const keyFor = (sessionId: string) => (
    options?.nodeId
      ? JSON.stringify([createdGeneration, options.nodeId, owner, sessionId])
      : JSON.stringify([createdGeneration, owner, sessionId])
  );

  async function transaction<T>(
    mode: IDBTransactionMode,
    fallback: T,
    run: (tx: IDBTransaction, finish: (value: T) => void) => void,
  ): Promise<T> {
    if (!active()) return fallback;
    const db = await openDatabase(name);
    if (!db || !active()) { db?.close(); return fallback; }
    return new Promise(resolve => {
      let value = fallback, settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        db.close();
        resolve(active() ? value : fallback);
      };
      let tx: IDBTransaction | undefined;
      const timer = setTimeout(() => {
        value = fallback;
        try { tx?.abort(); } catch { /* Already finished. */ }
        finish();
      }, STORAGE_TIMEOUT_MS);
      try {
        tx = db.transaction(['history', 'metadata'], mode);
        tx.oncomplete = finish;
        tx.onabort = tx.onerror = () => { value = fallback; finish(); };
        run(tx, next => { value = next; });
      } catch { finish(); }
    });
  }

  return {
    dispose(): void { disposed = true; },
    async read(sessionId: string): Promise<CachedSessionHistory | null> {
      return transaction('readonly', null as CachedSessionHistory | null, (tx, finish) => {
        const request = tx.objectStore('history').get(keyFor(sessionId));
        request.onsuccess = () => {
          const record = request.result as CacheRecord | undefined;
          if (record?.owner === owner && Date.now() - record.savedAt < CACHE_AGE_MS
            && validHistory(record.value, sessionId)) {
            // Migrate old full-transcript cache entries on read as well; a
            // stale pre-fix entry must not remount thousands of rows first.
            finish(historyReopenWindow(record.value)?.value ?? null);
          }
        };
      });
    },
    write(value: CachedSessionHistory): Promise<void> {
      const revision = Symbol();
      latestWrite.set(value.sessionId, revision);
      const writing = writeQueue.then(async () => {
        if (latestWrite.get(value.sessionId) !== revision) return;
        if (owner === null || !active() || !validHistory(value, value.sessionId)) return;
        let window: ReturnType<typeof historyReopenWindow>;
        try { window = historyReopenWindow(value); }
        catch { return; }
        await transaction('readwrite', undefined, tx => {
          const key = keyFor(value.sessionId), savedAt = Date.now();
          const history = tx.objectStore('history'), metadata = tx.objectStore('metadata');
          const existing = history.get(key);
          existing.onsuccess = () => {
            // Another tab may have confirmed more history before this old tab
            // flushes its viewport on close. Never roll its checkpoint back.
            const previous = existing.result as CacheRecord | undefined;
            if (previous && previous.value.fetchedAt > value.fetchedAt) return;
            if (!window) {
              history.delete(key);
              metadata.delete(key);
              return;
            }
            history.put({ key, owner, value: window.value, savedAt } satisfies CacheRecord);
            metadata.put({ key, bytes: window.bytes, usedAt: savedAt } satisfies CacheMetadata);
            // Read only the tiny metadata list, never deserialize every transcript
            // merely to enforce the shared node's LRU/byte budget.
            const request = metadata.getAll();
            request.onsuccess = () => {
              const entries = (request.result as CacheMetadata[]).sort((a, b) => a.usedAt - b.usedAt);
              let total = entries.reduce((sum, entry) => sum + entry.bytes, 0), count = entries.length;
              for (const entry of entries) {
                if (count <= MAX_CACHE_ENTRIES && total <= MAX_CACHE_BYTES && savedAt - entry.usedAt < CACHE_AGE_MS) continue;
                history.delete(entry.key);
                metadata.delete(entry.key);
                total -= entry.bytes;
                count--;
              }
            };
          };
        });
      });
      writeQueue = writing.catch(() => {});
      void writeQueue.then(() => { if (latestWrite.get(value.sessionId) === revision) latestWrite.delete(value.sessionId); });
      return writeQueue;
    },
    onReset(listener: () => void): () => void {
      resetListeners.add(listener);
      return () => { resetListeners.delete(listener); };
    },
  };
}

/** Auth clears node-local transcript data on logout/expiry and fences in-flight old-account writes. */
export function clearSessionHistoryCache(basePath?: string): void {
  const name = databaseName(basePath);
  // Tombstone synchronously before a redirect/unload. Even if the asynchronous
  // database clear is interrupted, the next login cannot resurrect old records.
  try { localStorage.setItem(`${name}:generation`, `${Date.now()}-${Math.random()}`); }
  catch { /* In-memory epoch and IndexedDB clearing still apply. */ }
  epoch++;
  for (const listener of resetListeners) listener();
  void openDatabase(name).then(db => {
    if (!db) return;
    try {
      const tx = db.transaction(['history', 'metadata'], 'readwrite');
      tx.objectStore('history').clear();
      tx.objectStore('metadata').clear();
      tx.oncomplete = tx.onabort = tx.onerror = () => db.close();
    } catch { db.close(); }
  });
}

// ---------------------------

//----------------- SLASH COMMANDS ------------

/**
 * Whether a slash command is a provider skill (as opposed to a built-in or a
 * custom `.md` command). Skills are mapped with `type: 'skill'`; the metadata
 * check catches entries that only carry the skill marker there. Used wherever
 * commands are grouped or executed differently by kind.
 */
export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** DOM id of a quick settings tab button; pairs with `getQuickSettingsTabPanelId` for aria-controls / aria-labelledby. */
export const getQuickSettingsTabId = (tab: QuickSettingsTab): string => `quick-settings-tab-${tab}`;

/** DOM id of the tabpanel a quick settings tab controls; pairs with `getQuickSettingsTabId`. */
export const getQuickSettingsTabPanelId = (tab: QuickSettingsTab): string => `quick-settings-tabpanel-${tab}`;

// ---------------------------

//----------------- COMPACT TIMES ------------

/** A moment in a tight space: the time when it is today, the date and time otherwise; empty when unknown. Used across the delivery map. */
export function formatCompactMoment(iso?: string | null): string {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}
