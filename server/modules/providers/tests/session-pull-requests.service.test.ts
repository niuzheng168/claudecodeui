import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearPrInspectorCaches,
  parsePullRequestTargetUrl,
  recordPullRequestSnapshot,
} from '@/modules/providers/services/pr-inspector.service.js';
import {
  enrichPullRequestsWithStatus,
  extractSessionPlansFromMessages,
  extractSessionPullRequestsFromMessages,
} from '@/modules/providers/services/session-pull-requests.service.js';
import type { NormalizedMessage, PrAutoDriveState } from '@/shared/index.js';

function makeMessage(fields: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    id: fields.id ?? 'msg-1',
    sessionId: fields.sessionId ?? 'session-1',
    timestamp: fields.timestamp ?? '2026-12-01T10:00:00.000Z',
    provider: fields.provider ?? 'claude',
    kind: fields.kind ?? 'tool_use',
    ...fields,
  };
}

test('extracts GitHub PR from gh pr create with title and draft flags', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-01T10:01:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'git push -u origin feat/pr-list && gh pr create --draft --title "feat: list session PRs" --body "Adds PR menu"',
      },
      toolResult: {
        content: 'https://github.com/acme/codey/pull/42\n',
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://github.com/acme/codey/pull/42',
      platform: 'github',
      number: 42,
      title: 'feat: list session PRs',
      repository: 'acme/codey',
      isDraft: true,
      createdAt: '2026-12-01T10:01:00.000Z',
    },
  ]);
});

test('does not take a title or repository the shell expands for the PR\'s own', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-01T10:01:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'for key in specs; do gh pr create --repo acme/api-specs --title "$(head -1 $L/$key-PR.md)" --body-file $L/$key-PR.md; done',
      },
      toolResult: { content: 'https://github.com/acme/api-specs/pull/30117\n', isError: false },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-01T10:02:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: "gh pr create --title 'Costs $5 less' --body x" },
      toolResult: { content: 'https://github.com/acme/codey/pull/43\n', isError: false },
    }),
    makeMessage({
      id: 'm3',
      timestamp: '2026-12-01T10:03:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'gh pr create --title "Escaped \\$HOME stays" --body x' },
      toolResult: { content: 'https://github.com/acme/codey/pull/44\n', isError: false },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  const titles = Object.fromEntries(prs.map((pr) => [pr.number, pr.title]));
  assert.equal(titles[30117], undefined, 'the unexpanded $(head …) is not the title');
  assert.equal(titles[43], 'Costs $5 less', 'single quotes are literal');
  assert.equal(titles[44], 'Escaped $HOME stays', 'an escaped $ is literal');
});

test('extracts GitHub PR from gh api POST JSON and GitHub MCP create_pull_request', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-01T10:01:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'gh api -X POST /repos/acme/web/pulls -f title="Fix login" -f head=fix -f base=main',
      },
      toolResult: {
        content: JSON.stringify({
          number: 108,
          title: 'Fix login',
          draft: false,
          html_url: 'https://github.com/acme/web/pull/108',
        }),
        isError: false,
      },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-01T10:05:00.000Z',
      kind: 'tool_use',
      toolName: 'mcp__github__create_pull_request',
      toolInput: {
        owner: 'acme',
        repo: 'enterprise-app',
        title: 'Upgrade router',
        draft: true,
      },
      toolResult: {
        content: JSON.stringify({
          html_url: 'https://github.enterprise.internal/acme/enterprise-app/pull/7',
          number: 7,
          title: 'Upgrade router',
          draft: true,
        }),
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://github.enterprise.internal/acme/enterprise-app/pull/7',
      platform: 'github',
      number: 7,
      title: 'Upgrade router',
      repository: 'acme/enterprise-app',
      isDraft: true,
      createdAt: '2026-12-01T10:05:00.000Z',
    },
    {
      url: 'https://github.com/acme/web/pull/108',
      platform: 'github',
      number: 108,
      title: 'Fix login',
      repository: 'acme/web',
      isDraft: false,
      createdAt: '2026-12-01T10:01:00.000Z',
    },
  ]);
});

test('extracts ADO PR from az repos pr create JSON output with repository.webUrl', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-01T10:10:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'az repos pr create --title "Add telemetry" --source-branch feat/tel --target-branch main',
      },
      toolResult: {
        content: JSON.stringify({
          pullRequestId: 98765,
          title: 'Add telemetry',
          isDraft: false,
          url: 'https://dev.azure.com/contoso/11111111-2222-3333-4444-555555555555/_apis/git/repositories/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/pullRequests/98765',
          repository: {
            id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            name: 'portal-service',
            webUrl: 'https://dev.azure.com/contoso/Engineering/_git/portal-service',
            remoteUrl: 'https://contoso@dev.azure.com/contoso/Engineering/_git/portal-service',
            project: {
              id: '11111111-2222-3333-4444-555555555555',
              name: 'Engineering',
            },
          },
        }),
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Engineering/_git/portal-service/pullrequest/98765',
      platform: 'ado',
      number: 98765,
      title: 'Add telemetry',
      repository: 'Engineering/portal-service',
      isDraft: false,
      createdAt: '2026-12-01T10:10:00.000Z',
    },
  ]);
});

test('extracts ADO PR from remoteUrl credentials, truncated JSON, bare ID + SSH remote, and ADO MCP', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-01T10:01:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr create --draft true --title "Credential strip"' },
      toolResult: {
        content: JSON.stringify({
          pullRequestId: 101,
          title: 'Credential strip',
          isDraft: true,
          repository: {
            name: 'api',
            remoteUrl: 'https://user@contoso.visualstudio.com/DefaultCollection/Core/_git/api',
          },
        }),
        isError: false,
      },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-01T10:02:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr create --title "Truncated payload"' },
      toolResult: {
        content: '{"pullRequestId": 202, "title": "Truncated payload", "isDraft": false, "repository": {"webUrl": "https://dev.azure.com/contoso/Core/_git/web", "huge": "cut off...',
        isError: false,
      },
    }),
    makeMessage({
      id: 'm3',
      timestamp: '2026-12-01T10:03:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr create --title "Bare id PR" --query pullRequestId -o tsv' },
      toolResult: {
        content: '303\n',
        isError: false,
      },
    }),
    makeMessage({
      id: 'm4',
      timestamp: '2026-12-01T10:04:00.000Z',
      kind: 'tool_use',
      toolName: 'mcp__ado__repo_create_pull_request',
      toolInput: {
        organization: 'contoso',
        project: 'Core',
        repositoryId: 'worker',
        title: 'MCP ADO PR',
      },
      toolResult: {
        content: JSON.stringify({
          pullRequestId: 404,
          title: 'MCP ADO PR',
          url: 'https://dev.azure.com/contoso/Core/_apis/git/repositories/worker/pullRequests/404',
        }),
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'git@ssh.dev.azure.com:v3/contoso/Core/infra',
  });

  assert.equal(prs.length, 4);
  assert.deepEqual(
    prs.map((pr) => ({ url: pr.url, number: pr.number, title: pr.title, repository: pr.repository })),
    [
      {
        url: 'https://dev.azure.com/contoso/Core/_git/worker/pullrequest/404',
        number: 404,
        title: 'MCP ADO PR',
        repository: 'Core/worker',
      },
      {
        url: 'https://dev.azure.com/contoso/Core/_git/infra/pullrequest/303',
        number: 303,
        title: 'Bare id PR',
        repository: 'Core/infra',
      },
      {
        url: 'https://dev.azure.com/contoso/Core/_git/web/pullrequest/202',
        number: 202,
        title: 'Truncated payload',
        repository: 'Core/web',
      },
      {
        url: 'https://contoso.visualstudio.com/DefaultCollection/Core/_git/api/pullrequest/101',
        number: 101,
        title: 'Credential strip',
        repository: 'Core/api',
      },
    ],
  );
});

test('deduplicates visualstudio.com and dev.azure.com URLs for the same ADO PR and prefers dev.azure.com', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr create --title "Unified PR"' },
      toolResult: {
        content: 'Created https://contoso.visualstudio.com/Engineering/_git/app/pullrequest/555',
        isError: false,
      },
    }),
    makeMessage({
      id: 'm2',
      kind: 'text',
      role: 'assistant',
      content: '已创建 PR：[Unified PR](https://dev.azure.com/contoso/Engineering/_git/app/pullrequest/555)',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.equal(prs.length, 1);
  assert.equal(prs[0]?.url, 'https://dev.azure.com/contoso/Engineering/_git/app/pullrequest/555');
  assert.equal(prs[0]?.title, 'Unified PR');
});

