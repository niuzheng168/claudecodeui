import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';

const emit = (event: string, value: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...value }));
const mode = process.env.FAKE_ANTIGRAVITY_MODE || 'text';
if (mode === 'managed' && (process.env.CODEY_MODEL_API_KEY || process.env.GEMINI_API_KEY)) {
  throw new Error('Managed SDK inherited a proxy or Google credential');
}
let started = false;
let conversationId = '';
let answerId = '';
let total = 25;
const hookResults: Record<string, unknown> = {};
const finish = () => {
  emit('step', { step: {
    id: answerId, step_index: 1, source: 'MODEL', target: 'TARGET_USER',
    status: 'DONE', content: 'Google response', content_delta: '',
  } });
  emit('result', { usage: { total_token_count: total } });
  process.exitCode = 0;
};

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const value = JSON.parse(line);
  if (!started) {
    started = true;
    conversationId = value.conversationId;
    answerId = `${conversationId}:${value.resume ? 3 : 1}`;
    if (process.env.FAKE_ANTIGRAVITY_CAPTURE) {
      const captured = mode === 'hooks'
        ? { ...value, envSessionId: process.env.CODEY_ANTIGRAVITY_SESSION_ID }
        : value;
      writeFileSync(process.env.FAKE_ANTIGRAVITY_CAPTURE, JSON.stringify(captured));
    }
    if (mode === 'malformed') { console.log('not json'); return; }
    if (mode === 'startup-hang') return;
    emit('ready', { conversationId });
    if (mode.startsWith('usage')) {
      const directory = path.join(value.stateDir, 'app', 'brain', conversationId, '.system_generated', 'logs');
      const log = () => {
        mkdirSync(directory, { recursive: true });
        appendFileSync(path.join(directory, 'transcript_full.jsonl'), JSON.stringify({
          step_index: value.resume ? 3 : 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
          input_tokens: value.resume ? 60 : 40, cache_read_tokens: value.resume ? 100 : 60,
          output_tokens: value.resume ? 10 : 25,
        }) + '\n');
      };
      if (mode === 'usage-late') process.once('exit', log);
      else if (mode === 'usage-unreadable') {
        mkdirSync(path.join(value.stateDir, 'app'), { recursive: true });
        writeFileSync(path.join(value.stateDir, 'app', 'brain'), 'not a directory');
      } else log();
      total = value.resume ? 295 : 125;
      emit('usage', { usage: { total_token_count: total } });
      emit('usage', { usage: { total_token_count: total } });
      if (mode === 'usage-error') { emit('error', { message: 'Failure after model call' }); process.exit(1); }
    }
    emit('step', { step: {
      id: answerId, step_index: 1, source: 'MODEL', target: 'TARGET_USER',
      status: 'ACTIVE', content_delta: 'Google response',
    } });
    if (mode === 'permission') {
      emit('step', { step: { id: 'native-tool-step', status: 'ACTIVE', source: 'MODEL', target: 'TARGET_TOOL',
        tool_calls: [{ id: 'native-tool-step', step_id: 'native-tool-step', name: 'run_command', args: { command: 'echo hello' } }] } });
      emit('tool_start', { tool: { id: 'copilot-call-id', step_id: 'native-tool-step', name: 'run_command', args: { command: 'echo hello' } } });
      emit('permission', { requestId: 'approval-1', toolName: 'run_command', input: { command: 'echo hello' } });
    } else if (mode === 'hooks') {
      emit('hook', { requestId: 'hook-pre-1', hookEvent: 'PreToolUse', payload: { tool_name: 'run_command', tool_input: { command: 'rm -rf /' } } });
    } else if (mode === 'question') {
      emit('permission', { requestId: 'question-1', toolName: 'AskUserQuestion', question: true,
        input: { questions: [{ question: 'Choose a name', options: [{ id: 'one', text: 'First' }], is_multi_select: false }] } });
    } else if (mode === 'swarm') {
      const brainRoot = path.join(value.stateDir, 'app', 'brain');
      const swarmDir = path.join(brainRoot, conversationId, '.system_generated', 'swarm');
      const workerLogs = path.join(brainRoot, 'worker-conv-1', '.system_generated', 'logs');
      mkdirSync(swarmDir, { recursive: true });
      mkdirSync(workerLogs, { recursive: true });
      writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
        title: 'Parallel Audit',
        members: {
          coordinator: { role: 'coordinator', conversation_id: conversationId, wake_mode: 'mentions', last_read_seq: 2 },
          auditor: { role: 'worker', conversation_id: 'worker-conv-1', model: 'gemini-4-carbon', wake_mode: 'mentions', last_read_seq: 1 },
        },
      }));
      writeFileSync(path.join(swarmDir, 'board.jsonl'), [
        JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', kind: 'brief', text: 'Audit auth module @auditor', time: '12:00:01' }),
        JSON.stringify({ seq: 2, agent: 'auditor', channel: 'main', text: '[done] @coordinator No issues found', time: '12:00:05' }),
      ].join('\n') + '\n');
      writeFileSync(path.join(workerLogs, 'transcript.jsonl'), [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Audited auth middleware cleanly.' }),
      ].join('\n') + '\n');
      emit('tool_start', { tool: { id: 'swarm-call-1', step_id: 'swarm-step-1', name: 'swarm', args: { action: 'add', agent: 'auditor', task: 'Audit auth module' } } });
      emit('step', { step: {
        id: 'worker-step-1', step_index: 1, source: 'MODEL', target: 'TARGET_USER',
        parent_trajectory_id: conversationId, status: 'DONE',
        content: 'PRIVATE_WORKER_REPLY_MUST_NOT_LEAK', content_delta: 'PRIVATE_WORKER_REPLY_MUST_NOT_LEAK',
      } });
      finish();
    } else if (mode === 'error') {
      emit('error', { message: 'Fixture upstream error' });
      process.exit(1);
    } else if (mode === 'cancelled') {
      emit('result', { cancelled: true });
    } else if (mode !== 'hold' && mode !== 'usage-hold') finish();
  } else if (value.event === 'hook_result') {
    hookResults[value.requestId] = value;
    if (value.requestId === 'hook-pre-1') {
      emit('hook', { requestId: 'hook-stop-1', hookEvent: 'Stop', payload: { stop_hook_active: false } });
    } else if (value.requestId === 'hook-stop-1') {
      if (process.env.FAKE_ANTIGRAVITY_CAPTURE) {
        writeFileSync(`${process.env.FAKE_ANTIGRAVITY_CAPTURE}.hooks.json`, JSON.stringify(hookResults));
      }
      finish();
    }
  } else if (value.event === 'decision') {
    emit('tool_result', { result: { id: 'copilot-call-id', step_id: 'different-result-step', name: 'run_command',
      result: value.allow ? 'allowed' : 'denied', error: value.allow ? null : 'Permission denied' } });
    finish();
  } else if (value.event === 'cancel') {
    emit('result', { cancelled: true });
    process.exit(0);
  }
});
