import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';

import '@/modules/i18n';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { getPortPreviewHref, parsePortPreviewInput } from '@/shared/utils';

type DeploymentWindow = Window & { __CLOUDCLI_BASE_PATH__?: string; __CODEY_SHARED_SESSION__?: { address?: string } };
const NODE = 'n-0123456789abcdef01234567';

afterEach(() => {
  cleanup();
  delete (window as DeploymentWindow).__CLOUDCLI_BASE_PATH__;
  delete (window as DeploymentWindow).__CODEY_SHARED_SESSION__;
});

test('a Codey Workspace opens this machine\'s localhost addresses as port previews', () => {
  (window as DeploymentWindow).__CLOUDCLI_BASE_PATH__ = `/cloudcli/${NODE}/`;
  expect(getPortPreviewHref('http://localhost:5173/')).toBe(`/preview/${NODE}/5173/`);
  expect(getPortPreviewHref('http://127.0.0.1:5110/api/docs?x=1#top')).toBe(`/preview/${NODE}/5110/api/docs?x=1#top`);
  expect(getPortPreviewHref('http://0.0.0.0:8000')).toBe(`/preview/${NODE}/8000/`);
  expect(getPortPreviewHref('http://[::1]:3000/a')).toBe(`/preview/${NODE}/3000/a`);
  expect(getPortPreviewHref('https://localhost:9445/nextgen/')).toBe(`/preview/${NODE}/9445s/nextgen/`);
  expect(getPortPreviewHref('http://localhost/')).toBe(`/preview/${NODE}/80/`);
  expect(getPortPreviewHref(' http://localhost:5173 ')).toBe(`/preview/${NODE}/5173/`);
  for (const other of ['https://example.com/', 'http://172.30.99.10:8081/', 'http://user:pw@localhost:5173/',
    'ftp://localhost:21/', 'localhost:5173', 'src/main.ts', '', undefined]) {
    expect(getPortPreviewHref(other)).toBeNull();
  }
});

test('on a session another user shared, localhost is the owner\'s machine', () => {
  (window as DeploymentWindow).__CLOUDCLI_BASE_PATH__ = '/shared-sessions/grt_0123456789abcdef01234567/';
  expect(getPortPreviewHref('http://localhost:5173/')).toBeNull();
  (window as DeploymentWindow).__CODEY_SHARED_SESSION__ = { address: `codey://${NODE}/session-1` };
  expect(getPortPreviewHref('http://localhost:5173/app')).toBe(`/preview/${NODE}/5173/app`);
  (window as DeploymentWindow).__CODEY_SHARED_SESSION__ = { address: 'codey://elsewhere/session-1' };
  expect(getPortPreviewHref('http://localhost:5173/')).toBeNull();
});

test('outside Codey a localhost link stays as it is', () => {
  expect(getPortPreviewHref('http://localhost:5173/')).toBeNull();
  render(<Markdown>{'Open http://localhost:5173/ now'}</Markdown>);
  expect(screen.getByRole('link').getAttribute('href')).toBe('http://localhost:5173/');
});

test('agent links and quoted addresses to a local server open its preview in a new tab', () => {
  (window as DeploymentWindow).__CLOUDCLI_BASE_PATH__ = `/cloudcli/${NODE}/`;
  render(<Markdown>{[
    'Server: http://127.0.0.1:5110/health and [the app](http://localhost:5173/#/home).',
    'Quoted: `http://localhost:8000/docs` and docs at https://example.com/x.',
  ].join('\n\n')}</Markdown>);
  const hrefs = screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('target')]);
  expect(hrefs).toEqual([
    ['http://127.0.0.1:5110/health', `/preview/${NODE}/5110/health`, '_blank'],
    ['the app', `/preview/${NODE}/5173/#/home`, '_blank'],
    ['http://localhost:8000/docs', `/preview/${NODE}/8000/docs`, '_blank'],
    ['https://example.com/x', 'https://example.com/x', '_blank'],
  ]);
  expect(screen.getByText('the app').getAttribute('title')).toBe('Opens http://localhost:5173/#/home on this machine through Codey');
  expect(screen.getByText('http://localhost:8000/docs').tagName).toBe('CODE');
});

test('a port typed into the command palette names a local server only inside Codey', () => {
  expect(parsePortPreviewInput('5173')).toBeNull();
  (window as DeploymentWindow).__CLOUDCLI_BASE_PATH__ = `/cloudcli/${NODE}/`;
  expect(parsePortPreviewInput(' 5173 ')).toBe('http://localhost:5173/');
  expect(parsePortPreviewInput(':8000')).toBe('http://localhost:8000/');
  expect(parsePortPreviewInput('localhost:5110/docs')).toBe('http://localhost:5110/docs');
  expect(parsePortPreviewInput('https://127.0.0.1:9445/x')).toBe('https://127.0.0.1:9445/x');
  for (const other of ['70000', '0', 'readme', 'src/main.ts:12', 'example.com:80', 'localhost']) {
    expect(parsePortPreviewInput(other)).toBeNull();
  }
});