test('supports separate tool_use + tool_result messages and subagentTools', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      provider: 'antigravity',
      kind: 'tool_use',
      toolId: 'call-1',
      toolName: 'run_command',
      toolInput: { CommandLine: 'gh pr create -t "Separate result PR"' },
    }),
    makeMessage({
      id: 'm2',
      provider: 'antigravity',
      kind: 'tool_result',
      toolId: 'call-1',
      content: 'https://github.com/acme/sdk/pull/19',
      isError: false,
    }),
    makeMessage({
      id: 'm3',
      provider: 'claude',
      kind: 'tool_use',
      toolName: 'Agent',
      toolInput: { description: 'Open PR' },
      toolResult: { content: 'Done', isError: false },
      subagentTools: [
        {
          kind: 'tool',
          timestamp: '2026-12-01T10:20:00.000Z',
          toolId: 'sub-1',
          toolName: 'Bash',
          toolInput: { command: 'gh pr create --title "Subagent PR"' },
          toolResult: { content: 'https://github.com/acme/sdk/pull/20', isError: false },
        },
      ],
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(
    prs.map((pr) => ({ number: pr.number, title: pr.title })),
    [
      { number: 20, title: 'Subagent PR' },
      { number: 19, title: 'Separate result PR' },
    ],
  );
});

test('ignores failed creations, read-only PR views, review/comment tools, and user-pasted PR links', async () => {
  const messages = [
    makeMessage({
      id: 'u1',
      kind: 'text',
      role: 'user',
      content: 'Please review https://github.com/acme/repo/pull/900 and https://dev.azure.com/acme/proj/_git/repo/pullrequest/901',
    }),
    makeMessage({
      id: 't1',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'gh pr view 900 --json url,title' },
      toolResult: {
        content: JSON.stringify({ url: 'https://github.com/acme/repo/pull/900', title: 'Existing PR' }),
        isError: false,
      },
    }),
    makeMessage({
      id: 't2',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr show --id 902' },
      toolResult: {
        content: 'https://dev.azure.com/acme/proj/_git/repo/pullrequest/902',
        isError: false,
      },
    }),
    makeMessage({
      id: 't3',
      kind: 'tool_use',
      toolName: 'mcp__github__create_pull_request_review',
      toolInput: { pull_number: 900 },
      toolResult: {
        content: JSON.stringify({ html_url: 'https://github.com/acme/repo/pull/900#pullrequestreview-1' }),
        isError: false,
      },
    }),
    makeMessage({
      id: 't4',
      kind: 'tool_use',
      toolName: 'mcp__ado__repo_create_pull_request_thread',
      toolInput: { pullRequestId: 901 },
      toolResult: {
        content: JSON.stringify({ pullRequestId: 901 }),
        isError: false,
      },
    }),
    makeMessage({
      id: 't5',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'gh pr create --title "Failed PR"' },
      toolResult: {
        content: 'pull request create failed: a pull request already exists: https://github.com/acme/repo/pull/903',
        isError: true,
      },
    }),
    makeMessage({
      id: 't6',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'git push -u origin feat/test' },
      toolResult: {
        content: 'remote: Create a pull request for feat/test on GitHub by visiting:\nremote:   https://github.com/acme/repo/pull/new/feat/test',
        isError: false,
      },
    }),
    makeMessage({
      id: 'a1',
      kind: 'text',
      role: 'assistant',
      content: 'I reviewed https://github.com/acme/repo/pull/900 and also looked at https://dev.azure.com/acme/proj/_git/repo/pullrequest/902.',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, []);
});

test('captures PRs announced as created by assistant fallback when not mentioned by user or read-only tools', async () => {
  const messages = [
    makeMessage({
      id: 'a1',
      kind: 'text',
      role: 'assistant',
      timestamp: '2026-12-01T11:00:00.000Z',
      content: '已创建 PR：[Fix flaky test](https://github.com/acme/app/pull/777)',
    }),
    makeMessage({
      id: 'a2',
      kind: 'text',
      role: 'assistant',
      timestamp: '2026-12-01T11:05:00.000Z',
      content: 'Created pull request https://dev.azure.com/acme/platform/_git/core/pullrequest/888 for the follow-up fix.',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/acme/platform/_git/core/pullrequest/888',
      platform: 'ado',
      number: 888,
      repository: 'platform/core',
      createdAt: '2026-12-01T11:05:00.000Z',
    },
    {
      url: 'https://github.com/acme/app/pull/777',
      platform: 'github',
      number: 777,
      title: 'Fix flaky test',
      repository: 'acme/app',
      createdAt: '2026-12-01T11:00:00.000Z',
    },
  ]);
});

test('extracts ADO PR from --query "{id:pullRequestId,url:url}" projection with GUID repo and cd remote lookup', async () => {
  const seenCwds: Array<string | undefined> = [];
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-02T03:21:37.054Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'cd /workspace/repos/orchestrator-worktree && timeout 180 az repos pr create --org https://dev.azure.com/contoso --project Platform --repository 00000000-0000-4000-8000-000000000002 --source-branch feat/export-orders --target-branch main --title "Export orders overnight" --query "{id:pullRequestId,status:status,isDraft:isDraft,url:url}" -o json 2>&1 | tail -8',
      },
      toolResult: {
        content: [
          '{',
          '  "id": 30113,',
          '  "isDraft": false,',
          '  "status": "active",',
          '  "url": "https://dev.azure.com/contoso/00000000-0000-4000-8000-000000000001/_apis/git/repositories/00000000-0000-4000-8000-000000000002/pullRequests/30113"',
          '}',
          'Shell cwd was reset to /workspace/repos/other-worktree',
        ].join('\n'),
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: (cwd) => {
      seenCwds.push(cwd);
      if (cwd === '/workspace/repos/orchestrator-worktree') {
        return 'https://contoso.visualstudio.com/Platform/_git/orchestrator';
      }
      return 'https://otherorg@dev.azure.com/otherorg/OtherProj/_git/other-repo';
    },
  });

  assert.deepEqual(seenCwds, ['/workspace/repos/orchestrator-worktree']);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113',
      platform: 'ado',
      number: 30113,
      title: 'Export orders overnight',
      repository: 'Platform/orchestrator',
      isDraft: false,
      createdAt: '2026-12-02T03:21:37.054Z',
    },
  ]);
});

test('the build and work items a creating command also prints are not PRs', async () => {
  const create = (query: string, content: string) => extractSessionPullRequestsFromMessages([
    makeMessage({
      id: 'm1', timestamp: '2026-12-23T14:15:34.328Z', kind: 'tool_use', toolName: 'Bash',
      toolInput: { command: `az repos pr create --org https://dev.azure.com/contoso --project Platform --repository web --title "Add the pipeline" --query '${query}' -o json; sleep 15; curl -s "$B/build/builds?branchName=refs/pull/$ID/merge" | jq -c '.value[]|{id,status,result}'` },
      toolResult: { content, isError: false },
    }),
  ]);
  const numbers = async (query: string, content: string) => (await create(query, content)).map((pr) => pr.number);

  // As a session of a plan had it: the build stood for a PR that never merged.
  assert.deepEqual(await numbers('{id:pullRequestId,by:createdBy.uniqueName,status:status,auto:autoCompleteSetBy}', [
    '{', '  "auto": null,', '  "by": "alex@example.com",', '  "id": 51349,', '  "status": "active"', '}', 'PR 51349',
    '{', '  "status": "active",', '  "mergeStatus": "succeeded",', '  "reviewers": [', '    {', '      "n": "Dev",', '      "v": 0', '    }', '  ]', '}', 'description intact', '"42954"',
    '{"id":752701,"status":"inProgress","result":null}', '"web-ci"',
  ].join('\n')), [51349]);
  // Nor when nothing else tells them apart than the first one's shape.
  assert.deepEqual(await numbers('{id:pullRequestId}', '{"id":51349,"title":"Add the pipeline"}\n{"id":752701}\n{"id":42954,"state":"Active"}'), [51349]);
  // Several PRs of one script come in one shape.
  assert.deepEqual((await numbers('{id:pullRequestId,status:status}', '{"id":51,"status":"active"}\n{"id":52,"status":"active"}')).sort(), [51, 52]);
  assert.deepEqual(await numbers('{id:pullRequestId}', '{"id":752701,"status":"completed","result":"succeeded"}'), []);
});

