import assert from 'node:assert/strict';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CODEX_PREDEFINED_MODELS, CODEY_MANAGED_CODEX_MODELS } from '@/modules/providers/list/codex/codex-models.provider.js';
import { CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { OPENCODE_PREDEFINED_MODELS } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { AntigravityProviderModels } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types.js';

/**
 * The full curated catalogs, before OpenCode narrows its list to the upstream
 * providers a machine has connected.
 */
const CURATED_CATALOGS: Record<LLMProvider, ProviderModelsDefinition> = {
  claude: CLAUDE_PREDEFINED_MODELS,
  codex: {
    ...CODEX_PREDEFINED_MODELS,
    OPTIONS: [...CODEX_PREDEFINED_MODELS.OPTIONS, ...CODEY_MANAGED_CODEX_MODELS.OPTIONS],
  },
  cursor: CURSOR_PREDEFINED_MODELS,
  opencode: OPENCODE_PREDEFINED_MODELS,
  antigravity: await new AntigravityProviderModels().getSupportedModels(),
  // Nothing about Copilot's models is curated: the signed-in account lists them.
  copilot: { OPTIONS: [], DEFAULT: '' },
};

test('capability effort levels cover every level a curated model declares', () => {
  // Custom models may declare only these levels, so a level added to a curated
  // model has to be added here too, or users could not give it to their own.
  for (const [provider, catalog] of Object.entries(CURATED_CATALOGS) as Array<[LLMProvider, ProviderModelsDefinition]>) {
    const { effortLevels, supportsEffort } = providerCapabilitiesService.getProviderCapabilities(provider);

    assert.equal(supportsEffort, effortLevels.length > 0, `${provider}: supportsEffort disagrees with effortLevels`);
    assert.equal(new Set(effortLevels).size, effortLevels.length, `${provider}: effortLevels lists a level twice`);

    const declaredLevels = new Set(
      catalog.OPTIONS.flatMap((option) => option.effort?.values.map((level) => level.value) ?? []),
    );
    const missingLevels = [...declaredLevels].filter((level) => !effortLevels.includes(level));
    assert.deepEqual(missingLevels, [], `${provider}: effortLevels misses curated levels`);
  }
});


test('side questions are supported by claude, codex, opencode and copilot, not by cursor', () => {
  // Cursor has no headless way to ask on the side; its menu then offers only
  // Queue · Stop / Send anyway.
  const expected: Record<LLMProvider, boolean> = {
    claude: true,
    codex: true,
    cursor: false,
    opencode: true,
    antigravity: false,
    copilot: true,
  };
  for (const [provider, supported] of Object.entries(expected) as Array<[LLMProvider, boolean]>) {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider) as unknown as Record<string, unknown>;
    assert.equal(capabilities.supportsSideQuestions, supported, `${provider}: supportsSideQuestions`);
  }
});

test('copilot offers everything the chat can do, and bypasses permissions by default on managed nodes only', () => {
  const previousManaged = process.env.CODEY_MANAGED;
  try {
    delete process.env.CODEY_MANAGED;
    const unmanaged = providerCapabilitiesService.getProviderCapabilities('copilot');
    assert.deepEqual(unmanaged, {
      provider: 'copilot',
      permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
      defaultPermissionMode: 'default',
      supportsImages: true,
      supportsFiles: true,
      supportsAbort: true,
      supportsPermissionRequests: true,
      supportsTokenUsage: true,
      supportsEffort: true,
      effortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsMessageEditing: true,
      supportsSessionForking: true,
      supportsSideQuestions: true,
      supportsSteering: true,
      supportsSendingOverBackgroundWork: true,
      supportsContextClearing: true,
    });

    process.env.CODEY_MANAGED = 'true';
    assert.deepEqual(providerCapabilitiesService.getProviderCapabilities('copilot'), {
      ...unmanaged,
      defaultPermissionMode: 'bypassPermissions',
    });
    // Managed nodes change nothing for Codex and Antigravity.
    assert.equal(providerCapabilitiesService.getProviderCapabilities('codex').defaultPermissionMode, 'default');
    assert.equal(providerCapabilitiesService.getProviderCapabilities('antigravity').defaultPermissionMode, 'default');
  } finally {
    if (previousManaged === undefined) {
      delete process.env.CODEY_MANAGED;
    } else {
      process.env.CODEY_MANAGED = previousManaged;
    }
  }
});
