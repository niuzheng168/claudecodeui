import { describe, expect, it } from 'vitest';

import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import type { ChatMessage } from '@/shared/types';
import {
  groupMessagesIntoTurnTraces,
  isTurnTraceItem,
  shortenCommandLine,
  shortenFilePath,
} from '@/modules/chat/utils/turnTraceGrouping';

function makeToolMessage(
  toolName: string,
  toolInput: Record<string, unknown>,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    type: 'assistant',
    isToolUse: true,
    toolName,
    toolInput: JSON.stringify(toolInput),
    timestamp: '2026-12-07T14:00:00Z',
    ...extra,
  };
}

describe('turnTraceGrouping', () => {
  it('collapses a multi-step Claude turn with short transitional narration into one trace + final answer', () => {
    const messages: ChatMessage[] = [
      { type: 'user', content: 'Update live avatar support and add tests', timestamp: '2026-12-07T14:00:00Z' },
      makeToolMessage('Bash', {
        command: 'cd ~/g/voice-first-agent-dev.worktree/alex/gpt-live/web && grep -n "export function" src/lib/gptLive.mjs',
        description: 'Inspect gptLive exports',
      }),
      makeToolMessage('Read', {
        file_path: '/home/alex/g/voice-first-agent-dev.worktree/alex/gpt-live/web/src/AgentConfig.jsx',
      }),
      { type: 'assistant', content: 'Now the edits. Library first:', timestamp: '2026-12-07T14:00:02Z' },
      makeToolMessage('Edit', {
        file_path: '/home/alex/g/voice-first-agent-dev.worktree/alex/gpt-live/web/src/lib/gptLive.mjs',
        old_string: 'const a = 1;\nconst b = 2;',
        new_string: 'const a = 1;\nconst b = 3;\nconst c = 4;',
      }),
      makeToolMessage('Edit', {
        file_path: '/home/alex/g/voice-first-agent-dev.worktree/alex/gpt-live/web/src/lib/gptLive.mjs',
        old_string: 'export const VERSION = 1;',
        new_string: 'export const VERSION = 2;',
      }),
      { type: 'assistant', content: 'Now the session controls.', timestamp: '2026-12-07T14:00:04Z' },
      makeToolMessage('Edit', {
        file_path: '/home/alex/g/voice-first-agent-dev.worktree/alex/gpt-live/web/src/SessionControls.jsx',
        old_string: '<button>Old</button>',
        new_string: '<button>Managed Avatar</button>\n<span>Ready</span>',
      }),
      {
        type: 'assistant',
        content: 'Updated `gptLive.mjs` and `SessionControls.jsx` to support managed avatar sessions. All tests pass.',
        timestamp: '2026-12-07T14:00:08Z',
      },
    ];

    const grouped = groupMessagesIntoTurnTraces(messages, {
      workspacePath: '/home/alex/g/voice-first-agent-dev.worktree/alex/gpt-live',
    });

    expect(grouped).toHaveLength(3);
    expect(isTurnTraceItem(grouped[0])).toBe(false);
    expect(isTurnTraceItem(grouped[1])).toBe(true);
    expect(isTurnTraceItem(grouped[2])).toBe(false);

    const trace = grouped[1];
    if (!isTurnTraceItem(trace)) throw new Error('Expected TurnTraceItem');

    expect(trace.counts.total).toBe(5);
    expect(trace.counts.command).toBe(1);
    expect(trace.counts.read).toBe(1);
    expect(trace.counts.edit).toBe(3);
    expect(trace.steps.some((step) => step.isNarration)).toBe(true);

    // Deduplicated changed files with aggregated edit counts and diff stats
    expect(trace.changedFiles).toHaveLength(2);
    expect(trace.changedFiles[0].displayPath).toBe('web/src/lib/gptLive.mjs');
    expect(trace.changedFiles[0].editCount).toBe(2);
    expect(trace.changedFiles[0].added).toBeGreaterThan(0);
    expect(trace.changedFiles[1].displayPath).toBe('web/src/SessionControls.jsx');
    expect(trace.changedFiles[1].editCount).toBe(1);
  });

  it('extracts human-readable Antigravity PascalCase targets instead of schema key names and folds thinking rows', () => {
    const messages: ChatMessage[] = [
      { type: 'user', content: 'Check the tunnel health check', timestamp: '2026-12-07T14:01:00Z' },
      { type: 'assistant', isThinking: true, content: 'Let me inspect the daemon logs and health script first.', timestamp: '2026-12-07T14:01:01Z' },
      makeToolMessage('run_command', {
        CommandLine: 'cd /home/alex/g/codey && npm test -- test/tunnel.test.mjs',
        Cwd: '/home/alex/g/codey',
        WaitMsBeforeAsync: 5000,
      }),
      makeToolMessage('view_file', {
        AbsolutePath: '/home/alex/g/codey/src/tunnel/health.mjs',
        StartLine: 1,
        EndLine: 120,
      }),
      makeToolMessage('replace_file_content', {
        TargetFile: '/home/alex/g/codey/src/tunnel/health.mjs',
        TargetContent: 'const RETRY_MS = 1000;',
        ReplacementContent: 'const RETRY_MS = 2500;\nconst MAX_RETRIES = 5;',
      }),
      { type: 'assistant', content: 'Adjusted retry backoff in `src/tunnel/health.mjs` and verified `test/tunnel.test.mjs`.', timestamp: '2026-12-07T14:01:05Z' },
    ];

    const grouped = groupMessagesIntoTurnTraces(messages, {
      showThinking: true,
      workspacePath: '/home/alex/g/codey',
    });

    expect(grouped).toHaveLength(3);
    const trace = grouped[1];
    if (!isTurnTraceItem(trace)) throw new Error('Expected TurnTraceItem');

    expect(trace.counts.thought).toBe(1);
    expect(trace.counts.command).toBe(1);
    expect(trace.counts.read).toBe(1);
    expect(trace.counts.edit).toBe(1);

    const cmdStep = trace.steps.find((step) => step.kind === 'command');
    const readStep = trace.steps.find((step) => step.kind === 'read');
    const editStep = trace.steps.find((step) => step.kind === 'edit');

    expect(cmdStep?.target).toContain('npm test -- test/tunnel.test.mjs');
    expect(cmdStep?.target).not.toContain('CommandLine');
    expect(cmdStep?.target).not.toContain('WaitMsBeforeAsync');

    expect(readStep?.target).toBe('src/tunnel/health.mjs (L1–120)');
    expect(readStep?.target).not.toContain('AbsolutePath');
    expect(readStep?.target).not.toContain('EndLine');

    expect(editStep?.target).toBe('src/tunnel/health.mjs');
    expect(trace.changedFiles).toHaveLength(1);
    expect(trace.changedFiles[0].displayPath).toBe('src/tunnel/health.mjs');
  });

  it('never folds interactive cards, errors, subagents, workflows, side questions, or streaming replies', () => {
    const messages: ChatMessage[] = [
      makeToolMessage('Read', { file_path: '/repo/a.ts' }),
      makeToolMessage('AskUserQuestion', { questions: [{ question: 'Pick one?' }] }),
      makeToolMessage('Read', { file_path: '/repo/b.ts' }),
      makeToolMessage('Workflow', { name: 'review' }),
      {
        type: 'assistant',
        isSubagentContainer: true,
        toolName: 'Task',
        content: 'Subagent',
        timestamp: '2026-12-07T14:02:00Z',
      },
      makeToolMessage('ExitPlanMode', { plan: 'Step 1' }),
      makeToolMessage(MCP_ELICITATION_TOOL_NAME, { message: 'Approve?' }),
      { type: 'error', content: 'Connection lost', timestamp: '2026-12-07T14:02:01Z' },
      {
        type: 'assistant',
        content: 'Side answer',
        timestamp: '2026-12-07T14:02:02Z',
        sideQuestion: { sideQuestionId: 'sq-1', sessionId: 'sess-1', status: 'done' },
      },
      makeToolMessage('Bash', { command: 'ls -la' }),
      { type: 'assistant', content: 'Streaming reply...', isStreaming: true, timestamp: '2026-12-07T14:02:03Z' },
    ];

    const grouped = groupMessagesIntoTurnTraces(messages);

    // Every special item remains top-level (not swallowed into any TurnTraceItem)
    const topLevelToolNames = grouped
      .filter((item): item is ChatMessage => !isTurnTraceItem(item))
      .map((msg) => msg.toolName || msg.type);

    expect(topLevelToolNames).toContain('AskUserQuestion');
    expect(topLevelToolNames).toContain('Workflow');
    expect(topLevelToolNames).toContain('Task');
    expect(topLevelToolNames).toContain('ExitPlanMode');
    expect(topLevelToolNames).toContain(MCP_ELICITATION_TOOL_NAME);
    expect(topLevelToolNames).toContain('error');
    expect(grouped[grouped.length - 1]).toMatchObject({ content: 'Streaming reply...', isStreaming: true });
  });

  it('marks the trailing trace as live while processing and flags tool errors', () => {
    const messages: ChatMessage[] = [
      { type: 'user', content: 'Run build', timestamp: '2026-12-07T14:03:00Z' },
      makeToolMessage(
        'Bash',
        { command: 'npm run build' },
        { toolResult: { content: 'Exit code 1', isError: true } },
      ),
      makeToolMessage('Read', { file_path: '/repo/src/index.ts' }),
    ];

    const grouped = groupMessagesIntoTurnTraces(messages, {
      isProcessing: true,
      workspacePath: '/repo',
    });

    expect(grouped).toHaveLength(2);
    const trace = grouped[1];
    if (!isTurnTraceItem(trace)) throw new Error('Expected TurnTraceItem');

    expect(trace.isLive).toBe(true);
    expect(trace.hasError).toBe(true);
    expect(trace.counts.error).toBe(1);
    expect(trace.liveLabel).toContain('src/index.ts');
  });

  it('shortens long workspace paths and strips leading cd prefixes from shell commands', () => {
    expect(shortenFilePath('/home/alex/g/codey/src/server.mjs', '/home/alex/g/codey')).toBe('src/server.mjs');
    expect(shortenFilePath('/a/b/c/d/e/file.tsx')).toBe('d/e/file.tsx');
    expect(shortenCommandLine('cd /home/alex/g/codey && npm run check')).toBe('npm run check');
  });
});