test('reads az repos pr create flags from the create call, not from mkdir -p before it', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-16T04:02:14.194Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: [
          "mkdir -p /tmp/pr-order-totals && cat > /tmp/pr-order-totals/description.md <<'EOF'",
          '## Why',
          '',
          'Run it with -p 4 -r 2 --title Wrong.',
          'EOF',
          'cd /work/harbor-worktree && az repos pr create --organization https://dev.azure.com/fabrikam --project Harbor --repository harbor --source-branch alex/order-totals --target-branch master --title "fix(cart): report the order totals in whole cents" --description "@/tmp/pr-order-totals/description.md" --query "{id:pullRequestId,status:status,isDraft:isDraft}" -o json 2>&1 | tail -15',
        ].join('\n'),
      },
      toolResult: {
        content: '{\n  "id": 3000109,\n  "isDraft": false,\n  "status": "active"\n}',
        isError: false,
      },
    }),
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-16T04:03:27.050Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 已创建：[Harbor PR 3000109: fix(cart): report the order totals in whole cents](https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000109)',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'https://fabrikam@dev.azure.com/fabrikam/Harbor/_git/harbor',
  });

  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000109',
      platform: 'ado',
      number: 3000109,
      title: 'fix(cart): report the order totals in whole cents',
      repository: 'harbor',
      isDraft: false,
      createdAt: '2026-12-16T04:02:14.194Z',
    },
  ]);
});

test('reads az -t as the target branch and -d as the description, not as title and draft', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-16T05:00:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'az repos pr create --org https://dev.azure.com/contoso --project Catalog --repository orchestrator -s alex/retry -t main --title "Retry the export" -d "Short description" -o tsv --query "[pullRequestId]"',
      },
      toolResult: { content: '30125', isError: false },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);

  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/orchestrator/pullrequest/30125',
      platform: 'ado',
      number: 30125,
      title: 'Retry the export',
      repository: 'Catalog/orchestrator',
      createdAt: '2026-12-16T05:00:00.000Z',
    },
  ]);
});

test('keeps a gh pr create heredoc body and the flags after it in the create call', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-16T05:10:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: [
          'git push -u origin alex/retry && gh pr create --base main --title "Add retries" --body "$(cat <<\'EOF\'',
          '## Why',
          "It's flaky; retries help | a lot",
          '',
          '1) first',
          'EOF',
          ')" --draft 2>&1 | tail -3',
        ].join('\n'),
      },
      toolResult: { content: 'https://github.com/acme/app/pull/77', isError: false },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);

  assert.deepEqual(prs, [
    {
      url: 'https://github.com/acme/app/pull/77',
      platform: 'github',
      number: 77,
      title: 'Add retries',
      repository: 'acme/app',
      isDraft: true,
      createdAt: '2026-12-16T05:10:00.000Z',
    },
  ]);
});

test('upgrades GUID-based ADO PR from Pass 1 when assistant cites the web URL without duplicating', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-02T03:21:37.054Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'az repos pr create --org https://dev.azure.com/contoso --project Platform --repository 00000000-0000-4000-8000-000000000002 --title "Export orders" --query "{id:pullRequestId,isDraft:isDraft,url:url}" -o json',
      },
      toolResult: {
        content: JSON.stringify({
          id: 30113,
          isDraft: false,
          url: 'https://dev.azure.com/contoso/00000000-0000-4000-8000-000000000001/_apis/git/repositories/00000000-0000-4000-8000-000000000002/pullRequests/30113',
        }),
        isError: false,
      },
    }),
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-02T03:22:32.948Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 30113 已经开好了，跨机器的部署改动和订单导出功能在同一个 PR 里，测试环境复用现有的缓存实例。真正的跨机器导出和下载要等部署到测试环境之后才能验证，本地验证不到。\n\n- PR：https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113',
    }),
  ];

  // Even when the session git remote points to a different org/repo, it must not corrupt the target PR,
  // and the assistant's web URL upgrades the GUID repo cleanly without producing duplicate entries.
  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'https://otherorg@dev.azure.com/otherorg/OtherProj/_git/other-repo',
  });

  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113',
      platform: 'ado',
      number: 30113,
      title: 'Export orders',
      repository: 'Platform/orchestrator',
      isDraft: false,
      createdAt: '2026-12-02T03:21:37.054Z',
    },
  ]);
});

test('captures Chinese "开好了" PR announcement even after a long lead-in sentence', async () => {
  const messages = [
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-02T03:22:32.948Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 30113 已经开好了，跨机器的部署改动和订单导出功能在同一个 PR 里，测试环境复用现有的缓存实例。真正的跨机器导出和下载要等部署到测试环境之后才能验证，本地验证不到，这里补充一些背景说明以确保超过一百六十个字符窗口。\n\n- PR：https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113\n- Work item：新建了 #30102',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/30113',
      platform: 'ado',
      number: 30113,
      repository: 'Platform/orchestrator',
      createdAt: '2026-12-02T03:22:32.948Z',
    },
  ]);
});

test('extracts PRs from REST creation scripts that print only "PR <id>" and from the URL the assistant cites later', async () => {
  const adoScript = (endpoint: string) => [
    'TMPFILE=$(mktemp /tmp/work/create_pr.XXXXXX.py) && cat > "$TMPFILE" <<\'EOF\'',
    'import json, os, urllib.request',
    `URL = "${endpoint}?api-version=7.1"`,
    'body = json.dumps({"sourceRefName": "refs/heads/feat/x", "targetRefName": "refs/heads/master", "title": "Feature"}).encode("utf-8")',
    'req = urllib.request.Request(URL, data=body, method="POST", headers={"Content-Type": "application/json"})',
    'with urllib.request.urlopen(req) as resp:',
    '    pr = json.loads(resp.read())',
    'print("PR", pr["pullRequestId"], pr["status"], "draft:", pr.get("isDraft"))',
    'EOF',
    'python3 -I "$TMPFILE"; rm -f "$TMPFILE"',
  ].join('\n');
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-09T01:32:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: adoScript('https://dev.azure.com/contoso/Catalog/_apis/git/repositories/search/pullrequests') },
      toolResult: { content: 'PR 30121 created: active | draft: False\nsource commit: 1a893ba39c48', isError: false },
    }),
    makeMessage({
      id: 'm1b',
      timestamp: '2026-12-09T01:32:15.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      // Only sets auto-complete; `rm -f` and `/pullrequests/{PR}` still make it look like a creation.
      toolInput: {
        command: [
          'cat > "$TMPFILE" <<\'EOF\'',
          'PR = 30121',
          'URL = f"https://dev.azure.com/contoso/Catalog/_apis/git/repositories/search/pullrequests/{PR}?api-version=7.1"',
          'call(URL, "PATCH", {"completionOptions": {"mergeCommitMessage": f"Merged PR {PR}: Feature"}})',
          'EOF',
          'python3 -I "$TMPFILE"; rm -f "$TMPFILE"',
        ].join('\n'),
      },
      toolResult: { content: "options: {'mergeCommitMessage': 'Merged PR 30121: Feature'}\nmergeStatus: succeeded", isError: false },
    }),
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-09T01:33:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 已经发出：[PR 30121](https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30121)，还在等 CI。',
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-09T03:50:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: adoScript('https://dev.azure.com/contoso/Catalog/_apis/git/repositories/search/pullrequests') },
      toolResult: { content: 'PR 30122 active draft: False\nreviewers: [\'Catalog Reviewers\']', isError: false },
    }),
    makeMessage({
      id: 'm3',
      timestamp: '2026-12-09T04:00:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'python3 scripts/create_pr.py --branch feat/y' },
      toolResult: { content: 'Created pull request #77 for feat/y', isError: false },
    }),
    makeMessage({
      id: 'a2',
      timestamp: '2026-12-09T04:01:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: 'Here is the follow-up: [Add retries](https://github.com/acme/app/pull/77). It depends on https://github.com/acme/app/pull/70.',
    }),
  ];

  // The session runs in another repository; its remote must not replace the endpoint's.
  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'https://dev.azure.com/otherorg/Other/_git/other-repo',
  });

  assert.deepEqual(prs, [
    {
      url: 'https://github.com/acme/app/pull/77',
      platform: 'github',
      number: 77,
      title: 'Add retries',
      repository: 'acme/app',
      createdAt: '2026-12-09T04:00:00.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30122',
      platform: 'ado',
      number: 30122,
      repository: 'Catalog/search',
      createdAt: '2026-12-09T03:50:00.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30121',
      platform: 'ado',
      number: 30121,
      repository: 'Catalog/search',
      createdAt: '2026-12-09T01:32:00.000Z',
    },
  ]);
});

