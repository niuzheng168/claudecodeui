import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import { ChangedFilesStrip } from '@/modules/chat/transcript/TurnWorkTrace';
import type { ChangedFileSummary } from '@/modules/chat/utils/turnTraceGrouping';
import type { ChatMessage } from '@/shared/types';

const stubMessage = {
  type: 'assistant',
  content: '',
  timestamp: '2026-12-07T16:00:00Z',
} as ChatMessage;

function makeFiles(): ChangedFileSummary[] {
  return [
    {
      path: '/repo/public/workbench.html',
      displayPath: 'public/workbench.html',
      editCount: 1,
      added: 18,
      removed: 12,
      lastMessage: stubMessage,
    },
    {
      path: '/repo/cloudcli/src/modules/chat/composer/PromptInput.tsx',
      displayPath: 'cloudcli/src/modules/chat/composer/PromptInput.tsx',
      editCount: 3,
      added: 46,
      removed: 11,
      lastMessage: stubMessage,
      diffInfo: { old_string: 'a', new_string: 'b' },
    },
  ];
}

describe('ChangedFilesStrip', () => {
  it('defaults to collapsed with aggregate diff totals and expands on click', () => {
    const onFileOpen = vi.fn();
    const { container } = render(
      <ChangedFilesStrip files={makeFiles()} onFileOpen={onFileOpen} />,
    );

    const strip = container.querySelector('[data-slot="changed-files-strip"]');
    expect(strip?.getAttribute('data-open')).toBe('false');

    const toggle = screen.getByRole('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('+64');
    expect(toggle.textContent).toContain('-23');
    expect(container.querySelector('[data-slot="changed-files-list"]')).toBeNull();

    // Expand file list
    fireEvent.click(toggle);
    expect(strip?.getAttribute('data-open')).toBe('true');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const list = container.querySelector('[data-slot="changed-files-list"]');
    expect(list).not.toBeNull();
    expect(screen.getByText('PromptInput.tsx')).toBeTruthy();
    expect(screen.getByText('cloudcli/src/modules/chat/composer')).toBeTruthy();
    expect(screen.getByText('×3')).toBeTruthy();

    // Click a file row to open it
    fireEvent.click(screen.getByText('PromptInput.tsx').closest('button')!);
    expect(onFileOpen).toHaveBeenCalledWith(
      '/repo/cloudcli/src/modules/chat/composer/PromptInput.tsx',
      { old_string: 'a', new_string: 'b' },
    );

    // Collapse back
    fireEvent.click(toggle);
    expect(strip?.getAttribute('data-open')).toBe('false');
    expect(container.querySelector('[data-slot="changed-files-list"]')).toBeNull();
  });
});
