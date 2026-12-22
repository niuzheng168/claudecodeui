import { render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { ScheduleMessagePicker } from '@/modules/chat/composer/ScheduleMessagePicker';
import type { WorkbenchFileContext } from '@/shared/types';

const files = vi.hoisted(() => ({ current: null as WorkbenchFileContext | null }));

vi.mock('@/shared/codeyWorkbench', () => ({ useWorkbenchFiles: () => files.current }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

test('points to the project page for automations only where there is one', () => {
  files.current = null;
  const outside = render(<ScheduleMessagePicker disabled={false} onSchedule={vi.fn()} />);
  expect(outside.container.textContent).not.toContain('schedule.automations');
  outside.unmount();

  files.current = { projectId: 'p-0123456789abcdef', roots: [] } as unknown as WorkbenchFileContext;
  render(<ScheduleMessagePicker disabled={false} onSchedule={vi.fn()} />);
  expect(screen.getByText('schedule.automationsHint', { exact: false })).toBeTruthy();
  const link = screen.getByRole('link', { name: 'schedule.automationsLink' });
  expect(link.getAttribute('href')).toBe('/workbench?overview=p-0123456789abcdef&tab=automations');
});