test('extracts PRs from a PR helper script run with source and target branches and from az tsv projections', async () => {
  const helper = 'cd /tmp/work/scripts && python3 ado_pr.py --org contoso --project Catalog --project-id 00000000-0000-4000-8000-000000000001 --repo-id 00000000-0000-4000-8000-000000000002';
  const helperOutput = (id: number, repo: string, isDraft: boolean) => JSON.stringify({
    id,
    url: `https://dev.azure.com/contoso/Catalog/_git/${repo}/pullrequest/${id}`,
    status: 'active',
    isDraft,
    descriptionLength: 3102,
  }, null, 2);
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-09T08:03:58.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: `${helper} --source alex/allowlist --target main --title "Read the allow list" --description-file /tmp/work/pr.md --work-item 30101 2>&1 | grep -v -i token` },
      toolResult: { content: `${helperOutput(30123, 'orchestrator', false)}\nShell cwd was reset to /home/user/repo`, isError: false },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-09T08:06:23.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      // Edits the helper; its text mentions flags but the command does not run a creation.
      toolInput: { command: 'cd /tmp/work/scripts && python3 - <<\'EOF\'\nfrom pathlib import Path\np = Path("ado_pr.py")\ns = p.read_text().replace(\'--work-item\', \'--draft\')\nEOF\ngit log --oneline -1' },
      toolResult: { content: '41:    parser.add_argument("--draft", action="store_true")\n2f9460c6f Check the allow list', isError: false },
    }),
    makeMessage({
      id: 'm3',
      timestamp: '2026-12-09T08:07:01.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: `wc -m /tmp/work/pr-enforce.md; ${helper} --source alex/enforce --target main --title "Check the allow list" --description-file /tmp/work/pr-enforce.md --work-item 30101 --draft 2>&1` },
      toolResult: { content: `3125 /tmp/work/pr-enforce.md\n${helperOutput(30124, 'orchestrator', true)}`, isError: false },
    }),
    makeMessage({
      id: 'm4',
      timestamp: '2026-12-09T08:10:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      // Updates a PR this session did not create.
      toolInput: { command: `${helper} --source alex/other --target main --title "Other" --description-file /tmp/work/other.md --update-pr 30105` },
      toolResult: { content: helperOutput(30105, 'orchestrator', false), isError: false },
    }),
    makeMessage({
      id: 'm5',
      timestamp: '2026-11-26T05:44:12.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'az repos pr create --org https://dev.azure.com/contoso --project Catalog --repository orchestrator --source-branch alex/design --target-branch main --title "Import service design" --description "$(cat /tmp/work/design.md)" --work-items 30101 -o tsv --query "[pullRequestId,status,isDraft]" 2>&1',
      },
      toolResult: { content: '30109\nactive\nfalse\nShell cwd was reset to /home/user/repo', isError: false },
    }),
    makeMessage({
      id: 'm6',
      timestamp: '2026-11-23T06:47:27.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      // The first line is the description length, not the PR number.
      toolInput: {
        command: 'python3 - <<\'EOF\'\nprint(len(body))\nEOF\ncurl -s -X POST -H "Content-Type: application/json" -d @/tmp/work/pr3.json "https://dev.azure.com/contoso/Catalog/_apis/git/repositories/orchestrator/pullrequests?api-version=7.1" | python3 -c "import json,sys;d=json.load(sys.stdin);print(d[\'pullRequestId\'], d[\'status\'])"',
      },
      toolResult: { content: '1621\n30108 active', isError: false },
    }),
  ];

  // The session runs in another repository; its remote must not be used for any of these.
  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'https://dev.azure.com/otherorg/Other/_git/other-repo',
  });

  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/orchestrator/pullrequest/30109',
      platform: 'ado',
      number: 30109,
      title: 'Import service design',
      repository: 'Catalog/orchestrator',
      createdAt: '2026-11-26T05:44:12.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/orchestrator/pullrequest/30124',
      platform: 'ado',
      number: 30124,
      title: 'Check the allow list',
      repository: 'Catalog/orchestrator',
      isDraft: true,
      createdAt: '2026-12-09T08:07:01.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Catalog/_git/orchestrator/pullrequest/30123',
      platform: 'ado',
      number: 30123,
      title: 'Read the allow list',
      repository: 'Catalog/orchestrator',
      isDraft: false,
      createdAt: '2026-12-09T08:03:58.000Z',
    },
  ]);
});

test('links PR numbers printed among other numbers by a creation script to the URLs the assistant cites', async () => {
  const create = (args: string) => `export ADO_TOKEN=$(az account get-access-token --query accessToken -o tsv) && python3 /tmp/work/pr/create_pr.py ${args}`;
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-09T13:32:34.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: create('alex/export-infra master "feat: export infrastructure" /tmp/work/pr/pr-a.md') },
      toolResult: { content: '3000106', isError: false },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-12-09T13:38:57.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      // The description length is printed before the new PR's number.
      toolInput: { command: `python3 - <<'EOF'\nprint(len(open('/tmp/work/pr/pr-b.md').read()))\nEOF\n${create('alex/resume-export alex/export-infra "feat: resume an export by its ID" /tmp/work/pr/pr-b.md')}` },
      toolResult: { content: '3582\n3000107', isError: false },
    }),
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-09T13:39:23.000Z',
      kind: 'text',
      role: 'assistant',
      content: [
        '**PR 列表**',
        '',
        '| PR | 分支 → 目标 | 内容 |',
        '|---|---|---|',
        '| [!3000106](https://dev.azure.com/contoso/Platform/_git/platform/pullrequest/3000106) | export-infra → master | 导出任务表和跨机器下载 |',
        '| [!3000107](https://dev.azure.com/contoso/Platform/_git/platform/pullrequest/3000107) | resume-export → export-infra | 按编号继续导出 |',
        '',
        '另见 [!3582](https://dev.azure.com/contoso/Platform/_git/platform/pullrequest/3581)。',
      ].join('\n'),
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/Platform/_git/platform/pullrequest/3000107',
      platform: 'ado',
      number: 3000107,
      repository: 'platform',
      createdAt: '2026-12-09T13:38:57.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Platform/_git/platform/pullrequest/3000106',
      platform: 'ado',
      number: 3000106,
      repository: 'platform',
      createdAt: '2026-12-09T13:32:34.000Z',
    },
  ]);
});

test('captures Chinese "已经发出" PR announcements but not 发出 meaning "emit"', async () => {
  const messages = [
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-09T01:33:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 已经发出：[PR 30121](https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30121)，还在等 CI。',
    }),
    makeMessage({
      id: 'a2',
      timestamp: '2026-12-09T02:00:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: '失败的测试收到了别的测试发出的指标，和这次改动无关，PR 描述里已写明。\n- **PR：** https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30126',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs.map((pr) => pr.url), ['https://dev.azure.com/contoso/Catalog/_git/search/pullrequest/30121']);
});

test('lists PRs from a PR script "create" subcommand with positional arguments', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-11-05T08:55:45.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'wc -c harbor-description.md; python3 ~/tools/ado_pr.py create fabrikam Harbor harbor alex/greeting master "feat(cart): greeting" harbor-description.md',
      },
      toolResult: {
        content: '3185 harbor-description.md\n3000101 https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000101',
        isError: false,
      },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-11-05T09:10:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'python3 ~/tools/ado_pr.py create-thread 3000102 "Addressed"' },
      toolResult: { content: 'thread 7 on https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000102', isError: false },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs.map((pr) => pr.url), ['https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000101']);
});

