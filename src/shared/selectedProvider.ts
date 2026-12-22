import type { LLMProvider } from '@/shared/types';
import { standalonePreferencesStore } from '@/shared/userSettings';
import type { NodePreferencesStore } from '@/shared/userSettings';
import { resolveEnabledProvider } from '@/shared/utils';

/**
 * The provider the user last chose, shared by chat, the shell, the git panel and
 * the project workspace.
 *
 * It was read from localStorage in six places with four different hand-rolled
 * readers — only one of which validated the stored string — and written from
 * three modules. Nothing published a same-tab change, so the git panel's reader
 * (which listens only for the cross-tab `storage` event) never saw a switch made
 * in its own tab.
 *
 * The value now lives in `auth.db` through the preference store, which notifies
 * its subscribers synchronously — including in the tab that wrote — so the
 * choice both reaches every reader at once and follows the user between devices.
 */

export function readSelectedProvider(preferences: NodePreferencesStore = standalonePreferencesStore): LLMProvider {
  const stored = preferences.read<string | null>('selectedProvider', null);
  return resolveEnabledProvider(stored);
}

export function writeSelectedProvider(
  provider: LLMProvider,
  preferences: NodePreferencesStore = standalonePreferencesStore,
): void {
  preferences.write('selectedProvider', resolveEnabledProvider(provider));
}
