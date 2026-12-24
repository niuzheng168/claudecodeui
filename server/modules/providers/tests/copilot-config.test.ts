import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CopilotMcpProvider } from '@/modules/providers/list/copilot/copilot-mcp.provider.js';
import { CopilotSkillsProvider } from '@/modules/providers/list/copilot/copilot-skills.provider.js';

import { withCopilotHome } from './fixtures/fake-copilot-runtime.js';

test('changing one MCP server keeps everything else in Copilot\'s file', async () => {
  await withCopilotHome(async ({ home, workspace }) => {
    const file = path.join(home, 'mcp-config.json');
    const manual = { type: 'local', command: 'npx', args: ['server'], tools: ['read_only'], timeout: 5_000 };
    await mkdir(home, { recursive: true });
    await writeFile(file, JSON.stringify({ inputs: [{ id: 'key' }], mcpServers: { manual } }));
    const provider = new CopilotMcpProvider();
    await provider.upsertServer({ name: 'docs', scope: 'user', transport: 'http', url: 'https://example.com/mcp', workspacePath: workspace });
    const read = async () => JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(await read(), {
      inputs: [{ id: 'key' }], mcpServers: { manual, docs: { type: 'http', url: 'https://example.com/mcp', headers: {}, tools: ['*'] } },
    });
    assert.equal((await provider.removeServer({ name: 'docs', scope: 'user', workspacePath: workspace })).removed, true);
    assert.deepEqual(await read(), { inputs: [{ id: 'key' }], mcpServers: { manual } });
    assert.equal((await provider.removeServer({ name: 'docs', scope: 'user', workspacePath: workspace })).removed, false);
  });
});

test('servers written by hand are listed, also with fields missing, and unusable ones are left out', async () => {
  await withCopilotHome(async ({ home, workspace }) => {
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'mcp-config.json'), JSON.stringify({ mcpServers: {
      bare: { command: 'server' }, events: { type: 'sse', url: 'https://example.com/sse' }, plain: { url: 'https://example.com/mcp' }, empty: {}, wrong: 'server',
    } }));
    const { user, project } = await new CopilotMcpProvider().listServers({ workspacePath: workspace });
    assert.deepEqual(user.map((server) => [server.name, server.transport]), [['bare', 'stdio'], ['events', 'sse'], ['plain', 'http']]);
    assert.deepEqual(project, []);
  });
});

test('a server without what its transport needs is refused before anything is written', async () => {
  await withCopilotHome(async ({ home, workspace }) => {
    const provider = new CopilotMcpProvider();
    await assert.rejects(provider.upsertServer({ name: 'x', scope: 'user', transport: 'stdio', command: ' ', workspacePath: workspace }), { code: 'MCP_COMMAND_REQUIRED' });
    await assert.rejects(provider.upsertServer({ name: 'x', scope: 'user', transport: 'http', workspacePath: workspace }), { code: 'MCP_URL_REQUIRED' });
    await assert.rejects(readFile(path.join(home, 'mcp-config.json')), { code: 'ENOENT' });
  });
});

test('Copilot\'s own skill folders and the shared ones are listed, each skill once', async () => {
  await withCopilotHome(async ({ home, workspace }) => {
    const add = async (root: string, name: string, description: string) => {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nDo it.\n`);
    };
    await add(path.join(workspace, '.github', 'skills'), 'release', 'from the repository');
    await add(path.join(home, 'skills'), 'probe-skill', 'from Copilot');
    await add(path.join(workspace, '.agents', 'skills'), 'shared', 'from any harness');
    const skills = await new CopilotSkillsProvider().listSkills({ workspacePath: workspace });
    const found = new Map(skills.map((skill) => [skill.name, skill]));
    assert.equal(found.get('release')?.scope, 'project');
    assert.equal(found.get('probe-skill')?.scope, 'user');
    assert.equal(found.get('shared')?.scope, 'project');
    assert.ok(skills.every((skill) => skill.command.startsWith('/')));
  });
});