test('lists PRs created with a repository selector before the subcommand, not checks or comments', async () => {
  const run = (args: string, id: number) => makeMessage({
    provider: 'codex',
    toolName: 'Bash',
    toolInput: { command: `/bin/bash -lc 'set -e; python3 $L/pr-ado.py ${args}'` },
    toolResult: { content: `https://dev.azure.com/acme/Shop/_git/api/pullrequest/${id}\n`, isError: false },
  });

  const prs = await extractSessionPullRequestsFromMessages([
    run('API create', 101),
    run('web create && python3 $L/pr-ado.py web comment', 102),
    run('API status', 103),
    run('API update', 104),
    run('API create-thread', 105),
    run('comment create', 106),
    run('review submit', 107),
    run('list open', 108),
    run('API create --update-pr 109', 109),
  ]);
  assert.deepEqual(prs.map((pr) => pr.number), [102, 101]);
});

test('recognizes a shell helper reused to open PRs in several repositories in one session', async () => {
  const run = (command: string, repo: string, id: number, isError = false) => {
    const url = `https://github.com/acme/${repo}/pull/${id}`;
    return makeMessage({
      provider: 'codex',
      toolName: 'Bash',
      toolInput: { command: `/bin/bash -lc '${command}'` },
      toolResult: { content: `${url}\n${JSON.stringify({ url, isDraft: repo === 'python' })}`, isError },
    });
  };
  const define = (body: string) => [
    `cat >$L/gh-open.sh <<'"'"'SH'"'"'`,
    body,
    'SH',
  ].join('\n');
  const more = run('bash $L/gh-open.sh PY acme/python main --draft', 'python', 42);
  const prs = await extractSessionPullRequestsFromMessages([
    run(`${define('gh pr create --repo "$2" --base "$3"')}\nbash $L/gh-open.sh S acme/specs main`, 'specs', 41),
    more,
    run('git push origin HEAD && bash "$L/gh-open.sh" JS acme/js main', 'js', 43),
    run('bash $L/gh-open.sh X acme/other main', 'other', 44, true),
    run('cat $L/gh-open.sh; gh pr view 45 --json url', 'old', 45),
    run('bash /elsewhere/gh-open.sh', 'other', 46),
    run(`${define('gh pr view "$1"')}\nbash $L/gh-open.sh 47`, 'old', 47),
    run('bash $L/gh-open.sh 48', 'old', 48),
  ]);
  assert.deepEqual(prs.map((pr) => [pr.repository, pr.number, pr.isDraft]), [
    ['acme/js', 43, false],
    ['acme/python', 42, true],
    ['acme/specs', 41, false],
  ]);
  assert.deepEqual(await extractSessionPullRequestsFromMessages([more]), []);
});

test('attributes a creation only to the helper whose own script contains the create command', async () => {
  const run = (command: string, id?: number) => makeMessage({
    toolName: 'Bash',
    toolInput: { command },
    toolResult: { content: id ? `https://dev.azure.com/acme/Shop/_git/api/pullrequest/${id}` : '', isError: false },
  });
  const prs = await extractSessionPullRequestsFromMessages([
    run([
      'cat > list-open.sh <<END',
      'az repos pr list',
      'END',
      'cat > submit.sh <<END',
      'az repos pr create --source-branch "$1" --target-branch main',
      'END',
    ].join('\n')),
    run('sh list-open.sh', 60),
    run('sh submit.sh feature', 61),
    run('sh submit.sh --id 62', 62),
  ]);
  assert.deepEqual(prs.map((pr) => pr.number), [61]);
});

test('backs up unknown helpers with an explicit, counted PR list and matching successful output', async () => {
  const github = 'https://github.com/acme/sdk/pull/34';
  const ado = 'https://dev.azure.com/acme/Shop/_git/api/pullrequest/35';
  const old = 'https://github.com/acme/design/pull/34';
  const run = (output: string, command = 'python3 release.py', isError = false) => makeMessage({
    toolName: 'Bash', toolInput: { command }, toolResult: { content: output, isError },
  });
  const report = (heading: string) => makeMessage({
    kind: 'text',
    role: 'assistant',
    content: [
      heading, '', '验证结果。'.repeat(80), '', '### PR 列表', '| 模块 | PR |', '|---|---|',
      `| SDK | [34](${github}) |`, `| API | [35](${ado}) |`, '', `另一个会话的设计：[34](${old})。`,
    ].join('\n'),
  });
  const announced = report('已发布 **2 个 PR**。');
  const commands = [run(old), run(`pushed\n${github}\n`), run(ado)];
  const urls = async (messages: NormalizedMessage[]) =>
    (await extractSessionPullRequestsFromMessages(messages)).map(pr => pr.url);
  assert.deepEqual(await urls([...commands, announced]), [ado, github]);
  assert.deepEqual(await urls([...commands, report('Created 2 pull requests:')]), [ado, github]);
  assert.deepEqual(await urls([...commands, report('已发布 3 个 PR。')]), []);
  assert.deepEqual(await urls([...commands, report('检查了 2 个 PR。')]), []);
  assert.deepEqual(await urls([...commands, report('尚未发布 2 个 PR。')]), []);
  assert.deepEqual(await urls([run(old), announced, run(ado)]), []);
  assert.deepEqual(await urls([run(github, 'gh pr view 34'), run(ado, 'python3 release.py', true), announced]), []);
  // A parallel command can print the ADO URL from a file while checking GitHub.
  // Only the GitHub link was the subject of that read-only check.
  assert.deepEqual(await urls([
    run(`${ado}\n${github}`, 'cat $L/api.url; gh pr view 34 --json url'),
    run(ado), run(github), announced,
  ]), [ado]);
  assert.deepEqual(await urls([
    makeMessage({ kind: 'text', role: 'user', content: ado }),
    run(ado), run(`See ${github} for details`), announced,
  ]), []);
  // The ordinary nearby "已创建 PR" heuristic must not count every link in a short report.
  const short = makeMessage({
    kind: 'text', role: 'assistant',
    content: `已创建 2 个 PR：\n- ${github}\n- ${ado}\n\n参考设计：${old}`,
  });
  assert.deepEqual(await urls([run(github), run(ado, `echo ${ado}`), run(old), short]), [github]);
});

