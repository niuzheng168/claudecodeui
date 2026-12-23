import assert from 'node:assert/strict';

import { test } from 'vitest';

import { fenceWorkerStatusBlocks, stripProposedPlanEnvelope } from '@/modules/chat/utils/chatFormatting';

test('stripProposedPlanEnvelope removes a complete outer plan envelope', () => {
  assert.equal(
    stripProposedPlanEnvelope('<proposed_plan>\n# Session Timeline\n\nPlan body\n</proposed_plan>'),
    '# Session Timeline\n\nPlan body',
  );
});

test('stripProposedPlanEnvelope removes the opening tag while a plan is streaming', () => {
  assert.equal(
    stripProposedPlanEnvelope('<proposed_plan>\n# Partial plan'),
    '# Partial plan',
  );
});

test('stripProposedPlanEnvelope preserves tags that are not the outer envelope', () => {
  const content = 'Use `<proposed_plan>` only for plans.';
  assert.equal(stripProposedPlanEnvelope(content), content);
});

test('stripProposedPlanEnvelope preserves an unmatched terminal closing tag', () => {
  const content = 'Ordinary text that mentions a terminal tag.\n</proposed_plan>';
  assert.equal(stripProposedPlanEnvelope(content), content);
});

test('fenceWorkerStatusBlocks shows a background worker\'s status blocks as code instead of run-on prose', () => {
  const reply = [
    'TIP passed; Canary is rolling out.',
    '<codey-deploy-status>',
    '{"state":"tracking","stages":[]}',
    '</codey-deploy-status>',
  ].join('\n');
  assert.equal(fenceWorkerStatusBlocks(reply), [
    'TIP passed; Canary is rolling out.',
    '',
    '```text',
    '<codey-deploy-status>\n{"state":"tracking","stages":[]}\n</codey-deploy-status>',
    '```',
    '',
  ].join('\n'));
  assert.equal(
    fenceWorkerStatusBlocks('Pushed.\n<codey-pr-status state="pushed">fixed lint</codey-pr-status>'),
    'Pushed.\n\n```text\n<codey-pr-status state="pushed">fixed lint</codey-pr-status>\n```\n',
  );
  assert.equal(
    fenceWorkerStatusBlocks('Done.\n<plan-item>\n{"status":"done"}\n</plan-item>'),
    'Done.\n\n```text\n<plan-item>\n{"status":"done"}\n</plan-item>\n```\n',
  );
});

test('fenceWorkerStatusBlocks leaves fenced blocks, inline mentions and other text alone', () => {
  const fenced = '```\n<codey-pr-status state="waiting">ci</codey-pr-status>\n```';
  assert.equal(fenceWorkerStatusBlocks(fenced), fenced);
  const inline = 'End with a <codey-pr-status state="pushed">…</codey-pr-status> line.';
  assert.equal(fenceWorkerStatusBlocks(inline), inline);
  assert.equal(fenceWorkerStatusBlocks('plain reply'), 'plain reply');
});