test('keeps an announced PR whose link the user pastes or a read-only command prints only afterwards', async () => {
  const messages = [
    makeMessage({
      id: 'a1',
      timestamp: '2026-12-08T08:33:24.000Z',
      kind: 'text',
      role: 'assistant',
      content: 'PR 已发出：[PR 30120](https://northwind.visualstudio.com/Storefront/_git/checkout-orchestrator/pullrequest/30120)，merge 检查已通过。',
    }),
    makeMessage({
      id: 'u1',
      timestamp: '2026-12-08T09:47:45.000Z',
      kind: 'text',
      role: 'user',
      content: '看下这个comment https://northwind.visualstudio.com/Storefront/_git/checkout-orchestrator/pullRequest/30120?discussionId=7001',
    }),
    makeMessage({
      id: 'a2',
      timestamp: '2026-12-08T10:00:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: 'harbor-images 的 PR 已经建好了：[PR 3000103](https://dev.azure.com/fabrikam/Harbor/_git/harbor-images/pullrequest/3000103)。',
    }),
    makeMessage({
      id: 'm1',
      timestamp: '2026-12-08T11:00:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'az repos pr show --id 30106 --org https://dev.azure.com/northwind --query description -o tsv' },
      toolResult: {
        content: 'Depends on [PR 3000103](https://dev.azure.com/fabrikam/Harbor/_git/harbor-images/pullrequest/3000103).',
        isError: false,
      },
    }),
    // Pasted before the announcement: an existing PR.
    makeMessage({
      id: 'u2',
      timestamp: '2026-12-08T12:00:00.000Z',
      kind: 'text',
      role: 'user',
      content: 'Please fix https://github.com/acme/specs/pull/30111',
    }),
    makeMessage({
      id: 'a3',
      timestamp: '2026-12-08T12:30:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: '已创建 PR 的修复：[acme/specs#30111](https://github.com/acme/specs/pull/30111)',
    }),
    // Pasted afterwards, but the claim in the reply is about another PR.
    makeMessage({
      id: 'a4',
      timestamp: '2026-12-08T13:00:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: '三件事都处理了：PR 30112 已更新，Harbor 的 PR 已开出来，demo 页面也能测新流程，只是本地的 checkout 需要先 pull。\n\n'
        + '## 1. acme/specs#30112\n已用 `alex` 更新了 [PR 30112](https://github.com/acme/specs/pull/30112)：标题和描述都改了。',
    }),
    makeMessage({
      id: 'u3',
      timestamp: '2026-12-08T13:30:00.000Z',
      kind: 'text',
      role: 'user',
      content: 'https://github.com/acme/specs/pull/30112 的描述再改一下',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs.map((pr) => pr.url), [
    'https://dev.azure.com/fabrikam/Harbor/_git/harbor-images/pullrequest/3000103',
    'https://northwind.visualstudio.com/Storefront/_git/checkout-orchestrator/pullrequest/30120',
  ]);
});

test('does not take 还没提交 ("not committed yet") as a PR announcement', async () => {
  const messages = [
    makeMessage({
      id: 'a1',
      kind: 'text',
      role: 'assistant',
      content: 'Harbor 的改动在这个 worktree 里，测试都通过了，还没提交。\n\n## PR [acme/app#901](https://github.com/acme/app/pull/901)',
    }),
  ];

  assert.deepEqual(await extractSessionPullRequestsFromMessages(messages), []);
});

test('treats POSTs to the pulls collection as creations, not POSTs that comment on an existing PR', async () => {
  const messages = [
    makeMessage({
      id: 'm1',
      timestamp: '2026-11-10T04:02:39.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'gh api -X POST repos/acme/docs/pulls -f title="Add article" -f head="me:article" -f base=main --jq \'{number,html_url}\'',
      },
      toolResult: { content: '{"html_url":"https://github.com/acme/docs/pull/15398","number":15398}', isError: false },
    }),
    makeMessage({
      id: 'm2',
      timestamp: '2026-11-10T05:00:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'gh api -X POST /repos/acme/docs/pulls/15000/comments -f body="nit"' },
      toolResult: {
        content: '{"html_url":"https://github.com/acme/docs/pull/15000#discussion_r1","pull_request_url":"https://api.github.com/repos/acme/docs/pulls/15000"}',
        isError: false,
      },
    }),
    makeMessage({
      id: 'm3',
      timestamp: '2026-11-10T06:00:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'az rest --method post --uri "https://dev.azure.com/acme/proj/_apis/git/repositories/repo/pullrequests/901/threads?api-version=7.1" --body @thread.json',
      },
      toolResult: {
        content: '{"id": 5, "_links": {"self": {"href": "https://dev.azure.com/acme/proj/_apis/git/repositories/repo/pullRequests/901/threads/5"}}}',
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: () => 'https://dev.azure.com/acme/proj/_git/repo',
  });
  assert.deepEqual(prs.map((pr) => pr.url), ['https://github.com/acme/docs/pull/15398']);
});

test('enrichPullRequestsWithStatus attaches cached and drive statuses on fast path and inspects live when includeStatus is true', async () => {
  clearPrInspectorCaches();
  try {
    const ghUrl = 'https://github.com/acme/codey/pull/201';
    const adoUrl = 'https://dev.azure.com/contoso/Platform/_git/orchestrator/pullrequest/501';
    const ghTarget = parsePullRequestTargetUrl(ghUrl)!;

    recordPullRequestSnapshot(
      {
        target: ghTarget,
        title: 'Cached GitHub PR',
        prState: 'open',
        isDraft: false,
        headSha: 'abc',
        hasConflicts: true,
        checks: [{ name: 'ci', state: 'failed', isBlocking: true }],
        unresolvedThreads: [],
        approvalSatisfied: false,
        approvalDetail: 'REVIEW_REQUIRED',
        autoMergeEnabled: false,
        canMergeNow: false,
      },
      '2026-12-07T10:00:00.000Z',
    );

    const drive: PrAutoDriveState = {
      id: 'drive-501',
      sessionId: 'sess-1',
      prUrl: adoUrl,
      platform: 'ado',
      prNumber: 501,
      status: 'merged',
      config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: false, requestReview: true },
      wakeups: 1,
      maxWakeups: 10,
      lastCheckedAt: '2026-12-07T10:05:00.000Z',
      lastWakeupAt: null,
      lastSummary: {
        prState: 'merged',
        isDraft: false,
        hasConflicts: false,
        ciPending: 0,
        ciFailed: 0,
        ciPassed: 3,
        unresolvedComments: 0,
        approvalSatisfied: true,
        autoMergeEnabled: true,
        failingChecks: [],
        pendingChecks: [],
      },
      lastError: null,
      workerSessionId: null,
      workerBusy: false,
      deploy: null,
      reviewRequest: null,
      createdAt: '2026-12-07T09:00:00.000Z',
      updatedAt: '2026-12-07T10:05:00.000Z',
    };

    let inspectedUrls: string[] = [];
    const basePrs = [
      { url: ghUrl, platform: 'github' as const, number: 201, isDraft: true },
      { url: adoUrl, platform: 'ado' as const, number: 501, title: 'ADO PR', isDraft: false },
    ];

    // Fast path (includeStatus: false): uses cached + drive status with zero live calls.
    const fast = await enrichPullRequestsWithStatus(basePrs, {
      includeStatus: false,
      drives: [drive],
      inspectStatus: async (url) => {
        inspectedUrls.push(url);
        return null;
      },
    });
    assert.deepEqual(inspectedUrls, []);
    assert.equal(fast[0]?.status?.hasConflicts, true);
    assert.equal(fast[0]?.isDraft, false);
    assert.equal(fast[0]?.title, 'Cached GitHub PR');
    assert.equal(fast[1]?.status?.state, 'merged');

    // Live path (includeStatus: true, forceRefresh: true): inspects live and updates status.
    inspectedUrls = [];
    const live = await enrichPullRequestsWithStatus(basePrs, {
      includeStatus: true,
      forceRefresh: true,
      drives: [drive],
      inspectStatus: async (url) => {
        inspectedUrls.push(url);
        if (url === ghUrl) {
          return {
            title: 'Resolved GitHub PR',
            status: {
              state: 'merged',
              isDraft: false,
              hasConflicts: false,
              ciPending: 0,
              ciFailed: 0,
              ciPassed: 2,
              unresolvedComments: 0,
              approvalSatisfied: true,
              autoMergeEnabled: true,
            },
          };
        }
        throw new Error('transient ADO error');
      },
    });

    assert.deepEqual(inspectedUrls, [ghUrl, adoUrl]);
    assert.equal(live[0]?.status?.state, 'merged');
    assert.equal(live[0]?.title, 'Resolved GitHub PR');
    // Failed live inspection on ADO PR gracefully retains its drive fallback status.
    assert.equal(live[1]?.status?.state, 'merged');
  } finally {
    clearPrInspectorCaches();
  }
});

test('extracts PRs from Antigravity JSON-wrapped run_command output, trailing stdout, and truncated JSON', async () => {
  const seenCwds: Array<string | undefined> = [];
  const messages = [
    // 1. Custom PR script printing JSON followed by `git status --short`, wrapped in Antigravity `{"output":"..."}`.
    makeMessage({
      id: 'ag-1',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:06:41.960Z',
      kind: 'tool_use',
      toolId: 'call-ag-1',
      toolName: 'run_command',
      toolInput: {
        CommandLine: 'python3 /tmp/scratch/create_pr.py && git status --short',
        Cwd: '/workspace/repos/foundry',
      },
    }),
    makeMessage({
      id: 'ag-1-res',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:06:43.130Z',
      kind: 'tool_result',
      toolId: 'call-ag-1',
      toolName: 'run_command',
      content: JSON.stringify({
        output: `${JSON.stringify({
          pullRequestId: 3000104,
          url: 'https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000104',
          title: 'feat: add cart drawer behind a flag',
        })}\r\n M app/src/auth.ts\r\n`,
      }),
      isError: false,
    }),
    // 2. Plain `gh pr create` URL wrapped in `{"output":"https://...\r\n"}`.
    makeMessage({
      id: 'ag-2',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:07:00.000Z',
      kind: 'tool_use',
      toolId: 'call-ag-2',
      toolName: 'run_command',
      toolInput: {
        CommandLine: 'gh pr create --title "Wrapped GitHub PR"',
      },
      toolResult: {
        content: JSON.stringify({ output: 'https://github.com/acme/sdk/pull/321\r\n' }),
        isError: false,
      },
    }),
    // 3. `az repos pr create --query pullRequestId -o tsv` using Antigravity `Cwd` and `{"output":"30114\r\n"}`.
    makeMessage({
      id: 'ag-3',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:08:00.000Z',
      kind: 'tool_use',
      toolId: 'call-ag-3',
      toolName: 'run_command',
      toolInput: {
        CommandLine: 'az repos pr create --title "Cwd remote PR" --query pullRequestId -o tsv',
        Cwd: '/workspace/repos/other-repo',
      },
      toolResult: {
        content: JSON.stringify({ output: '30114\r\n' }),
        isError: false,
      },
    }),
    // 4. Truncated outer JSON envelope where URL is immediately followed by `\"` in raw text.
    makeMessage({
      id: 'ag-4',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:09:00.000Z',
      kind: 'tool_use',
      toolId: 'call-ag-4',
      toolName: 'run_command',
      toolInput: {
        CommandLine: 'python3 /tmp/create_pr.py',
      },
      toolResult: {
        content: '{"output":"{\\"url\\":\\"https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000105\\",\\"truncated',
        isError: false,
      },
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages, {
    getGitRemoteUrl: (cwd) => {
      seenCwds.push(cwd);
      if (cwd === '/workspace/repos/other-repo') {
        return 'https://dev.azure.com/contoso/Core/_git/backend';
      }
      return 'https://dev.azure.com/other/Wrong/_git/wrong';
    },
  });

  assert.deepEqual(seenCwds, ['/workspace/repos/other-repo']);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000105',
      platform: 'ado',
      number: 3000105,
      repository: 'ProjectA/web-app',
      createdAt: '2026-12-08T07:09:00.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/Core/_git/backend/pullrequest/30114',
      platform: 'ado',
      number: 30114,
      title: 'Cwd remote PR',
      repository: 'Core/backend',
      createdAt: '2026-12-08T07:08:00.000Z',
    },
    {
      url: 'https://github.com/acme/sdk/pull/321',
      platform: 'github',
      number: 321,
      title: 'Wrapped GitHub PR',
      repository: 'acme/sdk',
      createdAt: '2026-12-08T07:07:00.000Z',
    },
    {
      url: 'https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000104',
      platform: 'ado',
      number: 3000104,
      title: 'feat: add cart drawer behind a flag',
      repository: 'ProjectA/web-app',
      createdAt: '2026-12-08T07:06:41.960Z',
    },
  ]);
});

test('handles actionable .url.json PR artifacts while excluding read-only and passive bookmarks', async () => {
  const messages = [
    // Read-only wrapped PR view should still exclude PR #900 even if bookmarked later.
    makeMessage({
      id: 'ro-1',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'run_command',
      toolInput: { CommandLine: 'gh pr view 900' },
      toolResult: {
        content: JSON.stringify({ output: 'url: https://github.com/acme/repo/pull/900\r\n' }),
        isError: false,
      },
    }),
    // Actionable bookmark for read-only PR #900 must remain excluded.
    makeMessage({
      id: 'art-excluded',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'create_file',
      toolInput: {
        TargetFile: '/brain/PR 900.url.json',
        Description: 'Bookmark created PR #900',
        ArtifactMetadata: { UserFacing: true, Summary: 'PR #900' },
        CodeContent: JSON.stringify({
          url: 'https://github.com/acme/repo/pull/900',
          title: 'PR #900: Existing PR',
        }),
      },
      toolResult: { content: 'ok', isError: false },
    }),
    // Passive bookmark (`UserFacing: false`) must be ignored.
    makeMessage({
      id: 'art-passive',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'write_to_file',
      toolInput: {
        TargetFile: '/brain/Ref PR 901.url.json',
        Description: 'Reference PR created earlier',
        ArtifactMetadata: { UserFacing: false, Summary: 'Reference PR #901' },
        CodeContent: JSON.stringify({
          url: 'https://github.com/acme/repo/pull/901',
          title: 'PR #901: Reference only',
        }),
      },
      toolResult: { content: 'ok', isError: false },
    }),
    // Actionable bookmark (`UserFacing: true`) for a PR announced only by number in assistant prose.
    makeMessage({
      id: 'art-created',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:06:59.247Z',
      kind: 'tool_use',
      toolName: 'create_file',
      toolInput: {
        TargetFile: '/brain/PR 3000104.url.json',
        Description: 'Bookmark ADO PR #3000104 for review',
        ArtifactMetadata: { UserFacing: true, Summary: 'ADO PR #3000104' },
        CodeContent: JSON.stringify({
          url: 'https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000104',
          title: 'PR #3000104: feat(demo-feature): add cart drawer',
        }),
      },
      toolResult: { content: 'Create PR URL artifact', isError: false },
    }),
    makeMessage({
      id: 'asst-1',
      provider: 'antigravity',
      timestamp: '2026-12-08T07:07:25.620Z',
      kind: 'text',
      role: 'assistant',
      content: '已经全部完成，并已 commit、push 且创建好 PR **#3000104**（已通过上方卡片附带 PR 链接）。',
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs, [
    {
      url: 'https://dev.azure.com/contoso/ProjectA/_git/web-app/pullrequest/3000104',
      platform: 'ado',
      number: 3000104,
      title: 'feat(demo-feature): add cart drawer',
      repository: 'ProjectA/web-app',
      createdAt: '2026-12-08T07:06:59.247Z',
    },
  ]);
});

test('reads PRs created by Antigravity scratch scripts named for it or posting through an argv list', async () => {
  const scratch = '/sessions/ea70/sdk/app/brain/ea70/scratch';
  const run = (id: string, command: string, output: string) => makeMessage({
    id,
    provider: 'antigravity',
    timestamp: `2026-12-22T01:58:${id.padStart(2, '0')}.000Z`,
    kind: 'tool_use',
    toolName: 'run_command',
    toolInput: { CommandLine: command, Cwd: '/home/alex/checkout/tasks/codey-ado-30104/checkout-orchestrator' },
    toolResult: { content: JSON.stringify({ output }), isError: false },
  });
  const messages = [
    // A script whose name carries a suffix after `pr`.
    run('1', `python3 ${scratch}/create_pr_30104.py`, [
      'Created PR #30130',
      'Linked work items: [30104]',
      '{"pullRequestId": 30130, "url": "https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30130", "mergeStatus": "succeeded"}',
      '',
    ].join('\r\n')),
    // The creation verb is not next to `pr`.
    run('2', `python3 ${scratch}/open_cart_pr.py`, [
      'Created Task #30103',
      'Created PR #30127: https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30127',
      '',
    ].join('\r\n')),
    // An inline script that POSTs with `az rest` through subprocess argv.
    run('3', [
      "python3 - <<'PY'",
      'import json, subprocess',
      'uri = f"https://dev.azure.com/northwind/{PROJECT_ID}/_apis/git/repositories/{REPO_ID}/pullrequests?api-version=7.1"',
      'res = subprocess.run(["az", "rest", "--method", "post", "--resource", ADO_RESOURCE, "--uri", uri, "--body", f"@{body_path}"], capture_output=True, text=True)',
      'PY',
    ].join('\n'), [
      'Description length: 3898',
      '{"pullRequestId": 30128, "status": "active", "url": "https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30128"}',
      '',
    ].join('\r\n')),
    // Named for an existing PR's comments, or reading with GET: not creations.
    run('4', `python3 ${scratch}/create_pr_comment.py`, 'Posted to https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30118\r\n'),
    run('5', [
      "python3 - <<'PY'",
      'uri = f"https://dev.azure.com/northwind/{PROJECT_ID}/_apis/git/repositories/{REPO_ID}/pullrequests?api-version=7.1"',
      'subprocess.run(["az", "rest", "--method", "get", "--uri", uri])',
      'PY',
    ].join('\n'), '{"pullRequestId": 30119, "url": "https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30119"}\r\n'),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(prs.map((pr) => pr.url), [
    'https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30128',
    'https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30127',
    'https://dev.azure.com/northwind/Storefront/_git/checkout-orchestrator/pullrequest/30130',
  ]);
});

test('finds the plans a session made with codey-ado-plan, however the harness wraps the output', () => {
  const tree = (organization: string, id: number, created = 7) =>
    `#${id} Team dashboard\n#${id + 1} CI\n\n#${id} Team dashboard\n└─ [ci] #${id + 1} CI\n\n${created} created. https://dev.azure.com/${organization}/My%20Project/_workitems/edit/${id}`;
  const run = (toolName: string, toolInput: unknown, content: string, fields: Partial<NormalizedMessage> = {}) =>
    makeMessage({ toolName, toolInput, toolResult: { content, isError: false }, ...fields });
  const script = '/opt/skills/codey-ado-plan/plan.mjs';
  assert.deepEqual(extractSessionPlansFromMessages([
    // The script named by a variable, more commands after it, and one of those failing.
    run('Bash', { command: `S=${script}\nnode $S create ~/.codey/ado-plans/a.json; echo "exit $?"\naz rest --url x` }, `${tree('Contoso', 100)}\nexit 0\nERROR: denied`, {
      toolResult: { content: `${tree('Contoso', 100)}\nexit 0\nERROR: denied`, isError: true },
    }),
    makeMessage({ provider: 'antigravity', toolId: 'call-1', toolName: 'run_command', toolInput: { CommandLine: `node ${script} create plan.json` } }),
    makeMessage({ provider: 'antigravity', kind: 'tool_result', toolId: 'call-1', content: JSON.stringify({ output: `${tree('fabrikam', 200).replace(/\n/g, '\r\n')}\r\n` }) }),
    run('exec_command', { cmd: `node ${script} create plan.json` }, `Exit code: 0\nOutput:\n${tree('contoso', 300)}\n`, { provider: 'codex' }),
    // Items added to a plan that exists, by a later run on the same file.
    run('Bash', { command: `node ${script} create ~/.codey/ado-plans/a.json` }, tree('contoso', 100, 1)),
  ]), [{ organization: 'contoso', id: 100 }, { organization: 'fabrikam', id: 200 }, { organization: 'contoso', id: 300 }]);

  assert.deepEqual(extractSessionPlansFromMessages([
    run('Bash', { command: `node ${script} check plan.json` }, '#1 Team dashboard\n\n7 to create, 0 exist. Azure DevOps accepts the new ones; nothing was written.'),
    run('Bash', { command: `node ${script} create plan.json` }, '#100 Team dashboard\nItem "ci" got no answer; look for it first.'),
    run('Bash', { command: `node ${script} read https://dev.azure.com/contoso/P/_workitems/edit/100 plan.json` }, '#100 Team dashboard\n\nWritten to plan.json.'),
    // Another session's output, printed again.
    run('Bash', { command: 'cat /tmp/other-session.log' }, tree('contoso', 100)),
    makeMessage({ kind: 'text', role: 'assistant', content: tree('contoso', 100) }),
  ]), []);
});

test('does not misread preceding stdout numbers as PR IDs when az repos pr create -o tsv is captured or preceded by output', async () => {
  const messages = [
    // 1. Exact reproduction: description length printed first, then `pr=$(az repos pr create ... -o tsv) && echo "PR $pr"`.
    makeMessage({
      id: 'tsv-1',
      timestamp: '2026-12-21T05:19:27.663Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: [
          'python3 -c "print(len(open(\'/tmp/desc.md\',encoding=\'utf-8\').read()))";',
          'pr=$(az repos pr create --org https://fabrikam.visualstudio.com --project Harbor --repository harbor --source-branch feat/metrics --target-branch master --title "feat(cart): wire metrics" --description "$(cat /tmp/desc.md)" --query pullRequestId -o tsv)',
          '&& echo "PR $pr";',
          'az repos pr show --id "$pr" --org https://fabrikam.visualstudio.com --query "{status:status,source:sourceRefName}" -o json',
        ].join(' '),
      },
      toolResult: {
        content: '2655\nPR 3000110\n{\n  "source": "refs/heads/feat/metrics",\n  "status": "active"\n}',
        isError: false,
      },
    }),
    // 2. Captured `pr=$(az ... --repository harbor)` with no later assistant URL mention still builds the PR from CLI flags.
    makeMessage({
      id: 'tsv-2',
      timestamp: '2026-12-21T05:20:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'pr=$(az repos pr create --org https://fabrikam.visualstudio.com --project Harbor --title "Captured az PR" --query pullRequestId -o tsv --repository harbor) && echo "PR $pr"',
      },
      toolResult: {
        content: 'PR 3000111',
        isError: false,
      },
    }),
    // 3. Preceding python stdout + bare `az ... -o tsv` without label: neither number is trusted until the assistant cites the URL.
    makeMessage({
      id: 'tsv-3',
      timestamp: '2026-12-21T05:21:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'python3 -c "print(2655)"; az repos pr create --org https://fabrikam.visualstudio.com --project Harbor --repository harbor --title "Bare after python" --query pullRequestId -o tsv',
      },
      toolResult: {
        content: '2655\n3000112',
        isError: false,
      },
    }),
    // 4. Multiple labelled PR numbers in output: ambiguous, so wait for assistant URL citation instead of picking the first.
    makeMessage({
      id: 'tsv-4',
      timestamp: '2026-12-21T05:22:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: 'echo "Follows PR 100"; pr=$(az repos pr create --org https://fabrikam.visualstudio.com --project Harbor --repository harbor --title "Follow-up PR" --query pullRequestId -o tsv) && echo "PR $pr"',
      },
      toolResult: {
        content: 'Follows PR 100\nPR 3000113',
        isError: false,
      },
    }),
    // 5. Silent setup (mkdir, redirected heredoc, cd, timeout) before direct `az ... -o tsv` still reads the first TSV ID.
    makeMessage({
      id: 'tsv-5',
      timestamp: '2026-12-21T05:23:00.000Z',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: {
        command: [
          "mkdir -p /tmp/pr && cat > /tmp/pr/desc.md <<'EOF'",
          'PR body',
          'EOF',
          'cd /work/repo && timeout 180 az repos pr create --org https://dev.azure.com/contoso --project Catalog --repository orchestrator --title "Silent setup TSV" -o tsv --query "[pullRequestId,status,isDraft]" 2>&1',
        ].join('\n'),
      },
      toolResult: {
        content: '30110\nactive\nfalse\nShell cwd was reset to /work/repo',
        isError: false,
      },
    }),
    makeMessage({
      id: 'tsv-asst',
      timestamp: '2026-12-21T05:24:00.000Z',
      kind: 'text',
      role: 'assistant',
      content: [
        '- [Harbor PR 3000110](https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000110)',
        '- [Harbor PR 3000112](https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000112)',
        '- [Harbor PR 3000113](https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000113)',
      ].join('\n'),
    }),
  ];

  const prs = await extractSessionPullRequestsFromMessages(messages);
  assert.deepEqual(
    prs.map((pr) => ({ number: pr.number, url: pr.url, title: pr.title, createdAt: pr.createdAt })),
    [
      {
        number: 3000113,
        url: 'https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000113',
        title: 'Harbor PR 3000113',
        createdAt: '2026-12-21T05:22:00.000Z',
      },
      {
        number: 3000112,
        url: 'https://fabrikam.visualstudio.com/Harbor/_git/harbor/pullrequest/3000112',
        title: 'Harbor PR 3000112',
        createdAt: '2026-12-21T05:21:00.000Z',
      },
      {
        number: 30110,
        url: 'https://dev.azure.com/contoso/Catalog/_git/orchestrator/pullrequest/30110',
        title: 'Silent setup TSV',
        createdAt: '2026-12-21T05:23:00.000Z',
      },
      {
        number: 3000111,
        url: 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000111',
        title: 'Captured az PR',
        createdAt: '2026-12-21T05:20:00.000Z',
      },
      {
        number: 3000110,
        url: 'https://dev.azure.com/fabrikam/Harbor/_git/harbor/pullrequest/3000110',
        title: 'feat(cart): wire metrics',
        createdAt: '2026-12-21T05:19:27.663Z',
      },
    ],
  );
});



