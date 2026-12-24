import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { prReportOutboxDb, sessionPrIndexDb, sessionPrLinksDb, sessionsDb } from '@/modules/database/index.js';
import type { SessionPrLinkRow } from '@/modules/database/index.js';
import {
  buildLiveStatusFromDriveSummary,
  describePullRequest,
  getCachedPullRequestStatus,
  inspectPullRequestStatus,
  parsePullRequestTargetUrl,
} from '@/modules/providers/services/pr-inspector.service.js';
import { listReportedDrives } from '@/modules/providers/services/pr-auto-drive.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type {
  NormalizedMessage,
  PrAutoDriveState,
  PullRequestDetail,
  PullRequestLiveStatus,
  PullRequestPlatform,
  SessionPlan,
  SessionPullRequest,
  SessionPullRequestsLookup,
  SubagentActivity,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

const execFileAsync = promisify(execFile);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'exec',
  'exec_command',
  'run_command',
  'terminal',
  'command_execution',
  'local_shell',
  'run_shell_command',
  'powershell',
  'cmd',
]);

const SUBAGENT_TOOL_NAMES = new Set([
  'agent',
  'task',
  'spawn_agent',
  'invoke_subagent',
]);

const NON_CREATION_PR_SEGMENTS = /(?:comment|review|thread|check|status|label|reviewer|work[_-]?item|iteration|property|reaction|issue)/i;
const CREATION_MCP_NAME = /(?:create|open|new)[_-]?(?:pull[_-]?request|pr)\b|\b(?:pull[_-]?request|pr)[_-]?create\b/i;
const ANY_PR_MCP_NAME = /pull[_-]?request|\bpr\b/i;

const READ_ONLY_GH_PR_CMD = /\bgh\s+pr\s+(?:view|list|diff|checks|status|checkout|comment|review|merge|edit|close|reopen|ready)\b/i;
const READ_ONLY_AZ_PR_CMD = /\baz\s+repos\s+pr\s+(?:show|list|checkout|update|reviewer|work-item|policy|set-vote)\b/i;
const GH_PR_CREATE_CMD = /\bgh\s+pr\s+create\b/i;
const AZ_PR_CREATE_CMD = /\baz\s+repos\s+pr\s+create\b/i;
const HTTP_CLIENT_CMD = /\b(?:gh\s+api|az\s+devops\s+invoke|curl|http|fetch|invoke-restmethod|irm|python3?|node|pwsh)\b/i;
// Also as a script's argv list: `subprocess.run(["az", "rest", "--method", "post", ...])`.
const HTTP_POST_FLAG = /(?:-X\s*['"]?POST['"]?|--request(?:=|\s+)['"]?POST['"]?|--method(?:=|\s+)['"]?POST['"]?|--http-method(?:=|\s+)['"]?POST['"]?|(?:-X|--request|--method|--http-method)['"]\s*,\s*['"]POST['"]|-Method\s+Post\b|\s-d\b|--data(?:-[a-z]+)?(?:=|\s+)|\s-[fF]\b|--input\b|--in-file\b|\bmethod\s*[:=]\s*['"]POST['"])/i;
// The collection endpoint only (`gh api -X POST repos/o/r/pulls`); `pulls/123/comments` and `pullrequests/123/threads`
// add to an existing PR.
const GH_API_PULLS_PATH = /(?:^|[\s'"/])repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pulls(?![\w/])|createPullRequest/i;
const ADO_API_PULLS_PATH = /_apis\/git\/repositories\/[^/\s'"]+\/pullrequests(?![\w/])/i;
const CUSTOM_PR_CREATE_CMD = /\b(?:create|open|new|submit)[_-]?pr\b|\bpr[_-]?create\b|createPullRequest|create_pull_request/i;
// A PR helper script (`ado_pr.py`, `create-pr.sh`) run with a source and a target branch creates a PR,
// unless it is told which existing PR to change (`--update-pr 30107`).
const PR_SCRIPT_NAME = /(?:^|[\s/'"=;&|(])(?:[\w.-]*[_-])?(?:pr|pull[_-]?request)(?:[_-][\w.-]*)?\.(?:py|sh|mjs|cjs|js|ts|ps1|rb)\b/i;
const PR_SCRIPT_NAME_GLOBAL = new RegExp(PR_SCRIPT_NAME.source, 'gi');
// A PR script named for creating one (`create_pr_30104.py`, `open_cart_pr.py`), not `reopen_pr.py`.
const CREATION_NAME_WORD = /(?:^|[^a-z])(?:create|open|new|submit)(?:[^a-z]|$)/i;
// `ado_pr.py create <org> ...` or `pr-ado.py <repo> create`, including the closing quote of `bash -lc '...'`.
const PR_SCRIPT_CREATE_SUBCOMMAND = new RegExp(
  `${PR_SCRIPT_NAME.source}["']?[ \\t]+(?:([a-z][\\w.-]*)[ \\t]+)?(?:create|new|open|submit)(?=[\\s"';&|]|$)`,
  'gi',
);
const SHELL_HELPER_DEFINITION = /\bcat[ \t]+>[ \t]*["']?([^\s"';&|<>]+\.sh)["']?[ \t]+<<-?[ \t]*["'\\]*([\w-]+)["'\\]*[ \t]*$/;
const SHELL_HELPER_CALL = /(?:^|[;&|'"(])[ \t]*(?:bash|sh|zsh)[ \t]+["']?([^\s"';&|<>]+\.sh)(?=[\s"';&|]|$)/gm;
const SOURCE_BRANCH_FLAG = /(?:^|\s)--(?:source|source-branch|src|head)(?:=|\s)/;
const TARGET_BRANCH_FLAG = /(?:^|\s)--(?:target|target-branch|dest|base)(?:=|\s)/;
const EXISTING_PR_FLAG = /(?:^|\s)--(?:update|update[_-]?pr|pr[_-]?id|pull[_-]?request[_-]?id|id|number)(?:=|\s)/i;
const ADO_API_PULLS_ENDPOINT_RE = /\bhttps?:\/\/(?:dev\.azure\.com\/[^/\s'"{}$<>?#]+|[A-Za-z0-9-]+\.visualstudio\.com)(?:\/[^/\s'"{}$<>?#]+)?\/_apis\/git\/repositories\/[^/\s'"{}$<>?#]+\/pullrequests(?![\w/])/i;
const GITHUB_API_PULLS_ENDPOINT_RE = /\bhttps?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/api\/v3)?\/repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pulls(?![\w/])/i;
const AZ_TSV_ID_FIRST = /--query(?:=|\s+)["']?\[?\s*pullRequestId\b/i;
const TSV_OUTPUT_FLAG = /(?:^|\s)(?:-o|--output)(?:=|\s+)tsv\b/;
/** An unescaped `$(…)`, `${…}`, `$NAME` or backtick: text the shell replaces before the command runs. */
const SHELL_EXPANSION = /(?<!\\)(?:\$[({A-Za-z_]|`)/;
const CREATED_PR_NUMBER_RE = /\b(?:pull[\s_-]*request(?:[\s_-]*id)?|pr)\b["']?\s*(?:id|number)?\s*[:=]?\s*[#!]?([1-9]\d*)\b/i;
const CREATED_PR_NUMBER_GLOBAL_RE = new RegExp(CREATED_PR_NUMBER_RE.source, 'gi');

const ASSISTANT_CREATION_SIGNAL = new RegExp(
  [
    '\\b(?:creat(?:ed|ing)|open(?:ed|ing)|submitt(?:ed|ing)|rais(?:ed|ing)|filed|published)\\b[\\s\\S]{0,80}\\b(?:pull\\s*request|pr)\\b',
    '\\b(?:pull\\s*request|pr)\\b[\\s\\S]{0,60}\\b(?:created|opened|submitted|is\\s+up|is\\s+live|has\\s+been\\s+created)\\b',
    // A bare 发出 also means "emit" ("测试发出的指标"), so it counts only as 已发出 / 发出了.
    // 还没提交 / 未创建 say the opposite.
    '(?<!没|未|不|没有)(?:(?:已|已经|成功)?(?:创建|提交|新建|发起|开了|开好)|(?:已|已经)发出|发出了)(?:了)?[\\s\\S]{0,40}(?:PR|Pull\\s*Request|合并请求|拉取请求)',
    '(?:PR|Pull\\s*Request|合并请求|拉取请求)[\\s\\S]{0,30}(?:已创建|创建成功|已提交|已新建|已开启|已开好|已经开好|开好了|已开|已经开了|已提|已经提了|已发出|已经发出|发出了|已建好|已经建好|建好了)',
  ].join('|'),
  'i',
);

const GITHUB_PR_URL_RE = /\b(https?):\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks|changes))?(?:[?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;
const GITHUB_API_PR_URL_RE = /\b(https?):\/\/([A-Za-z0-9.-]+(?::\d+)?)(?:\/api\/v3)?\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pulls\/([1-9]\d*)(?:[/?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;

const ADO_DEV_URL_RE = /\b(https?):\/\/(dev\.azure\.com)\/([^/\s?#"'<>\\]+)(?:\/([^/\s?#"'<>\\]+))?\/_git\/([^/\s?#"'<>\\]+)\/pullrequest\/([1-9]\d*)(?:[/?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;
const ADO_VSTS_URL_RE = /\b(https?):\/\/([A-Za-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?(?:\/([^/\s?#"'<>\\]+))?\/_git\/([^/\s?#"'<>\\]+)\/pullrequest\/([1-9]\d*)(?:[/?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;
const ADO_GENERIC_URL_RE = /\b(https?):\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([^/\s?#"'<>\\]+)\/([^/\s?#"'<>\\]+)\/_git\/([^/\s?#"'<>\\]+)\/pullrequest\/([1-9]\d*)(?:[/?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;
const ADO_API_PR_URL_RE = /\b(https?:\/\/(?:dev\.azure\.com\/[^/\s?#"'<>\\]+|[A-Za-z0-9-]+\.visualstudio\.com))(?:\/([^/\s?#"'<>\\]+))?\/_apis\/git\/repositories\/([^/\s?#"'<>\\]+)\/pullrequests\/([1-9]\d*)(?:[/?#][^\s)"'<>\\]*)?(?=$|[\s)"'<>.,;:\]\\])/gi;
const ADO_API_PR_SINGLE_RE = /^(https?:\/\/(?:dev\.azure\.com\/[^/\s]+|[a-z0-9-]+\.visualstudio\.com))(?:\/([^/\s]+))?\/_apis\/git\/repositories\/([^/\s]+)\/pullrequests\/([1-9]\d*)(?:[/?#].*)?$/i;

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
const BATCH_CREATION_REPORT = new RegExp([
  /^[ \t*]*(?:我|本次)?(?:已|已经|成功)(?:创建|发布|提交|新建|发出)了?[ \t*]*(\d{1,3})[ \t*]*个[ \t*]*PRs?\b/.source,
  /^[ \t*]*(?:(?:I|we)[ \t]+)?(?:created|opened|published|submitted)[ \t*]+(\d{1,3})[ \t*]+(?:PRs|pull requests)\b/.source,
].join('|'), 'im');
const STANDALONE_PR_URL = /^[ \t]*(https?:\/\/[^\s?#]+\/(?:pull|pullrequest)\/[1-9]\d*)[ \t]*$/gim;
const URL_ARTIFACT_TOOL_NAMES = new Set(['create_file', 'write_to_file']);
/** codey-ado-plan's `plan.mjs create`, and the line it ends with once every item of the tree exists. */
const PLAN_CREATE_CMD = /\bplan\.mjs\b[\s\S]*\bcreate\b/;
const CREATED_PLAN_LINE = /^\d+ created\. https:\/\/dev\.azure\.com\/([^/\s]+)\/\S+\/_workitems\/edit\/([1-9]\d*)\s*$/gm;
const TOOL_OUTPUT_TEXT_KEYS = ['output', 'stdout', 'stderr', 'text', 'content', 'result', 'message'] as const;

type PrToolKind = PullRequestPlatform | 'generic' | null;

type PrShellHelpers = Map<string, PullRequestPlatform>;

type ParsedPullRequest = SessionPullRequest & {
  dedupeKey: string;
  adoOrg?: string;
  adoProject?: string;
  adoRepo?: string;
};

type ToolHint = {
  title?: string;
  isDraft?: boolean;
  adoOrg?: string;
  adoProject?: string;
  adoRepo?: string;
  commandCwd?: string;
};

type AdoBaseInfo = {
  baseWebUrl: string;
  org: string;
  project: string;
  repo: string;
};

type ToolInvocation = {
  toolName: string;
  toolInput: unknown;
  resultContent: string;
  resultPayload: unknown;
  isError: boolean;
  hasResult: boolean;
  timestamp?: string;
};

type ExtractionOptions = {
  /** Lazily resolves a git `origin` remote URL (defaulting to the session project directory, or an explicit `cd` target). */
  getGitRemoteUrl?: (cwd?: string) => Promise<string | null> | string | null;
};

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isKnownGitHubHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/:\d+$/, '');
  return lower === 'github.com' || lower.endsWith('.ghe.com') || lower.includes('github');
}

function isGuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function normalizeGitHubPr(
  protocol: string,
  host: string,
  owner: string,
  repo: string,
  number: number,
  extra: Partial<Pick<SessionPullRequest, 'title' | 'isDraft' | 'createdAt'>> = {},
): ParsedPullRequest {
  const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
  const cleanHost = host.toLowerCase();
  return {
    dedupeKey: `github:${cleanHost}/${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
    url: `${cleanProtocol}://${cleanHost}/${owner}/${repo}/pull/${number}`,
    platform: 'github',
    number,
    repository: `${owner}/${repo}`,
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.isDraft !== undefined ? { isDraft: extra.isDraft } : {}),
    ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
  };
}

function normalizeAdoPr(
  url: string,
  org: string,
  project: string | undefined,
  repo: string,
  number: number,
  extra: Partial<Pick<SessionPullRequest, 'title' | 'isDraft' | 'createdAt'>> = {},
): ParsedPullRequest {
  const decodedOrg = decodeSegment(org);
  const decodedRepo = decodeSegment(repo);
  const decodedProject = project ? decodeSegment(project) : decodedRepo;
  const repository = project && decodedProject.toLowerCase() !== decodedRepo.toLowerCase()
    ? `${decodedProject}/${decodedRepo}`
    : decodedRepo;
  return {
    dedupeKey: `ado:${decodedOrg.toLowerCase()}/${decodedProject.toLowerCase()}/${decodedRepo.toLowerCase()}#${number}`,
    url,
    platform: 'ado',
    number,
    repository,
    adoOrg: decodedOrg,
    adoProject: decodedProject,
    adoRepo: decodedRepo,
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.isDraft !== undefined ? { isDraft: extra.isDraft } : {}),
    ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
  };
}

function parseAdoBaseUrl(rawUrl: string): AdoBaseInfo | null {
  const trimmed = rawUrl.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }

  // SSH forms: git@ssh.dev.azure.com:v3/org/project/repo or org@vs-ssh.visualstudio.com:v3/org/project/repo
  const sshMatch = trimmed.match(/^(?:[^@\s]+@)?(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):v3\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/i);
  if (sshMatch) {
    const [, org, project, repo] = sshMatch;
    return {
      baseWebUrl: `https://dev.azure.com/${encodeURIComponent(decodeSegment(org))}/${encodeURIComponent(decodeSegment(project))}/_git/${encodeURIComponent(decodeSegment(repo))}`,
      org: decodeSegment(org),
      project: decodeSegment(project),
      repo: decodeSegment(repo),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  const host = parsed.host.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  const gitIndex = segments.findIndex((segment) => segment.toLowerCase() === '_git');
  if (gitIndex < 0 || !segments[gitIndex + 1]) {
    return null;
  }

  const repo = segments[gitIndex + 1];
  const basePath = `/${segments.slice(0, gitIndex + 2).join('/')}`;
  const baseWebUrl = `${parsed.protocol}//${parsed.host}${basePath}`;

  if (host === 'dev.azure.com') {
    const org = segments[0];
    if (!org || gitIndex < 1) {
      return null;
    }
    const project = gitIndex >= 2 ? segments[1] : repo;
    return {
      baseWebUrl,
      org: decodeSegment(org),
      project: decodeSegment(project),
      repo: decodeSegment(repo),
    };
  }

  const vstsMatch = host.match(/^([a-z0-9-]+)\.visualstudio\.com$/i);
  if (vstsMatch) {
    const org = vstsMatch[1];
    const beforeGit = segments.slice(0, gitIndex).filter((segment) => segment.toLowerCase() !== 'defaultcollection');
    const project = beforeGit[0] ?? repo;
    return {
      baseWebUrl,
      org,
      project: decodeSegment(project),
      repo: decodeSegment(repo),
    };
  }

  const org = segments[0] ?? host;
  const project = gitIndex >= 2 ? segments[gitIndex - 1] : repo;
  return {
    baseWebUrl,
    org: `${host}/${decodeSegment(org)}`,
    project: decodeSegment(project),
    repo: decodeSegment(repo),
  };
}

function buildAdoBaseFromFlags(orgInput?: string, projectInput?: string, repoInput?: string): AdoBaseInfo | null {
  if (!orgInput || !repoInput) {
    return null;
  }

  const cleanOrg = orgInput.trim().replace(/\/+$/, '');
  const cleanRepo = repoInput.trim();
  const cleanProject = projectInput?.trim() || cleanRepo;
  if (!cleanOrg || !cleanRepo) {
    return null;
  }

  const devMatch = cleanOrg.match(/^https?:\/\/dev\.azure\.com\/([^/\s]+)$/i);
  if (devMatch) {
    const org = decodeSegment(devMatch[1]);
    return {
      baseWebUrl: `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(cleanProject)}/_git/${encodeURIComponent(cleanRepo)}`,
      org,
      project: cleanProject,
      repo: cleanRepo,
    };
  }

  const vstsMatch = cleanOrg.match(/^https?:\/\/([a-z0-9-]+)\.visualstudio\.com$/i);
  if (vstsMatch) {
    const org = vstsMatch[1];
    return {
      baseWebUrl: `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(cleanProject)}/_git/${encodeURIComponent(cleanRepo)}`,
      org,
      project: cleanProject,
      repo: cleanRepo,
    };
  }

  if (!cleanOrg.includes('://') && /^[A-Za-z0-9._-]+$/.test(cleanOrg)) {
    return {
      baseWebUrl: `https://dev.azure.com/${encodeURIComponent(cleanOrg)}/${encodeURIComponent(cleanProject)}/_git/${encodeURIComponent(cleanRepo)}`,
      org: cleanOrg,
      project: cleanProject,
      repo: cleanRepo,
    };
  }

  return null;
}

function parseAdoApiPrUrl(
  rawUrl: string,
  hint?: ToolHint,
  options: { createdAt?: string; remoteBase?: AdoBaseInfo | null } = {},
): ParsedPullRequest | null {
  const match = rawUrl.trim().match(ADO_API_PR_SINGLE_RE);
  if (!match) {
    return null;
  }
  const [, orgUrl, pathProject, pathRepoId, idStr] = match;
  const prId = Number(idStr);
  if (!Number.isInteger(prId) || prId <= 0) {
    return null;
  }

  const orgCandidate = buildAdoBaseFromFlags(orgUrl, 'p', 'r')?.org;
  const matchedRemote = options.remoteBase
    && orgCandidate
    && options.remoteBase.org.toLowerCase() === orgCandidate.toLowerCase()
    && (!hint?.adoProject || options.remoteBase.project.toLowerCase() === hint.adoProject.toLowerCase())
    ? options.remoteBase
    : null;

  const projectName = hint?.adoProject
    ?? (pathProject && !isGuid(pathProject) ? decodeSegment(pathProject) : undefined)
    ?? matchedRemote?.project;
  const rawRepoName = (hint?.adoRepo && !isGuid(hint.adoRepo) ? hint.adoRepo : undefined)
    ?? (!isGuid(pathRepoId) ? decodeSegment(pathRepoId) : undefined)
    ?? matchedRemote?.repo
    ?? hint?.adoRepo
    ?? decodeSegment(pathRepoId);
  const adoBase = buildAdoBaseFromFlags(orgUrl, projectName, rawRepoName);
  if (!adoBase) {
    return null;
  }

  return normalizeAdoPr(
    `${adoBase.baseWebUrl}/pullrequest/${prId}`,
    adoBase.org,
    adoBase.project,
    adoBase.repo,
    prId,
    {
      title: hint?.title,
      isDraft: hint?.isDraft,
      createdAt: options.createdAt,
    },
  );
}

function parseSinglePrUrl(
  rawUrl: string,
  options: { allowAnyGitHubHost?: boolean; createdAt?: string; hint?: ToolHint; remoteBase?: AdoBaseInfo | null } = {},
): ParsedPullRequest | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  for (const match of trimmed.matchAll(ADO_DEV_URL_RE)) {
    const [, protocol, , org, project, repo, idStr] = match;
    const number = Number(idStr);
    const cleanUrl = project
      ? `${protocol.toLowerCase() === 'http' ? 'http' : 'https'}://dev.azure.com/${org}/${project}/_git/${repo}/pullrequest/${number}`
      : `${protocol.toLowerCase() === 'http' ? 'http' : 'https'}://dev.azure.com/${org}/_git/${repo}/pullrequest/${number}`;
    return normalizeAdoPr(cleanUrl, org, project, repo, number, { createdAt: options.createdAt });
  }

  for (const match of trimmed.matchAll(ADO_VSTS_URL_RE)) {
    const [, protocol, org, project, repo, idStr] = match;
    const number = Number(idStr);
    const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    const cleanUrl = project
      ? `${cleanProtocol}://${org}.visualstudio.com/${project}/_git/${repo}/pullrequest/${number}`
      : `${cleanProtocol}://${org}.visualstudio.com/_git/${repo}/pullrequest/${number}`;
    return normalizeAdoPr(cleanUrl, org, project, repo, number, { createdAt: options.createdAt });
  }

  for (const match of trimmed.matchAll(ADO_GENERIC_URL_RE)) {
    const [, protocol, host, collection, project, repo, idStr] = match;
    if (isKnownGitHubHost(host)) {
      continue;
    }
    const number = Number(idStr);
    const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    const cleanUrl = `${cleanProtocol}://${host}/${collection}/${project}/_git/${repo}/pullrequest/${number}`;
    return normalizeAdoPr(cleanUrl, `${host}/${collection}`, project, repo, number, { createdAt: options.createdAt });
  }

  const adoApiPr = parseAdoApiPrUrl(trimmed, options.hint, {
    createdAt: options.createdAt,
    remoteBase: options.remoteBase,
  });
  if (adoApiPr) {
    return adoApiPr;
  }

  for (const match of trimmed.matchAll(GITHUB_PR_URL_RE)) {
    const [, protocol, host, owner, repo, numStr] = match;
    if (!options.allowAnyGitHubHost && !isKnownGitHubHost(host)) {
      continue;
    }
    return normalizeGitHubPr(protocol, host, owner, repo, Number(numStr), { createdAt: options.createdAt });
  }

  for (const match of trimmed.matchAll(GITHUB_API_PR_URL_RE)) {
    const [, protocol, host, owner, repo, numStr] = match;
    const lowerHost = host.toLowerCase();
    const webHost = lowerHost === 'api.github.com' ? 'github.com' : lowerHost;
    if (!options.allowAnyGitHubHost && !isKnownGitHubHost(webHost)) {
      continue;
    }
    return normalizeGitHubPr(protocol, webHost, owner, repo, Number(numStr), { createdAt: options.createdAt });
  }

  return null;
}

function extractPrUrlsFromText(
  text: string,
  options: { allowAnyGitHubHost?: boolean; createdAt?: string; hint?: ToolHint; remoteBase?: AdoBaseInfo | null } = {},
): ParsedPullRequest[] {
  if (!text) {
    return [];
  }

  const found: ParsedPullRequest[] = [];
  const pushMatch = (pr: ParsedPullRequest | null) => {
    if (pr) {
      found.push(pr);
    }
  };

  for (const match of text.matchAll(ADO_DEV_URL_RE)) {
    pushMatch(parseSinglePrUrl(match[0], options));
  }
  for (const match of text.matchAll(ADO_VSTS_URL_RE)) {
    pushMatch(parseSinglePrUrl(match[0], options));
  }
  for (const match of text.matchAll(ADO_GENERIC_URL_RE)) {
    const host = match[2]?.toLowerCase() ?? '';
    if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
      continue;
    }
    pushMatch(parseSinglePrUrl(match[0], options));
  }
  for (const match of text.matchAll(ADO_API_PR_URL_RE)) {
    pushMatch(parseSinglePrUrl(match[0], options));
  }
  for (const match of text.matchAll(GITHUB_PR_URL_RE)) {
    pushMatch(parseSinglePrUrl(match[0], options));
  }
  for (const match of text.matchAll(GITHUB_API_PR_URL_RE)) {
    pushMatch(parseSinglePrUrl(match[0], options));
  }

  return found;
}

function readCleanTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 240) {
    return undefined;
  }
  return normalized;
}

/** What Azure DevOps calls a PR's state; a build's or a work item's are other words. */
const ADO_PR_STATUSES = new Set(['active', 'abandoned', 'completed', 'notset']);
/** Fields of the other things a command that creates a PR may also print: builds, runs, work items, policies. */
const NOT_A_PR_FIELDS = ['result', 'buildNumber', 'definition', 'workItemType', 'fields', 'state', 'isBlocking'];

/**
 * The PR number a projection renamed (`az repos pr create --query "{id:pullRequestId}"`),
 * or undefined for the `id` of anything else. One command often creates the PR
 * and looks at its build: that `id`, taken for a PR, never merges. Further
 * PRs of the same output come in the first one's shape (`shape`).
 */
function projectedPrId(record: Record<string, unknown>, shape: { keys?: string }): unknown {
  if (record.id === undefined || NOT_A_PR_FIELDS.some((name) => name in record)
    || (typeof record.status === 'string' && !ADO_PR_STATUSES.has(record.status.toLowerCase()))) {
    return undefined;
  }
  const keys = Object.keys(record).sort().join();
  shape.keys ??= keys;
  return shape.keys === keys ? record.id : undefined;
}

function extractPrsFromStructuredObject(
  value: unknown,
  hint: ToolHint,
  options: {
    allowAnyGitHubHost?: boolean; createdAt?: string; remoteBase?: AdoBaseInfo | null; creationKind?: PrToolKind;
    /** Shared by all of one command's output (see projectedPrId). */
    projection: { keys?: string };
  },
  depth = 0,
): ParsedPullRequest[] {
  if (depth > 6 || !value || typeof value !== 'object') {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractPrsFromStructuredObject(entry, hint, options, depth + 1));
  }

  const record = value as Record<string, unknown>;
  const results: ParsedPullRequest[] = [];

  // Azure DevOps PR payload (`az repos pr create`, ADO REST API, ADO MCP), including `--query "{id:pullRequestId,...}"` projections.
  const rawPrId = record.pullRequestId
    ?? record.pull_request_id
    ?? (options.creationKind === 'ado' ? projectedPrId(record, options.projection) : undefined);
  const prId = typeof rawPrId === 'number'
    ? rawPrId
    : typeof rawPrId === 'string' && /^[1-9]\d*$/.test(rawPrId.trim())
      ? Number(rawPrId.trim())
      : null;

  if (prId && Number.isInteger(prId) && prId > 0) {
    const title = readCleanTitle(record.title) ?? hint.title;
    const isDraft = typeof record.isDraft === 'boolean'
      ? record.isDraft
      : typeof record.draft === 'boolean'
        ? record.draft
        : hint.isDraft;

    const repoObj = (record.repository && typeof record.repository === 'object')
      ? record.repository as Record<string, unknown>
      : null;
    const projectObj = (repoObj?.project && typeof repoObj.project === 'object')
      ? repoObj.project as Record<string, unknown>
      : null;

    let adoBase: AdoBaseInfo | null = null;
    const candidateWebUrl = typeof repoObj?.webUrl === 'string'
      ? repoObj.webUrl
      : typeof repoObj?.remoteUrl === 'string'
        ? repoObj.remoteUrl
        : typeof record.webUrl === 'string'
          ? record.webUrl
          : null;
    if (candidateWebUrl) {
      adoBase = parseAdoBaseUrl(candidateWebUrl);
    }

    if (!adoBase && typeof record.url === 'string') {
      const apiMatch = record.url.match(ADO_API_PR_SINGLE_RE);
      if (apiMatch) {
        const [, orgUrl, pathProject, pathRepoId] = apiMatch;
        const orgCandidate = buildAdoBaseFromFlags(orgUrl, 'p', 'r')?.org;
        const matchedRemote = options.remoteBase
          && orgCandidate
          && options.remoteBase.org.toLowerCase() === orgCandidate.toLowerCase()
          && (!hint.adoProject || options.remoteBase.project.toLowerCase() === hint.adoProject.toLowerCase())
          ? options.remoteBase
          : null;
        const repoName = readCleanTitle(repoObj?.name)
          ?? (hint.adoRepo && !isGuid(hint.adoRepo) ? hint.adoRepo : undefined)
          ?? (!isGuid(pathRepoId) ? decodeSegment(pathRepoId) : undefined)
          ?? matchedRemote?.repo
          ?? hint.adoRepo
          ?? decodeSegment(pathRepoId);
        const projectName = readCleanTitle(projectObj?.name)
          ?? hint.adoProject
          ?? (pathProject && !isGuid(pathProject) ? decodeSegment(pathProject) : undefined)
          ?? matchedRemote?.project;
        adoBase = buildAdoBaseFromFlags(orgUrl, projectName, repoName);
      }
    }

    if (!adoBase) {
      const orgCandidate = hint.adoOrg ? buildAdoBaseFromFlags(hint.adoOrg, 'p', 'r')?.org : undefined;
      const matchedRemote = options.remoteBase
        && (!orgCandidate || options.remoteBase.org.toLowerCase() === orgCandidate.toLowerCase())
        && (!hint.adoProject || options.remoteBase.project.toLowerCase() === hint.adoProject.toLowerCase())
        ? options.remoteBase
        : null;
      const repoName = readCleanTitle(repoObj?.name)
        ?? (hint.adoRepo && !isGuid(hint.adoRepo) ? hint.adoRepo : undefined)
        ?? matchedRemote?.repo
        ?? hint.adoRepo;
      adoBase = buildAdoBaseFromFlags(
        hint.adoOrg,
        readCleanTitle(projectObj?.name) ?? hint.adoProject ?? matchedRemote?.project,
        repoName,
      ) ?? matchedRemote ?? null;
    }

    if (adoBase) {
      results.push(
        normalizeAdoPr(
          `${adoBase.baseWebUrl}/pullrequest/${prId}`,
          adoBase.org,
          adoBase.project,
          adoBase.repo,
          prId,
          { title, isDraft, createdAt: options.createdAt },
        ),
      );
    }
  }

  // GitHub or ADO URL payload (`gh api`, GitHub REST API, GitHub MCP, projected `az repos pr create` JSON)
  const htmlUrl = typeof record.html_url === 'string'
    ? record.html_url
    : typeof record.htmlUrl === 'string'
      ? record.htmlUrl
      : typeof record.url === 'string' && /\/(?:pulls?|pullrequests?)\/[1-9]\d*/i.test(record.url)
        ? record.url
        : null;

  if (htmlUrl) {
    const parsed = parseSinglePrUrl(htmlUrl, {
      allowAnyGitHubHost: options.allowAnyGitHubHost,
      createdAt: options.createdAt,
      hint,
      remoteBase: options.remoteBase,
    });
    if (parsed) {
      const title = readCleanTitle(record.title) ?? hint.title;
      const isDraft = typeof record.draft === 'boolean'
        ? record.draft
        : typeof record.isDraft === 'boolean'
          ? record.isDraft
          : hint.isDraft;
      results.push({
        ...parsed,
        ...(title ? { title } : {}),
        ...(isDraft !== undefined ? { isDraft } : {}),
      });
    }
  }

  // Recurse into common wrapper fields (Antigravity `{ output: "..." }`, MCP `{ content: [{ text: "..." }] }`, `{ pull_request: {...} }`, `{ data: {...} }`).
  for (const key of ['pull_request', 'pullRequest', 'data', 'result', 'content', 'stdout', 'output', 'text']) {
    const nested = record[key];
    if (nested && typeof nested === 'object') {
      results.push(...extractPrsFromStructuredObject(nested, hint, options, depth + 1));
    } else if (typeof nested === 'string' && nested.includes('{')) {
      for (const parsedJson of tryParseEmbeddedJson(nested)) {
        results.push(...extractPrsFromStructuredObject(parsedJson, hint, options, depth + 1));
      }
    }
  }

  return results;
}

function tryParseJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function tryParseEmbeddedJson(text: string): unknown[] {
  const direct = tryParseJson(text);
  if (direct !== null) {
    return [direct];
  }

  const parsed: unknown[] = [];
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = tryParseJson(text.slice(firstBrace, lastBrace + 1));
    if (slice !== null) {
      parsed.push(slice);
    }
  }

  // Several values, or prose with braces around one: those that start a line and end one, over one line or many.
  if (parsed.length === 0) {
    const lines = text.split(/\r?\n/);
    for (let start = 0; start < lines.length; start += 1) {
      const opens = lines[start]!.trimEnd();
      if (!opens.trimStart().startsWith('{')) continue;
      // A pretty-printed object closes at the indentation it opened at.
      const indent = opens.slice(0, opens.length - opens.trimStart().length);
      const end = opens.endsWith('}') ? start : lines.findIndex((line, index) => index > start && line.trimEnd() === `${indent}}`);
      const value = end < 0 ? null : tryParseJson(lines.slice(start, end + 1).join('\n'));
      if (value !== null) {
        parsed.push(value);
        start = end;
      }
    }
  }
  return parsed;
}

/** Handles truncated ADO JSON payloads where `JSON.parse` fails after `pullRequestId` and `webUrl` were already emitted. */
function extractTruncatedAdoJsonPr(
  text: string,
  hint: ToolHint,
  options: { createdAt?: string; remoteBase?: AdoBaseInfo | null; /** Values that could be read said already that their `id` is no PR's. */ readable: boolean },
): ParsedPullRequest | null {
  const idMatch = text.match(options.readable ? /"(?:pullRequestId|pull_request_id)"\s*:\s*([1-9]\d*)/ : /"(?:pullRequestId|pull_request_id|id)"\s*:\s*([1-9]\d*)/);
  if (!idMatch) {
    return null;
  }
  const prId = Number(idMatch[1]);
  const titleMatch = text.match(/"title"\s*:\s*"((?:\\.|[^"\\])*)"/);
  let title = hint.title;
  if (titleMatch) {
    try {
      title = readCleanTitle(JSON.parse(`"${titleMatch[1]}"`)) ?? title;
    } catch {
      title = readCleanTitle(titleMatch[1]) ?? title;
    }
  }
  const draftMatch = text.match(/"isDraft"\s*:\s*(true|false)/);
  const isDraft = draftMatch ? draftMatch[1] === 'true' : hint.isDraft;

  const webUrlMatch = text.match(/"(?:webUrl|remoteUrl)"\s*:\s*"(https?:\/\/[^"]+)"/);
  let adoBase = webUrlMatch ? parseAdoBaseUrl(webUrlMatch[1]) : null;
  if (!adoBase) {
    const repoName = hint.adoRepo && !isGuid(hint.adoRepo)
      ? hint.adoRepo
      : options.remoteBase?.repo ?? hint.adoRepo;
    adoBase = buildAdoBaseFromFlags(hint.adoOrg, hint.adoProject ?? options.remoteBase?.project, repoName)
      ?? options.remoteBase
      ?? null;
  }
  if (!adoBase) {
    return null;
  }

  return normalizeAdoPr(
    `${adoBase.baseWebUrl}/pullrequest/${prId}`,
    adoBase.org,
    adoBase.project,
    adoBase.repo,
    prId,
    { title, isDraft, createdAt: options.createdAt },
  );
}

/**
 * Reads the new PR's number from creation output without a URL or PR JSON:
 * a bare ID (`--query pullRequestId -o tsv`), the first value of a tsv projection that starts
 * with the ID (`--query "[pullRequestId,status,isDraft]"` prints `30109`, `active`, `false`),
 * or a line such as `PR 30122 created`.
 */
function readCreatedPrNumber(texts: string[], idFirstTsv: boolean): { prId: number; bare: boolean } | null {
  const bareId = texts.map((text) => text.trim().match(idFirstTsv ? /^([1-9]\d*)(?:\s*\n|\t|$)/ : /^([1-9]\d*)$/)?.[1])
    .find(Boolean);
  if (bareId) {
    return { prId: Number(bareId), bare: true };
  }
  const labelledIds = new Set<number>();
  for (const text of texts) {
    for (const match of text.matchAll(CREATED_PR_NUMBER_GLOBAL_RE)) {
      labelledIds.add(Number(match[1]));
    }
  }
  return labelledIds.size === 1 ? { prId: [...labelledIds][0], bare: false } : null;
}

/** Builds the PR from the REST endpoint the command posted to, e.g. a script POSTing to `.../_apis/git/repositories/<repo>/pullrequests`. */
function parseCreationEndpointPr(
  command: string,
  prId: number,
  options: { allowAnyGitHubHost?: boolean; createdAt?: string; remoteBase?: AdoBaseInfo | null },
): ParsedPullRequest | null {
  const endpoint = command.match(ADO_API_PULLS_ENDPOINT_RE)?.[0] ?? command.match(GITHUB_API_PULLS_ENDPOINT_RE)?.[0];
  return endpoint ? parseSinglePrUrl(`${endpoint}/${prId}`, options) : null;
}

function readShellCommand(toolInput: unknown): string {
  if (typeof toolInput === 'string') {
    const parsed = tryParseJson(toolInput);
    if (parsed && typeof parsed === 'object') {
      return readShellCommand(parsed);
    }
    return toolInput;
  }
  if (!toolInput || typeof toolInput !== 'object') {
    return '';
  }
  const record = toolInput as Record<string, unknown>;
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'input']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return value.join(' ');
    }
  }
  return '';
}

function readCliFlagValue(command: string, flagNames: string[]): string | undefined {
  const escaped = flagNames.map((flag) => flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(
    `(?:^|\\s)(?:${escaped})(?:=|\\s+)(?:"((?:\\\\.|[^"\\\\])*)"|'([^']*)'|([^\\s;|&]+))`,
  );
  const match = command.match(pattern);
  if (!match) {
    return undefined;
  }
  // Single quotes are literal; elsewhere `--title "$(head -1 PR.md)"` or `--repository $REPO`
  // is what the shell expanded, not what the PR got, so it says nothing.
  if (match[2] === undefined && SHELL_EXPANSION.test(match[1] ?? match[3] ?? '')) {
    return undefined;
  }
  const raw = match[1] !== undefined
    ? match[1].replace(/\\(["\\$`])/g, '$1')
    : match[2] !== undefined
      ? match[2]
      : match[3];
  return readCleanTitle(raw);
}

function readCliDraftFlag(command: string, shortFlag = true): boolean | undefined {
  const explicitBool = command.match(/(?:^|\s)--draft(?:=|\s+)(true|false)\b/i);
  if (explicitBool) {
    return explicitBool[1].toLowerCase() === 'true';
  }
  if ((shortFlag ? /(?:^|\s)(?:--draft|-d)(?=\s|$|[;|&])/ : /(?:^|\s)--draft(?=\s|$|[;|&])/).test(command)) {
    return true;
  }
  return undefined;
}

const HEREDOC_OPERATOR = /^<<-?[ \t]*\\?(["']?)([\w.-]+)\1/;

// Where the simple command at `start` ends: the first `;`, `&`, `|` or newline outside quotes,
// `$(…)` and heredoc bodies, so `--body "$(cat <<'EOF' … EOF)"` stays part of `gh pr create`.
function simpleCommandEnd(command: string, start: number): number {
  const closers: string[] = [];
  const heredocs: string[] = [];
  for (let i = start; i < command.length; i++) {
    const ch = command[i];
    const open = closers[closers.length - 1];
    if (open === "'" || open === '`') {
      if (ch === open) closers.pop();
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (open === '"') {
      if (ch === '"') closers.pop();
      else if (ch === '$' && command[i + 1] === '(') {
        closers.push(')');
        i++;
      }
      continue;
    }
    if (ch === '\n' && heredocs.length && closers.length) {
      let pos = i + 1;
      while (heredocs.length && pos < command.length) {
        const next = command.indexOf('\n', pos);
        const line = command.slice(pos, next < 0 ? command.length : next);
        const delimiter = line.match(/^[ \t]*([\w.-]+)[ \t]*(?=\)|$)/)?.[1];
        if (delimiter === heredocs[0]) {
          heredocs.shift();
          if (!heredocs.length) {
            pos += line.indexOf(delimiter) + delimiter.length;
            break;
          }
        }
        pos = next < 0 ? command.length : next + 1;
      }
      i = pos - 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      closers.push(ch);
    } else if (ch === '(') {
      closers.push(')');
    } else if (ch === ')') {
      if (open === ')') closers.pop();
      else if (!closers.length) return i;
    } else if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const operator = command.slice(i).match(HEREDOC_OPERATOR);
      if (operator) {
        heredocs.push(operator[2]);
        i += operator[0].length - 1;
      }
    } else if (ch === '#' && (i === start || /\s/.test(command[i - 1]))) {
      const next = command.indexOf('\n', i);
      i = (next < 0 ? command.length : next) - 1;
    } else if (!closers.length && (ch === ';' || ch === '|' || ch === '\n'
      || (ch === '&' && command[i - 1] !== '>' && command[i + 1] !== '>'))) {
      return i;
    }
  }
  return command.length;
}

type PrCreateInvocation = { cli?: 'az' | 'gh'; text: string; start?: number; end?: number };

// The `az repos pr create` / `gh pr create` call itself, without the commands around it:
// `mkdir -p /tmp/pr && az repos pr create --project Harbor` has project Harbor, not /tmp/pr.
function readPrCreateInvocation(command: string): PrCreateInvocation {
  for (const [cli, pattern] of [['gh', GH_PR_CREATE_CMD], ['az', AZ_PR_CREATE_CMD]] as const) {
    const match = pattern.exec(command);
    if (match) {
      const start = match.index;
      const end = simpleCommandEnd(command, start);
      return { cli, text: command.slice(start, end), start, end };
    }
  }
  return { text: command };
}

const SILENT_PREFIX_COMMANDS = new Set([
  'cd',
  'unset',
  'umask',
  'shopt',
  'mkdir',
  'touch',
  'rm',
  'rmdir',
  'cp',
  'mv',
  'ln',
  'chmod',
  'chown',
  'sleep',
  'true',
  'false',
  ':',
  'test',
  '[',
  '[[',
  'trap',
]);
const SILENT_DECL_COMMANDS = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);
const VERBOSE_FS_COMMANDS = new Set(['mkdir', 'rm', 'rmdir', 'cp', 'mv', 'ln', 'chmod', 'chown']);

function isShellAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function splitSimpleCommandTokens(segment: string): string[] {
  const tokens: string[] = [];
  const closers: string[] = [];
  let start = -1;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const open = closers[closers.length - 1];
    if (open === "'" || open === '`') {
      if (ch === open) closers.pop();
      continue;
    }
    if (ch === '\\') {
      if (start < 0) start = i;
      i++;
      continue;
    }
    if (open === '"') {
      if (ch === '"') closers.pop();
      else if (ch === '$' && segment[i + 1] === '(') {
        closers.push(')');
        i++;
      } else if (ch === '`') {
        closers.push('`');
      }
      continue;
    }
    if (!closers.length && /\s/.test(ch)) {
      if (start >= 0) {
        tokens.push(segment.slice(start, i));
        start = -1;
      }
      continue;
    }
    if (!closers.length && ch === '#' && start < 0) {
      break;
    }
    if (start < 0) start = i;
    if (ch === "'" || ch === '"' || ch === '`') {
      closers.push(ch);
    } else if (ch === '(') {
      closers.push(')');
    } else if (ch === ')' && open === ')') {
      closers.pop();
    }
  }
  if (start >= 0) {
    tokens.push(segment.slice(start));
  }
  return tokens;
}

function inspectUnquotedStdoutRedirects(segment: string): { hasStdout: boolean; dupToStdoutBeforeRedirect: boolean } {
  const closers: string[] = [];
  let hasStdout = false;
  let dupToStdoutBeforeRedirect = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const open = closers[closers.length - 1];
    if (open === "'" || open === '`') {
      if (ch === open) closers.pop();
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (open === '"') {
      if (ch === '"') closers.pop();
      else if (ch === '$' && segment[i + 1] === '(') {
        closers.push(')');
        i++;
      } else if (ch === '`') {
        closers.push('`');
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      closers.push(ch);
      continue;
    }
    if (ch === '(') {
      closers.push(')');
      continue;
    }
    if (ch === ')' && open === ')') {
      closers.pop();
      continue;
    }
    if (!closers.length && ch === '#' && (i === 0 || /\s/.test(segment[i - 1]))) {
      break;
    }
    if (!closers.length && ch === '>') {
      const prev = segment[i - 1];
      const beforePrev = segment[i - 2];
      const standaloneDigit = prev !== undefined && /[0-9]/.test(prev)
        && (i - 1 === 0 || /[\s;|&()]/.test(beforePrev));
      const isDupToStdout = segment[i + 1] === '&' && segment[i + 2] === '1' && !/[0-9]/.test(segment[i + 3] ?? '');
      if (isDupToStdout && standaloneDigit && prev !== '1') {
        if (!hasStdout) dupToStdoutBeforeRedirect = true;
      } else if (standaloneDigit) {
        if (prev === '1' && !isDupToStdout) hasStdout = true;
      } else if (prev === '&') {
        hasStdout = true;
      } else if (prev !== '<') {
        hasStdout = true;
      }
      while (segment[i + 1] === '>') i++;
    }
  }
  return { hasStdout, dupToStdoutBeforeRedirect };
}

function isAllowedSameCommandPrefix(prefix: string): boolean {
  const tokens = splitSimpleCommandTokens(prefix);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (isShellAssignmentToken(token)) {
      i++;
      continue;
    }
    if (token === 'env') {
      i++;
      while (i < tokens.length) {
        const next = tokens[i];
        if (isShellAssignmentToken(next) || next === '-i' || next === '-0' || next === '--ignore-environment'
          || next.startsWith('--unset=') || next.startsWith('--chdir=')) {
          i++;
        } else if (next === '-u' || next === '-C' || next === '--unset' || next === '--chdir') {
          i += 2;
        } else {
          break;
        }
      }
      continue;
    }
    if (token === 'timeout') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        if (flag === '--preserve-status' || flag === '--foreground'
          || flag.startsWith('--signal=') || flag.startsWith('--kill-after=')) {
          i++;
        } else if (flag === '-s' || flag === '--signal' || flag === '-k' || flag === '--kill-after') {
          i += 2;
        } else {
          return false;
        }
      }
      if (i >= tokens.length || !/^\d+(?:\.\d+)?[smhd]?$/.test(tokens[i])) {
        return false;
      }
      i++;
      continue;
    }
    if (token === 'nohup' || token === 'exec') {
      i++;
      continue;
    }
    if (token === 'command') {
      i++;
      if (tokens[i] === '-p') i++;
      continue;
    }
    return false;
  }
  return true;
}

function isSilentPrecedingStatement(statement: string): boolean {
  if (!statement.trim()) return true;
  const { hasStdout, dupToStdoutBeforeRedirect } = inspectUnquotedStdoutRedirects(statement);
  if (hasStdout && !dupToStdoutBeforeRedirect) return true;
  const tokens = splitSimpleCommandTokens(statement);
  if (tokens.length === 0) return true;
  let idx = 0;
  while (idx < tokens.length && isShellAssignmentToken(tokens[idx])) idx++;
  if (idx === tokens.length) return true;
  const cmd = tokens[idx];
  const args = tokens.slice(idx + 1);
  if (cmd === 'set') {
    return args.length > 0
      && /^[-+]/.test(args[0])
      && args.every((arg) => !/^-[a-zA-Z]*[xv]/.test(arg))
      && !args.some((arg, pos) => arg === '-o' && /^(?:xtrace|verbose)$/.test(args[pos + 1] ?? ''));
  }
  if (SILENT_DECL_COMMANDS.has(cmd)) {
    return args.length > 0 && !args.some((arg) => /^-[a-zA-Z]*p/.test(arg));
  }
  if (SILENT_PREFIX_COMMANDS.has(cmd)) {
    if (VERBOSE_FS_COMMANDS.has(cmd) && args.some((arg) => arg === '--verbose' || /^-[a-zA-Z]*v/.test(arg))) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * True only when an `az repos pr create ... -o tsv` projection starting with `pullRequestId` writes
 * directly as the first stdout of the shell command (not captured in `$(...)`, piped, redirected, or
 * preceded by commands that print to stdout such as a description length check).
 */
function isDirectFirstStdoutTsv(command: string, createCall: PrCreateInvocation): boolean {
  if (createCall.cli !== 'az' || createCall.start === undefined || createCall.end === undefined) {
    return false;
  }
  if (!AZ_TSV_ID_FIRST.test(createCall.text) || !TSV_OUTPUT_FLAG.test(createCall.text)) {
    return false;
  }
  if (command[createCall.end] === '|' && command[createCall.end + 1] !== '|') {
    return false;
  }
  if (inspectUnquotedStdoutRedirects(createCall.text).hasStdout) {
    return false;
  }

  const closers: string[] = [];
  const heredocs: string[] = [];
  const earlierStatements: string[] = [];
  const earlierHavePipe: boolean[] = [];
  let segStart = 0;
  let segmentHasPipe = false;

  for (let i = 0; i < createCall.start; i++) {
    const ch = command[i];
    const open = closers[closers.length - 1];
    if (open === "'" || open === '`') {
      if (ch === open) closers.pop();
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (open === '"') {
      if (ch === '"') closers.pop();
      else if (ch === '$' && command[i + 1] === '(') {
        closers.push(')');
        i++;
      } else if (ch === '`') {
        closers.push('`');
      }
      continue;
    }
    if (ch === '\n' && heredocs.length) {
      if (!closers.length) {
        earlierStatements.push(command.slice(segStart, i));
        earlierHavePipe.push(segmentHasPipe);
        segmentHasPipe = false;
      }
      let pos = i + 1;
      while (heredocs.length && pos < createCall.start) {
        const next = command.indexOf('\n', pos);
        const lineEnd = next < 0 || next > createCall.start ? createCall.start : next;
        const line = command.slice(pos, lineEnd);
        const delimiter = line.match(/^[ \t]*([\w.-]+)[ \t]*(?=\)|$)/)?.[1];
        if (delimiter === heredocs[0]) {
          heredocs.shift();
          if (!heredocs.length) {
            pos = closers.length
              ? pos + line.indexOf(delimiter) + delimiter.length
              : (next < 0 || next >= createCall.start ? createCall.start : next + 1);
            break;
          }
        }
        pos = next < 0 || next >= createCall.start ? createCall.start : next + 1;
      }
      if (!closers.length) {
        segStart = pos;
      }
      i = pos - 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      closers.push(ch);
    } else if (ch === '(') {
      closers.push(')');
    } else if (ch === ')') {
      if (open === ')') closers.pop();
    } else if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const operator = command.slice(i).match(HEREDOC_OPERATOR);
      if (operator) {
        heredocs.push(operator[2]);
        i += operator[0].length - 1;
      }
    } else if (!closers.length && ch === '#' && (i === segStart || /\s/.test(command[i - 1]))) {
      const next = command.indexOf('\n', i);
      i = (next < 0 || next > createCall.start ? createCall.start : next) - 1;
    } else if (!closers.length && (ch === ';' || ch === '\n')) {
      earlierStatements.push(command.slice(segStart, i));
      earlierHavePipe.push(segmentHasPipe);
      segmentHasPipe = false;
      segStart = i + 1;
    } else if (!closers.length && ch === '&') {
      if (command[i + 1] === '&') {
        earlierStatements.push(command.slice(segStart, i));
        earlierHavePipe.push(segmentHasPipe);
        segmentHasPipe = false;
        i++;
        segStart = i + 1;
      } else if (command[i - 1] !== '>' && command[i + 1] !== '>') {
        return false;
      }
    } else if (!closers.length && ch === '|') {
      if (command[i + 1] === '|') {
        earlierStatements.push(command.slice(segStart, i));
        earlierHavePipe.push(segmentHasPipe);
        segmentHasPipe = false;
        i++;
        segStart = i + 1;
      } else if (command[i - 1] !== '>') {
        segmentHasPipe = true;
      }
    }
  }

  if (closers.length > 0 || heredocs.length > 0 || segmentHasPipe) {
    return false;
  }
  for (let i = 0; i < earlierStatements.length; i++) {
    if (earlierHavePipe[i] || !isSilentPrecedingStatement(earlierStatements[i])) {
      return false;
    }
  }
  return isAllowedSameCommandPrefix(command.slice(segStart, createCall.start));
}

function readShellCdDirectory(command: string): string | undefined {
  const match = command.match(/(?:^|[;&|]\s*)cd\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|]+))/);
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  if (!raw || raw === '-' || raw.includes('$')) {
    return undefined;
  }
  return raw;
}

function readShellToolCwd(toolInput: unknown): string | undefined {
  const record = typeof toolInput === 'string' ? tryParseJson(toolInput) : toolInput;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return undefined;
  }
  const obj = record as Record<string, unknown>;
  for (const key of ['Cwd', 'cwd', 'workdir', 'workingDirectory', 'working_directory']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function extractToolHint(toolName: string, toolInput: unknown): ToolHint {
  if (SHELL_TOOL_NAMES.has(toolName.toLowerCase())) {
    const command = readShellCommand(toolInput);
    const cdDir = readShellCdDirectory(command);
    const toolCwd = readShellToolCwd(toolInput);
    const commandCwd = cdDir
      ? (toolCwd ? resolveShellDirectory(toolCwd, cdDir) : cdDir)
      : toolCwd;
    // In `az repos pr create`, -t is --target-branch and -d is --description.
    const { cli, text } = readPrCreateInvocation(command);
    return {
      title: readCliFlagValue(text, cli === 'az' ? ['--title'] : ['--title', '-t']),
      isDraft: readCliDraftFlag(text, cli !== 'az'),
      adoOrg: readCliFlagValue(text, ['--organization', '--org']),
      adoProject: readCliFlagValue(text, ['--project', '-p']),
      adoRepo: readCliFlagValue(text, ['--repository', '-r']),
      commandCwd,
    };
  }

  const record = typeof toolInput === 'string' ? tryParseJson(toolInput) : toolInput;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return {};
  }
  const obj = record as Record<string, unknown>;
  const isDraft = typeof obj.draft === 'boolean'
    ? obj.draft
    : typeof obj.isDraft === 'boolean'
      ? obj.isDraft
      : undefined;
  return {
    title: readCleanTitle(obj.title),
    isDraft,
    adoOrg: readCleanTitle(obj.organization ?? obj.org),
    adoProject: readCleanTitle(obj.project),
    adoRepo: readCleanTitle(obj.repository ?? obj.repositoryId ?? obj.repo),
  };
}

function hasPrCreateSubcommand(command: string): boolean {
  for (const [, selector] of command.matchAll(PR_SCRIPT_CREATE_SUBCOMMAND)) {
    // `pr.py comment create`, `pr.py review submit` and `pr.py list open` act on existing PRs.
    if (selector && (NON_CREATION_PR_SEGMENTS.test(selector) || /^(?:list|get|show|view|update|edit|search)$/i.test(selector))) {
      continue;
    }
    return true;
  }
  return false;
}

// `python3 scratch/create_pr_30104.py` creates a PR; `create_pr_comment.py` adds to an existing one.
function hasPrCreationScriptName(command: string): boolean {
  for (const [name] of command.matchAll(PR_SCRIPT_NAME_GLOBAL)) {
    if (CREATION_NAME_WORD.test(name) && !NON_CREATION_PR_SEGMENTS.test(name)) {
      return true;
    }
  }
  return false;
}

// A session may write a helper once, then run it separately for each repo. Only remember
// creation-named shell scripts whose own heredoc contains a create command, never just a filename.
function trackPrShellHelpers(command: string, helpers: PrShellHelpers): void {
  if (!command.includes('<<') || !command.includes('.sh')) return;
  const lines = command.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const definition = lines[i].match(SHELL_HELPER_DEFINITION);
    if (!definition) continue;
    const [, script, delimiter] = definition;
    helpers.delete(script);
    i++;
    const start = i;
    // A native `bash -lc` command may end with the closing shell quote on the delimiter line.
    while (i < lines.length && lines[i].trim().replace(/["']$/, '') !== delimiter) i++;
    if (i === lines.length || !/(?:^|[-_.])(?:create|open|new|submit)[-_.]/i.test(path.basename(script))) continue;
    const body = lines.slice(start, i).join('\n');
    if (GH_PR_CREATE_CMD.test(body)) helpers.set(script, 'github');
    else if (AZ_PR_CREATE_CMD.test(body)) helpers.set(script, 'ado');
  }
}

function readOnlyShellPrKind(command: string): PrToolKind {
  const gh = READ_ONLY_GH_PR_CMD.test(command);
  const az = READ_ONLY_AZ_PR_CMD.test(command);
  if (gh && az) return 'generic';
  if (gh) return 'github';
  return az ? 'ado' : null;
}

function classifyToolCreation(toolName: string, toolInput: unknown, helpers: PrShellHelpers): PrToolKind {
  const lower = toolName.toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower)) {
    const command = readShellCommand(toolInput);
    if (!command) {
      return null;
    }
    trackPrShellHelpers(command, helpers);
    if (GH_PR_CREATE_CMD.test(command)) {
      return 'github';
    }
    if (AZ_PR_CREATE_CMD.test(command)) {
      return 'ado';
    }
    if (HTTP_CLIENT_CMD.test(command) && HTTP_POST_FLAG.test(command)) {
      if (GH_API_PULLS_PATH.test(command)) {
        return 'github';
      }
      if (ADO_API_PULLS_PATH.test(command)) {
        return 'ado';
      }
    }
    if (!readOnlyShellPrKind(command)) {
      if (CUSTOM_PR_CREATE_CMD.test(command)) return 'generic';
      if (helpers.size && !EXISTING_PR_FLAG.test(command)) {
        for (const [, script] of command.matchAll(SHELL_HELPER_CALL)) {
          const kind = helpers.get(script);
          if (kind) return kind;
        }
      }
    }
    if (
      (
        hasPrCreateSubcommand(command)
        || hasPrCreationScriptName(command)
        || (PR_SCRIPT_NAME.test(command) && SOURCE_BRANCH_FLAG.test(command) && TARGET_BRANCH_FLAG.test(command))
      )
      && !EXISTING_PR_FLAG.test(command)
    ) {
      return 'generic';
    }
    return null;
  }

  if (CREATION_MCP_NAME.test(toolName) && !NON_CREATION_PR_SEGMENTS.test(toolName)) {
    if (/github/i.test(toolName)) {
      return 'github';
    }
    if (/ado|azure[_-]?devops/i.test(toolName)) {
      return 'ado';
    }
    return 'generic';
  }

  return null;
}

function stringifyPayloadText(payload: unknown): string {
  if (payload === null || payload === undefined) {
    return '';
  }
  if (typeof payload === 'string') {
    return payload;
  }
  try {
    return JSON.stringify(payload);
  } catch {
    return '';
  }
}

// A long, multi-repo report can put most links far from "已发布 **7 个 PR**".
// Only take the first contiguous list/table of PRs, not references in following sections.
function readBatchReport(text: string): { heading: string; keys: string[] } | null {
  const claim = BATCH_CREATION_REPORT.exec(text);
  if (!claim) return null;
  const count = Number(claim[1] ?? claim[2]);
  if (count < 2) return null;
  const keys = new Set<string>();
  for (const line of text.slice(claim.index + claim[0].length).split(/\r?\n/)) {
    if (!/^\s*(?:\||(?:[-*+]|\d+[.)、])\s)/.test(line)) {
      if (keys.size) break;
      continue;
    }
    for (const pr of extractPrUrlsFromText(line)) keys.add(pr.dedupeKey);
  }
  if (!keys.size) return null;
  return { heading: claim[0], keys: keys.size === count ? [...keys] : [] };
}

function collectToolInvocations(messages: NormalizedMessage[]): {
  invocations: ToolInvocation[];
  batchClaims: Map<string, number>;
  userTexts: Array<{ text: string; timestamp?: string }>;
  assistantTexts: Array<{ text: string; timestamp?: string }>;
} {
  const toolResultsById = new Map<string, { content: string; payload: unknown; isError: boolean }>();
  for (const message of messages) {
    if (message.kind !== 'tool_result' || !message.toolId) {
      continue;
    }
    const content = typeof message.content === 'string'
      ? message.content
      : typeof message.toolResult?.content === 'string'
        ? message.toolResult.content
        : '';
    const payload = message.toolUseResult ?? message.toolResult?.toolUseResult;
    const isError = Boolean(message.isError || message.toolResult?.isError);
    toolResultsById.set(message.toolId, { content, payload, isError });
  }

  const invocations: ToolInvocation[] = [];
  // Native history can give an entire turn one timestamp. A report corroborates
  // only earlier commands, so keep the exclusive tool index at each claim.
  const batchClaims = new Map<string, number>();
  const userTexts: Array<{ text: string; timestamp?: string }> = [];
  const assistantTexts: Array<{ text: string; timestamp?: string }> = [];

  for (const message of messages) {
    if (message.kind === 'text' && typeof message.content === 'string' && message.content.trim()) {
      if (message.role === 'user') {
        userTexts.push({ text: message.content, timestamp: message.timestamp });
      } else if (message.role === 'assistant') {
        const batch = readBatchReport(message.content);
        if (batch) {
          for (const key of batch.keys) batchClaims.set(key, invocations.length);
        }
        // Keep the links for enrichment, but don't let the single-PR proximity
        // heuristic use a batch heading to claim unrelated links nearby.
        const text = batch ? message.content.replace(batch.heading, '') : message.content;
        assistantTexts.push({ text, timestamp: message.timestamp });
      }
    }

    if (message.kind === 'tool_use' && message.toolName) {
      const linkedResult = message.toolId ? toolResultsById.get(message.toolId) : undefined;
      const inlineResult = message.toolResult;
      const hasResult = Boolean(inlineResult || linkedResult);
      const resultContent = typeof inlineResult?.content === 'string'
        ? inlineResult.content
        : linkedResult?.content ?? '';
      const resultPayload = inlineResult?.toolUseResult ?? linkedResult?.payload;
      const isError = Boolean(inlineResult?.isError || linkedResult?.isError);

      invocations.push({
        toolName: message.toolName,
        toolInput: message.toolInput,
        resultContent,
        resultPayload,
        isError,
        hasResult,
        timestamp: message.timestamp,
      });

      if (Array.isArray(message.subagentTools)) {
        for (const activity of message.subagentTools as SubagentActivity[]) {
          if (activity.kind === 'tool' && activity.toolName) {
            invocations.push({
              toolName: activity.toolName,
              toolInput: activity.toolInput,
              resultContent: typeof activity.toolResult?.content === 'string' ? activity.toolResult.content : '',
              resultPayload: undefined,
              isError: Boolean(activity.toolResult?.isError),
              hasResult: Boolean(activity.toolResult),
              timestamp: activity.timestamp ?? message.timestamp,
            });
          } else if (activity.kind === 'text' && typeof activity.content === 'string' && activity.content.trim()) {
            assistantTexts.push({ text: activity.content, timestamp: activity.timestamp ?? message.timestamp });
          }
        }
      }
    }
  }

  return { invocations, batchClaims, userTexts, assistantTexts };
}

function isSameAdoPrWithGuidRepo(a: ParsedPullRequest, b: ParsedPullRequest): boolean {
  if (a.platform !== 'ado' || b.platform !== 'ado' || a.number !== b.number) {
    return false;
  }
  if (!a.adoOrg || !b.adoOrg || a.adoOrg.toLowerCase() !== b.adoOrg.toLowerCase()) {
    return false;
  }
  if (
    a.adoProject
    && b.adoProject
    && !isGuid(a.adoProject)
    && !isGuid(b.adoProject)
    && a.adoProject.toLowerCase() !== b.adoProject.toLowerCase()
  ) {
    return false;
  }
  return Boolean((a.adoRepo && isGuid(a.adoRepo)) || (b.adoRepo && isGuid(b.adoRepo)));
}

function findMatchingAdoKey(
  byKey: Map<string, ParsedPullRequest>,
  pr: ParsedPullRequest,
): string | undefined {
  if (byKey.has(pr.dedupeKey)) {
    return pr.dedupeKey;
  }
  if (pr.platform !== 'ado') {
    return undefined;
  }
  for (const [existingKey, existingPr] of byKey.entries()) {
    if (isSameAdoPrWithGuidRepo(existingPr, pr)) {
      return existingKey;
    }
  }
  return undefined;
}

function mergePullRequest(existing: ParsedPullRequest | undefined, incoming: ParsedPullRequest): ParsedPullRequest {
  if (!existing) {
    return incoming;
  }

  // Prefer human-readable repo names over repo GUIDs, and canonical dev.azure.com URLs over legacy *.visualstudio.com.
  const existingHasGuidRepo = Boolean(existing.adoRepo && isGuid(existing.adoRepo));
  const incomingHasNamedRepo = Boolean(incoming.adoRepo && !isGuid(incoming.adoRepo));
  const preferIncomingBase = existing.platform === 'ado'
    && (
      (existingHasGuidRepo && incomingHasNamedRepo)
      || (existing.url.includes('.visualstudio.com') && incoming.url.includes('dev.azure.com'))
    );

  const title = existing.title ?? incoming.title;
  const repository = preferIncomingBase
    ? (incoming.repository ?? existing.repository)
    : (existing.repository ?? incoming.repository);
  const adoOrg = preferIncomingBase ? (incoming.adoOrg ?? existing.adoOrg) : (existing.adoOrg ?? incoming.adoOrg);
  const adoProject = preferIncomingBase
    ? (incoming.adoProject ?? existing.adoProject)
    : (existing.adoProject ?? incoming.adoProject);
  const adoRepo = preferIncomingBase ? (incoming.adoRepo ?? existing.adoRepo) : (existing.adoRepo ?? incoming.adoRepo);
  const isDraft = existing.isDraft ?? incoming.isDraft;
  const createdAt = existing.createdAt ?? incoming.createdAt;

  return {
    dedupeKey: preferIncomingBase ? incoming.dedupeKey : existing.dedupeKey,
    url: preferIncomingBase ? incoming.url : existing.url,
    platform: existing.platform,
    number: existing.number,
    ...(title ? { title } : {}),
    ...(repository ? { repository } : {}),
    ...(adoOrg ? { adoOrg } : {}),
    ...(adoProject ? { adoProject } : {}),
    ...(adoRepo ? { adoRepo } : {}),
    ...(isDraft !== undefined ? { isDraft } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

function extractMarkdownTitles(text: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const label = readCleanTitle(match[1]);
    const url = match[2];
    if (!label || !url) {
      continue;
    }
    // Skip labels that are just the URL itself or a bare PR number (`#123`, `!123`, `PR #123`).
    if (/^https?:\/\//i.test(label) || /^(?:pr\s*)?[#!]?\d+$/i.test(label)) {
      continue;
    }
    const parsed = parseSinglePrUrl(url);
    if (parsed && !titles.has(parsed.dedupeKey)) {
      titles.set(parsed.dedupeKey, label);
    }
  }
  return titles;
}

/** PR URLs the user pasted or a read-only PR command printed, with the earliest time each was seen. */
type ExcludedPrKeys = Map<string, string | undefined>;

function excludePrKey(excluded: ExcludedPrKeys, key: string, timestamp?: string): void {
  if (!excluded.has(key)) {
    excluded.set(key, timestamp);
    return;
  }
  const current = excluded.get(key);
  // An exclusion without a time counts as the earliest.
  if (current !== undefined && (!timestamp || Date.parse(timestamp) < Date.parse(current))) {
    excluded.set(key, timestamp);
  }
}

/**
 * A PR the user pasted or a read-only command printed before the assistant announced it already existed.
 * One pasted or printed only afterwards (a link to a review comment, another PR's description that links it)
 * does not undo the announcement.
 */
function isExcludedAt(excluded: ExcludedPrKeys, key: string, timestamp?: string): boolean {
  if (!excluded.has(key)) {
    return false;
  }
  const excludedMs = Date.parse(excluded.get(key) ?? '');
  const claimMs = Date.parse(timestamp ?? '');
  return Number.isNaN(excludedMs) || Number.isNaN(claimMs) || excludedMs <= claimMs;
}

function extractAssistantCreatedPrs(
  text: string,
  excludedKeys: ExcludedPrKeys,
  timestamp?: string,
): ParsedPullRequest[] {
  const results: ParsedPullRequest[] = [];
  const markdownTitles = extractMarkdownTitles(text);
  const urlPatterns = [ADO_DEV_URL_RE, ADO_VSTS_URL_RE, ADO_GENERIC_URL_RE, GITHUB_PR_URL_RE];

  for (const pattern of urlPatterns) {
    for (const match of text.matchAll(pattern)) {
      if (pattern === ADO_GENERIC_URL_RE) {
        const host = match[2]?.toLowerCase() ?? '';
        if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
          continue;
        }
      }
      const rawUrl = match[0];
      const index = match.index ?? 0;
      const parsed = parseSinglePrUrl(rawUrl, { createdAt: timestamp });
      if (!parsed || isExcludedAt(excludedKeys, parsed.dedupeKey, timestamp)) {
        continue;
      }

      const windowStart = Math.max(0, index - 320);
      const windowEnd = Math.min(text.length, index + rawUrl.length + 80);
      const surrounding = text.slice(windowStart, windowEnd);
      if (!ASSISTANT_CREATION_SIGNAL.test(surrounding)) {
        continue;
      }
      // Pasted or printed only later: the claim must sit right next to the link (`PR 已发出：[PR 30120](…)`),
      // not elsewhere in a long reply that also mentions another PR.
      if (excludedKeys.has(parsed.dedupeKey)) {
        const labelStart = text.lastIndexOf('[', index);
        const linkStart = text.slice(index - 2, index) === '](' && labelStart >= 0 && index - labelStart <= 200
          ? labelStart
          : index;
        if (!ASSISTANT_CREATION_SIGNAL.test(text.slice(Math.max(0, linkStart - 40), index + rawUrl.length + 40))) {
          continue;
        }
      }

      const title = markdownTitles.get(parsed.dedupeKey);
      results.push({
        ...parsed,
        ...(title ? { title } : {}),
      });
    }
  }

  return results;
}

type UrlArtifactPrCandidate = {
  pr: ParsedPullRequest;
  hasCreationSignal: boolean;
};

function collectStringsFromPayload(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || !value || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim()) {
        out.push(entry);
      } else {
        collectStringsFromPayload(entry, out, depth + 1);
      }
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of TOOL_OUTPUT_TEXT_KEYS) {
    const nested = record[key];
    if (typeof nested === 'string' && nested.trim()) {
      out.push(nested);
    } else if (nested && typeof nested === 'object') {
      collectStringsFromPayload(nested, out, depth + 1);
    }
  }
}

function extractUnwrappedToolResultTexts(resultContent: string, resultPayload: unknown): string[] {
  const texts: string[] = [];
  if (resultPayload && typeof resultPayload === 'object') {
    collectStringsFromPayload(resultPayload, texts);
  }
  const parsedContent = tryParseJson(resultContent);
  if (parsedContent && typeof parsedContent === 'object') {
    collectStringsFromPayload(parsedContent, texts);
  }
  return texts;
}

function extractUrlArtifactPrCandidate(invocation: ToolInvocation): UrlArtifactPrCandidate | null {
  if (!URL_ARTIFACT_TOOL_NAMES.has(invocation.toolName.toLowerCase())) {
    return null;
  }
  const record = typeof invocation.toolInput === 'string' ? tryParseJson(invocation.toolInput) : invocation.toolInput;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  const obj = record as Record<string, unknown>;
  const targetFile = typeof obj.TargetFile === 'string'
    ? obj.TargetFile
    : typeof obj.target_file === 'string'
      ? obj.target_file
      : typeof obj.path === 'string'
        ? obj.path
        : '';
  if (!/\.url\.json$/i.test(targetFile.trim())) {
    return null;
  }

  const metadata = obj.ArtifactMetadata && typeof obj.ArtifactMetadata === 'object' && !Array.isArray(obj.ArtifactMetadata)
    ? obj.ArtifactMetadata as Record<string, unknown>
    : null;
  // Passive/reference bookmarks set UserFacing: false; only actionable bookmarks represent created/updated deliverables.
  if (metadata?.UserFacing !== true) {
    return null;
  }

  const codeContent = typeof obj.CodeContent === 'string'
    ? obj.CodeContent
    : typeof obj.content === 'string'
      ? obj.content
      : '';
  const payload = tryParseJson(codeContent);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const payloadObj = payload as Record<string, unknown>;
  if (typeof payloadObj.url !== 'string') {
    return null;
  }
  const parsed = parseSinglePrUrl(payloadObj.url, { createdAt: invocation.timestamp });
  if (!parsed) {
    return null;
  }

  const rawTitle = readCleanTitle(payloadObj.title);
  const strippedTitle = rawTitle?.replace(/^(?:PR|Pull\s*Request)\s*#?\d+\s*[:\-–—]\s*/i, '').trim();
  const title = strippedTitle && !/^(?:pr\s*)?[#!]?\d+$/i.test(strippedTitle)
    ? readCleanTitle(strippedTitle)
    : undefined;
  const contextText = [
    typeof obj.Description === 'string' ? obj.Description : '',
    typeof metadata.Summary === 'string' ? metadata.Summary : '',
    typeof payloadObj.title === 'string' ? payloadObj.title : '',
    typeof payloadObj.description === 'string' ? payloadObj.description : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    pr: {
      ...parsed,
      ...(title ? { title } : {}),
    },
    hasCreationSignal: ASSISTANT_CREATION_SIGNAL.test(contextText),
  };
}

function assistantMentionsCreatedPrNumber(
  assistantTexts: Array<{ text: string; timestamp?: string }>,
  prNumber: number,
): boolean {
  const numberRe = new RegExp(`(?:#|\\bpr\\s*#?|\\bpull\\s*request\\s*#?)${prNumber}(?!\\d)`, 'gi');
  for (const { text } of assistantTexts) {
    for (const match of text.matchAll(numberRe)) {
      const idx = match.index ?? 0;
      const start = Math.max(0, idx - 200);
      const end = Math.min(text.length, idx + match[0].length + 120);
      if (ASSISTANT_CREATION_SIGNAL.test(text.slice(start, end))) {
        return true;
      }
    }
  }
  return false;
}

function resolveShellDirectory(basePath: string, commandCwd?: string): string {
  const candidate = commandCwd?.trim() ?? '';
  if (!candidate) {
    return basePath.trim();
  }
  if (candidate === '~') {
    return os.homedir();
  }
  if (candidate.startsWith('~/')) {
    return path.join(os.homedir(), candidate.slice(2));
  }
  if (path.isAbsolute(candidate)) {
    return candidate;
  }
  return basePath.trim() ? path.resolve(basePath.trim(), candidate) : candidate;
}

async function resolveGitOriginRemote(projectPath: string): Promise<string | null> {
  if (!projectPath.trim()) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: projectPath,
      timeout: 3000,
    });
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

/**
 * Pure extractor used by `sessionPullRequestsService` and its unit tests to find
 * every GitHub or Azure DevOps pull request created during a normalized session transcript.
 */
export async function extractSessionPullRequestsFromMessages(
  messages: NormalizedMessage[],
  options: ExtractionOptions = {},
): Promise<SessionPullRequest[]> {
  const { invocations, batchClaims, userTexts, assistantTexts } = collectToolInvocations(messages);

  const excludedKeys: ExcludedPrKeys = new Map();
  for (const { text, timestamp } of userTexts) {
    for (const pr of extractPrUrlsFromText(text)) {
      excludePrKey(excludedKeys, pr.dedupeKey, timestamp);
    }
  }

  const remoteBaseCache = new Map<string, AdoBaseInfo | null>();
  const getRemoteBase = async (cwd?: string): Promise<AdoBaseInfo | null> => {
    const cacheKey = cwd?.trim() ?? '';
    if (remoteBaseCache.has(cacheKey)) {
      return remoteBaseCache.get(cacheKey) ?? null;
    }
    const remoteUrl = options.getGitRemoteUrl ? await options.getGitRemoteUrl(cwd) : null;
    const parsed = remoteUrl ? parseAdoBaseUrl(remoteUrl) : null;
    remoteBaseCache.set(cacheKey, parsed);
    return parsed;
  };

  const discoveredOrder: string[] = [];
  const byKey = new Map<string, ParsedPullRequest>();
  const recordPr = (pr: ParsedPullRequest) => {
    const targetKey = findMatchingAdoKey(byKey, pr) ?? pr.dedupeKey;
    const merged = mergePullRequest(byKey.get(targetKey), pr);
    if (!byKey.has(targetKey)) {
      discoveredOrder.push(merged.dedupeKey);
      byKey.set(merged.dedupeKey, merged);
      return;
    }

    if (merged.dedupeKey !== targetKey) {
      byKey.delete(targetKey);
      const orderIndex = discoveredOrder.indexOf(targetKey);
      if (orderIndex >= 0) {
        discoveredOrder[orderIndex] = merged.dedupeKey;
      }
    }
    byKey.set(merged.dedupeKey, merged);
  };

  const urlArtifactCandidates: UrlArtifactPrCandidate[] = [];
  const shellHelpers: PrShellHelpers = new Map();
  // Creations that printed a PR number but nothing that names the repository.
  const unresolvedCreatedPrs = new Map<number, { creationKind: PrToolKind; createdAt?: string }>();

  // Pass 1: Direct PR creation tool calls and read-only PR tool exclusions.
  for (const [index, invocation] of invocations.entries()) {
    if (!invocation.hasResult || invocation.isError) {
      continue;
    }

    const creationKind = classifyToolCreation(invocation.toolName, invocation.toolInput, shellHelpers);
    const unwrappedTexts = extractUnwrappedToolResultTexts(invocation.resultContent, invocation.resultPayload);
    const combinedText = [
      ...unwrappedTexts,
      invocation.resultContent,
      stringifyPayloadText(invocation.resultPayload),
    ]
      .filter(Boolean)
      .join('\n');

    if (creationKind === null) {
      const command = SHELL_TOOL_NAMES.has(invocation.toolName.toLowerCase()) ? readShellCommand(invocation.toolInput) : '';
      const readOnlyKind = command ? readOnlyShellPrKind(command) : ANY_PR_MCP_NAME.test(invocation.toolName) ? 'generic' : null;
      if (readOnlyKind) {
        for (const pr of extractPrUrlsFromText(combinedText)) {
          // `cat api.url; gh pr view ...` may finish before a parallel ADO creation.
          // Don't let a GitHub check veto a separately corroborated ADO receipt, or vice versa.
          if (batchClaims.has(pr.dedupeKey) && readOnlyKind !== 'generic' && readOnlyKind !== pr.platform) continue;
          excludePrKey(excludedKeys, pr.dedupeKey, invocation.timestamp);
        }
      } else if (batchClaims.size && command && !EXISTING_PR_FLAG.test(command)) {
        // Unknown helper: a link in prose or the command itself is not a creation receipt.
        // Require the same repository and number on its own output line and in the later report.
        for (const [, url] of combinedText.matchAll(STANDALONE_PR_URL)) {
          const pr = parseSinglePrUrl(url, { createdAt: invocation.timestamp });
          if (pr && index < (batchClaims.get(pr.dedupeKey) ?? 0)
            && !command.includes(url) && !isExcludedAt(excludedKeys, pr.dedupeKey, invocation.timestamp)) {
            recordPr(pr);
          }
        }
      }
      const urlArtifactCandidate = extractUrlArtifactPrCandidate(invocation);
      if (urlArtifactCandidate) {
        urlArtifactCandidates.push(urlArtifactCandidate);
      }
      // Subagent tool results may report a PR created inside a provider that did not inline subagentTools.
      if (SUBAGENT_TOOL_NAMES.has(invocation.toolName.toLowerCase())) {
        const subagentText = unwrappedTexts.length > 0 ? unwrappedTexts.join('\n') : invocation.resultContent;
        if (subagentText.trim()) {
          assistantTexts.push({ text: subagentText, timestamp: invocation.timestamp });
        }
      }
      continue;
    }

    const hint = extractToolHint(invocation.toolName, invocation.toolInput);
    const allowAnyGitHubHost = creationKind === 'github';
    let extractedCount = 0;

    const needsAdoRemoteLookup = creationKind === 'ado'
      && (
        !buildAdoBaseFromFlags(hint.adoOrg, hint.adoProject, hint.adoRepo)
        || (hint.adoRepo ? isGuid(hint.adoRepo) : false)
      );
    const remoteBase = needsAdoRemoteLookup
      ? (
        (hint.commandCwd ? await getRemoteBase(hint.commandCwd) : null)
        ?? await getRemoteBase()
      )
      : null;

    const readable = tryParseEmbeddedJson(invocation.resultContent);
    const structuredObjects: unknown[] = [
      ...(invocation.resultPayload && typeof invocation.resultPayload === 'object' ? [invocation.resultPayload] : []),
      ...readable,
    ];

    const projection = {};
    for (const obj of structuredObjects) {
      const prs = extractPrsFromStructuredObject(obj, hint, {
        projection,
        allowAnyGitHubHost,
        createdAt: invocation.timestamp,
        remoteBase,
        creationKind,
      });
      for (const pr of prs) {
        recordPr(pr);
        extractedCount += 1;
      }
    }

    for (const pr of extractPrUrlsFromText(combinedText, {
      allowAnyGitHubHost,
      createdAt: invocation.timestamp,
      hint,
      remoteBase,
    })) {
      recordPr({
        ...pr,
        ...(hint.title ? { title: hint.title } : {}),
        ...(hint.isDraft !== undefined ? { isDraft: hint.isDraft } : {}),
      });
      extractedCount += 1;
    }

    if (extractedCount > 0) {
      continue;
    }

    const fallbackRemoteBase = remoteBase
      ?? (creationKind === 'ado' ? await getRemoteBase(hint.commandCwd) ?? await getRemoteBase() : null);

    if (creationKind === 'ado' || creationKind === 'generic') {
      const truncatedAdo = extractTruncatedAdoJsonPr(combinedText, hint, {
        createdAt: invocation.timestamp,
        remoteBase: fallbackRemoteBase,
        readable: readable.length > 0,
      });
      if (truncatedAdo) {
        recordPr(truncatedAdo);
        continue;
      }
    }

    // Output with only the PR number: take the repository from the REST endpoint in the command,
    // else (ADO) from the CLI flags or git remote, else wait for the assistant to cite the URL.
    const command = readShellCommand(invocation.toolInput);
    const createCall = readPrCreateInvocation(command);
    const created = readCreatedPrNumber(
      [...unwrappedTexts, invocation.resultContent],
      isDirectFirstStdoutTsv(command, createCall),
    );
    if (!created) {
      // Several all-digit lines (`3582` from a length check, then `3000107` from the script)
      // or multiple labelled PR numbers: each is only a candidate, taken when the assistant
      // later cites a PR URL with that number.
      for (const text of [...unwrappedTexts, invocation.resultContent]) {
        for (const line of text.split(/\r?\n/)) {
          const candidate = line.trim().match(/^([1-9]\d*)$/)?.[1];
          if (candidate) unresolvedCreatedPrs.set(Number(candidate), { creationKind, createdAt: invocation.timestamp });
        }
        for (const match of text.matchAll(CREATED_PR_NUMBER_GLOBAL_RE)) {
          unresolvedCreatedPrs.set(Number(match[1]), { creationKind, createdAt: invocation.timestamp });
        }
      }
      continue;
    }
    const { prId } = created;
    const endpointPr = parseCreationEndpointPr(command, prId, {
      allowAnyGitHubHost,
      createdAt: invocation.timestamp,
      remoteBase: fallbackRemoteBase,
    });
    if (endpointPr) {
      recordPr({
        ...endpointPr,
        ...(hint.title ? { title: hint.title } : {}),
        ...(hint.isDraft !== undefined ? { isDraft: hint.isDraft } : {}),
      });
      continue;
    }
    // A labelled number can come from a call that only updates a PR (a PATCH script printing
    // `Merged PR 30121: ...`), and the git remote is the session's repository, not the PR's.
    // An explicit `az repos pr create` call always creates a PR in its flags/remote repository.
    if (creationKind === 'ado' && (created.bare || createCall.cli === 'az')) {
      const repoName = hint.adoRepo && !isGuid(hint.adoRepo)
        ? hint.adoRepo
        : fallbackRemoteBase?.repo ?? hint.adoRepo;
      const adoBase = buildAdoBaseFromFlags(
        hint.adoOrg,
        hint.adoProject ?? fallbackRemoteBase?.project,
        repoName,
      ) ?? fallbackRemoteBase;
      if (adoBase) {
        recordPr(
          normalizeAdoPr(
            `${adoBase.baseWebUrl}/pullrequest/${prId}`,
            adoBase.org,
            adoBase.project,
            adoBase.repo,
            prId,
            { title: hint.title, isDraft: hint.isDraft, createdAt: invocation.timestamp },
          ),
        );
        continue;
      }
    }
    unresolvedCreatedPrs.set(prId, { creationKind, createdAt: invocation.timestamp });
  }

  // Pass 2: Assistant/subagent fallback for custom scripts or unexpanded subagents, plus title/URL enrichment.
  for (const { text, timestamp } of assistantTexts) {
    // Upgrade GUID-based ADO PRs discovered in Pass 1 whenever the assistant cites the human-readable web URL.
    for (const mentioned of extractPrUrlsFromText(text, { createdAt: timestamp })) {
      // A creation in Pass 1 printed this number; the assistant's URL names the repository.
      const unresolved = unresolvedCreatedPrs.get(mentioned.number);
      if (unresolved && (unresolved.creationKind === 'generic' || unresolved.creationKind === mentioned.platform)) {
        recordPr({ ...mentioned, ...(unresolved.createdAt ? { createdAt: unresolved.createdAt } : {}) });
        continue;
      }
      if (mentioned.platform === 'ado' && mentioned.adoRepo && !isGuid(mentioned.adoRepo)) {
        const matchedKey = findMatchingAdoKey(byKey, mentioned);
        if (matchedKey) {
          recordPr(mentioned);
        }
      }
    }

    const markdownTitles = extractMarkdownTitles(text);
    for (const [key, title] of markdownTitles) {
      const existing = byKey.get(key);
      if (existing && !existing.title) {
        byKey.set(key, { ...existing, title });
      }
    }

    for (const pr of extractAssistantCreatedPrs(text, excludedKeys, timestamp)) {
      recordPr(pr);
    }
  }

  // Pass 2b: Actionable URL bookmark artifacts (e.g. Antigravity `.url.json` with `UserFacing: true`)
  // when the assistant announces a created PR via card instead of repeating the raw URL in prose.
  for (const candidate of urlArtifactCandidates) {
    const { pr, hasCreationSignal } = candidate;
    if (pr.platform === 'ado' && pr.adoRepo && !isGuid(pr.adoRepo)) {
      const matchedKey = findMatchingAdoKey(byKey, pr);
      if (matchedKey) {
        recordPr(pr);
        continue;
      }
    }
    if (isExcludedAt(excludedKeys, pr.dedupeKey, pr.createdAt)) {
      continue;
    }
    if (hasCreationSignal || assistantMentionsCreatedPrNumber(assistantTexts, pr.number)) {
      recordPr(pr);
    }
  }

  // Return newest created PR first so the latest PR is immediately at the top of the panel menu.
  return discoveredOrder
    .reverse()
    .map((key) => {
      const entry = byKey.get(key)!;
      const {
        dedupeKey: _dedupeKey,
        adoOrg: _adoOrg,
        adoProject: _adoProject,
        adoRepo: _adoRepo,
        ...pullRequest
      } = entry;
      return pullRequest;
    });
}

/**
 * The plans in Azure DevOps a session created or added to with codey-ado-plan
 * (统筹规划), so its 全面贯彻 page has their graph before any PR is linked.
 */
export function extractSessionPlansFromMessages(messages: NormalizedMessage[]): SessionPlan[] {
  const plans = new Map<string, SessionPlan>();
  for (const { toolName, toolInput, resultContent, resultPayload } of collectToolInvocations(messages).invocations) {
    if (!SHELL_TOOL_NAMES.has(toolName.toLowerCase()) || !PLAN_CREATE_CMD.test(readShellCommand(toolInput))) continue;
    // A command that failed after the line was printed still created the plan.
    for (const text of [resultContent, ...extractUnwrappedToolResultTexts(resultContent, resultPayload)]) {
      for (const [, name, id] of text.matchAll(CREATED_PLAN_LINE)) {
        const organization = decodeSegment(name!).toLowerCase();
        plans.set(`${organization}/${id}`, { organization, id: Number(id) });
      }
    }
  }
  return [...plans.values()];
}

const MAX_LIVE_STATUS_PRS = 10;
const MAX_CONCURRENT_STATUS_CHECKS = 4;

/** One key per PR however its URL is written, for statuses and de-duplication. */
export function normalizeStatusLookupKey(url: string): string {
  const parsed = parsePullRequestTargetUrl(url);
  return (parsed?.url ?? url).trim().toLowerCase().replace(/\/+$/, '');
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return -Infinity;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function pickFresherStatus(
  cached: { status: PullRequestLiveStatus; title?: string } | null,
  drive: PrAutoDriveState | undefined,
): { status: PullRequestLiveStatus; title?: string } | null {
  const driveStatus = drive?.lastSummary
    ? buildLiveStatusFromDriveSummary(drive.lastSummary, drive.lastCheckedAt)
    : null;
  if (!cached && !driveStatus) {
    return null;
  }
  if (!cached) {
    return { status: driveStatus!, ...(drive?.title ? { title: drive.title } : {}) };
  }
  if (!driveStatus) {
    return cached;
  }
  if (parseTimestampMs(driveStatus.checkedAt) > parseTimestampMs(cached.status.checkedAt)) {
    return {
      status: {
        ...cached.status,
        ...driveStatus,
      },
      ...(drive?.title || cached.title ? { title: drive?.title || cached.title } : {}),
    };
  }
  return cached;
}

/** Where PR statuses outlive the in-memory cache (the database in production). */
export type PullRequestStateStore = {
  load: (keys: string[]) => Map<string, { title: string | null; status: PullRequestLiveStatus }>;
  save: (key: string, state: { title?: string | null; status: PullRequestLiveStatus }) => void;
};

function isTerminalState(state: PullRequestLiveStatus['state']): boolean {
  return state === 'merged' || state === 'closed';
}

export async function enrichPullRequestsWithStatus(
  pullRequests: SessionPullRequest[],
  options: {
    includeStatus?: boolean;
    forceRefresh?: boolean;
    cwd?: string;
    drives?: PrAutoDriveState[];
    /** At most this many PRs are asked about live; the rest keep what is known. */
    maxLiveChecks?: number;
    /** PRs asked about at once (default 4). */
    concurrency?: number;
    /**
     * Answer after this long with what is known by then; the checks still
     * running finish in the background and are remembered (`states`) for the
     * next answer.
     */
    waitMs?: number;
    states?: PullRequestStateStore;
    inspectStatus?: (
      prUrl: string,
      opts: { cwd?: string; forceRefresh?: boolean },
    ) => Promise<{ status: PullRequestLiveStatus; title?: string } | null>;
  } = {},
): Promise<SessionPullRequest[]> {
  if (pullRequests.length === 0) {
    return [];
  }

  const drivesByKey = new Map<string, PrAutoDriveState>();
  for (const drive of options.drives ?? []) {
    drivesByKey.set(normalizeStatusLookupKey(drive.prUrl), drive);
  }

  const inspectFn = options.inspectStatus
    ?? ((prUrl: string, opts: { cwd?: string; forceRefresh?: boolean }) =>
      inspectPullRequestStatus(prUrl, { cwd: opts.cwd, forceRefresh: opts.forceRefresh }));

  const enriched = pullRequests.map((pr) => ({ ...pr }));
  const indicesToInspect: number[] = [];
  const maxLiveChecks = options.maxLiveChecks ?? MAX_LIVE_STATUS_PRS;
  let storedStates = new Map<string, { title: string | null; status: PullRequestLiveStatus }>();
  try {
    storedStates = options.states?.load(enriched.map((pr) => normalizeStatusLookupKey(pr.url))) ?? storedStates;
  } catch {
    // Without stored statuses the PRs are asked about as before.
  }

  for (let i = 0; i < enriched.length; i += 1) {
    const pr = enriched[i]!;
    const key = normalizeStatusLookupKey(pr.url);
    const drive = drivesByKey.get(key);
    const memory = getCachedPullRequestStatus(pr.url, { allowStale: true });
    const stored = memory ? undefined : storedStates.get(key);
    // A PR stored as merged or closed has its final status.
    const cached = memory ?? (stored
      ? { status: stored.status, ...(stored.title ? { title: stored.title } : {}), fresh: isTerminalState(stored.status.state) }
      : null);
    const fallback = pickFresherStatus(
      cached ? { status: cached.status, ...(cached.title ? { title: cached.title } : {}) } : null,
      drive,
    );
    if (fallback) {
      pr.status = fallback.status;
      pr.isDraft = fallback.status.isDraft;
      // The platform's title is the PR's real one; the transcript's may be stale or a script's.
      if (fallback.title) {
        pr.title = fallback.title;
      }
    }

    if (options.includeStatus && indicesToInspect.length < maxLiveChecks) {
      if (options.forceRefresh || !cached?.fresh) {
        indicesToInspect.push(i);
      }
    }
  }

  if (indicesToInspect.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(options.concurrency ?? MAX_CONCURRENT_STATUS_CHECKS, indicesToInspect.length);
    const checks = Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < indicesToInspect.length) {
          const idx = indicesToInspect[cursor]!;
          cursor += 1;
          const pr = enriched[idx]!;
          try {
            const live = await inspectFn(pr.url, {
              cwd: options.cwd,
              forceRefresh: options.forceRefresh,
            });
            if (live) {
              pr.status = live.status;
              pr.isDraft = live.status.isDraft;
              if (live.title) {
                pr.title = live.title;
              }
              try {
                options.states?.save(normalizeStatusLookupKey(pr.url), { title: live.title ?? null, status: live.status });
              } catch {
                // The status still shows; it is only not remembered.
              }
            }
          } catch {
            // Keep cached/drive fallback status if live inspection fails.
          }
        }
      }),
    );
    if (options.waitMs === undefined) {
      await checks;
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answered = await Promise.race([
        checks.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), options.waitMs); }),
      ]);
      clearTimeout(timer);
      // A copy, so checks finishing after the answer went out do not change it.
      if (!answered) return enriched.map((pr) => ({ ...pr }));
    }
  }

  return enriched;
}

const MAX_LINKS_PER_REQUEST = 20;
const LINK_TITLE_TIMEOUT_MS = 8_000;
const MAX_LOOKUP_SESSIONS = 200;
const MAX_LOOKUP_LIVE_CHECKS = 20;
const LOOKUP_STATUS_CONCURRENCY = 8;
/** How long a lookup waits for live statuses; slower checks still finish and are remembered. */
const LOOKUP_STATUS_WAIT_MS = 1_500;
const LOOKUP_REFRESH_STATUS_WAIT_MS = 8_000;
const LOOKUP_EXTRACTION_CONCURRENCY = 3;
/**
 * Reading transcripts never seen before can take long; after this the answer
 * goes out and the rest are marked `pending` while they are read on.
 */
const LOOKUP_BUDGET_MS = 20_000;
/** A session whose transcript is not one file is read again after this long. */
const UNFILED_INDEX_TTL_MS = 10 * 60_000;
/** Bumped whenever extraction changes, so lists read (and reported) by older code are read again. */
export const PR_INDEX_VERSION = 'v6';

type SessionRecord = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

/** A session's PRs may have changed (a link, an Auto-Land drive): it is reported to the main node on the next tick. */
export function markSessionPullRequestsChanged(sessionId: string): void {
  try {
    prReportOutboxDb.markDirty([sessionId], Date.now(), true);
  } catch (error) {
    console.warn('[PrReports] Could not mark a session for reporting:', error instanceof Error ? error.message : String(error));
  }
}

/** PR statuses kept in this node's database. */
export const databaseStateStore: PullRequestStateStore = {
  load: (keys) => sessionPrIndexDb.getStates(keys),
  save: (key, state) => sessionPrIndexDb.putState(key, state),
};

function sqliteTimeToIso(value: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
}

/** Appends the PRs linked by hand that the transcript did not already show, newest link first. */
export function mergeLinkedPullRequests(
  created: SessionPullRequest[],
  links: SessionPrLinkRow[],
): SessionPullRequest[] {
  const known = new Set(created.map((pr) => normalizeStatusLookupKey(pr.url)));
  const linked: SessionPullRequest[] = [];
  for (const link of links) {
    const key = normalizeStatusLookupKey(link.pr_url);
    if (known.has(key)) continue;
    known.add(key);
    linked.push({
      url: link.pr_url,
      platform: link.platform,
      number: link.pr_number,
      ...(link.title ? { title: link.title } : {}),
      ...(link.repository ? { repository: link.repository } : {}),
      createdAt: sqliteTimeToIso(link.created_at),
      source: 'linked',
    });
  }
  return [...created, ...linked];
}

/** Names the transcript state a session's PR list was read from. */
async function transcriptSignature(session: SessionRecord, nowMs = Date.now()): Promise<string> {
  const parts = [PR_INDEX_VERSION, session.provider, session.provider_session_id ?? '', session.updated_at ?? ''];
  if (session.jsonl_path) {
    try {
      const stat = await fsp.stat(session.jsonl_path);
      parts.push(session.jsonl_path, String(stat.mtimeMs), String(stat.size));
      return parts.join('|');
    } catch {
      // Read it again after a while, as for sessions without a file.
    }
  }
  parts.push('unfiled', String(Math.floor(nowMs / UNFILED_INDEX_TTL_MS)));
  return parts.join('|');
}

async function readTranscript(sessionId: string): Promise<NormalizedMessage[]> {
  return (await sessionsService.fetchHistory(sessionId, { limit: null, offset: 0 })).messages;
}

/** The PRs a session's transcript shows it created. */
async function extractCreatedPullRequests(sessionId: string, projectPath: string, messages?: NormalizedMessage[]): Promise<SessionPullRequest[]> {
  return extractSessionPullRequestsFromMessages(messages ?? await readTranscript(sessionId), {
    getGitRemoteUrl: (commandCwd) => {
      const targetDir = resolveShellDirectory(projectPath, commandCwd);
      return targetDir ? resolveGitOriginRemote(targetDir) : null;
    },
  });
}

async function runLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor]!;
      cursor += 1;
      await work(item);
    }
  }));
}

/**
 * Used by `provider.routes.ts` to list GitHub and Azure DevOps pull requests created by a session,
 * plus the ones the user linked to it by hand, and the plans it made in Azure DevOps.
 */
export const sessionPullRequestsService = {
  async listSessionPullRequests(
    sessionId: string,
    options: {
      includeStatus?: boolean;
      forceRefresh?: boolean;
      drives?: PrAutoDriveState[];
    } = {},
  ): Promise<{ pullRequests: SessionPullRequest[]; plans: SessionPlan[] }> {
    const session = sessionsDb.getSessionById(sessionId);
    const projectPath = session?.project_path?.trim() ?? '';
    // Taken before reading, so a turn that lands meanwhile makes the next read start over.
    const signature = session ? await transcriptSignature(session) : null;
    const messages = await readTranscript(sessionId);
    const extracted = await extractCreatedPullRequests(sessionId, projectPath, messages);
    if (session && signature) {
      try {
        sessionPrIndexDb.put(sessionId, signature, extracted);
      } catch (error) {
        console.warn('[SessionPullRequests] Could not index the session PRs:', error instanceof Error ? error.message : String(error));
      }
    }
    const linked = session ? mergeLinkedPullRequests(extracted, sessionPrLinksDb.listForSession(sessionId)) : extracted;

    const pullRequests = await enrichPullRequestsWithStatus(linked, {
      includeStatus: options.includeStatus,
      forceRefresh: options.forceRefresh,
      cwd: projectPath || undefined,
      drives: options.drives,
      states: session ? databaseStateStore : undefined,
    });

    return { pullRequests, plans: extractSessionPlansFromMessages(messages) };
  },

  /** One PR's checks, open threads and reviewers, read now with the session's credentials and working directory. */
  async describePullRequest(
    sessionId: string,
    prUrl: string,
    deps: { describe?: typeof describePullRequest } = {},
  ): Promise<PullRequestDetail> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    const target = parsePullRequestTargetUrl(prUrl);
    if (!target) {
      throw new AppError('Not a GitHub or Azure DevOps pull request link.', { code: 'INVALID_PR_URL', statusCode: 400 });
    }
    try {
      return await (deps.describe ?? describePullRequest)(target.url, { cwd: session.project_path?.trim() || undefined });
    } catch (error) {
      // A failed `gh` or `az` call repeats its whole command line in the message: log it, answer briefly.
      console.warn('[SessionPullRequests] Could not read a pull request:', error instanceof Error ? error.message.slice(0, 500) : String(error));
      throw new AppError(
        target.platform === 'github'
          ? 'GitHub did not return this PR. Check `gh auth status` on this machine.'
          : 'Azure DevOps did not return this PR. Check `az login` on this machine.',
        { code: 'PR_DETAIL_UNAVAILABLE', statusCode: 502 },
      );
    }
  },

  /** Links PRs to a session by hand; returns the canonical URLs linked and the inputs that were not PR links. */
  async linkPullRequests(
    sessionId: string,
    urls: string[],
    userId: number | null,
    deps: { inspectStatus?: (prUrl: string, cwd?: string) => Promise<{ title?: string } | null> } = {},
  ): Promise<{ linked: string[]; invalid: string[] }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    const inputs = [...new Set(urls.map((url) => url.trim()).filter(Boolean))];
    if (inputs.length === 0) {
      throw new AppError('Paste at least one pull request link.', { code: 'INVALID_PR_URL', statusCode: 400 });
    }
    if (inputs.length > MAX_LINKS_PER_REQUEST) {
      throw new AppError(`Link at most ${MAX_LINKS_PER_REQUEST} pull requests at a time.`, { code: 'TOO_MANY_PR_URLS', statusCode: 400 });
    }
    const invalid: string[] = [];
    const targets = new Map<string, NonNullable<ReturnType<typeof parsePullRequestTargetUrl>>>();
    for (const input of inputs) {
      const parsed = parsePullRequestTargetUrl(input);
      if (parsed) targets.set(parsed.url.toLowerCase(), parsed);
      else invalid.push(input);
    }
    if (targets.size === 0) {
      throw new AppError('Not a GitHub or Azure DevOps pull request link.', { code: 'INVALID_PR_URL', statusCode: 400 });
    }

    const cwd = session.project_path?.trim() || undefined;
    const inspect = deps.inspectStatus
      ?? ((prUrl: string, dir?: string) => inspectPullRequestStatus(prUrl, { cwd: dir, timeoutMs: LINK_TITLE_TIMEOUT_MS }));
    const links = await Promise.all([...targets.values()].map(async (target) => {
      let title: string | null = null;
      try {
        title = (await inspect(target.url, cwd))?.title?.trim() || null;
      } catch {
        // The title shows once the status is checked.
      }
      return {
        prUrl: target.url,
        platform: target.platform,
        prNumber: target.number,
        repository: target.repository,
        title,
      };
    }));
    sessionPrLinksDb.add(sessionId, links, userId);
    markSessionPullRequestsChanged(sessionId);
    return { linked: links.map((link) => link.prUrl), invalid };
  },

  unlinkPullRequest(sessionId: string, prUrl: string): boolean {
    const url = parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim();
    const removed = sessionPrLinksDb.remove(sessionId, url);
    if (removed) markSessionPullRequestsChanged(sessionId);
    return removed;
  },

  /**
   * Many sessions' PRs at once, for a project's PR list: transcripts read
   * before and unchanged since come from the index, and live status is
   * checked for a bounded number of PRs. Sessions still being read when the
   * time budget runs out come back `pending` (with their hand-made links) and
   * are indexed in the background for the next request.
   */
  async lookupSessions(
    sessionIds: string[],
    options: {
      includeStatus?: boolean;
      forceRefresh?: boolean;
      drives?: PrAutoDriveState[];
      budgetMs?: number;
      /** Tests read transcripts their own way. */
      extract?: typeof extractCreatedPullRequests;
    } = {},
  ): Promise<SessionPullRequestsLookup[]> {
    const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
      .slice(0, MAX_LOOKUP_SESSIONS);
    const results = new Map<string, SessionPullRequestsLookup & { error?: string }>();
    const work = runLimited(ids, LOOKUP_EXTRACTION_CONCURRENCY, async (sessionId) => {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        results.set(sessionId, { sessionId, found: false, pullRequests: [], drives: [] });
        return;
      }
      let created: SessionPullRequest[] = [];
      let error: string | undefined;
      try {
        const signature = await transcriptSignature(session);
        const indexed = sessionPrIndexDb.get(sessionId, signature);
        if (indexed) {
          created = indexed;
        } else {
          created = await (options.extract ?? extractCreatedPullRequests)(sessionId, session.project_path?.trim() ?? '');
          sessionPrIndexDb.put(sessionId, signature, created);
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message.slice(0, 200) : String(caught);
      }
      results.set(sessionId, {
        sessionId,
        found: true,
        pullRequests: mergeLinkedPullRequests(created, sessionPrLinksDb.listForSession(sessionId)),
        drives: listReportedDrives(sessionId),
        ...(error ? { error } : {}),
      });
    });
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => { budgetTimer = setTimeout(resolve, options.budgetMs ?? LOOKUP_BUDGET_MS); }),
    ]);
    clearTimeout(budgetTimer);
    void work.catch((error: unknown) => {
      console.warn('[SessionPullRequests] Background indexing failed:', error instanceof Error ? error.message : String(error));
    });
    for (const sessionId of ids) {
      if (results.has(sessionId)) continue;
      results.set(sessionId, {
        sessionId,
        found: true,
        pending: true,
        pullRequests: mergeLinkedPullRequests([], sessionPrLinksDb.listForSession(sessionId)),
        drives: [],
      });
    }

    // Status once per PR, however many sessions it appears in.
    const unique = new Map<string, SessionPullRequest>();
    for (const result of results.values()) {
      for (const pr of result.pullRequests) {
        const key = normalizeStatusLookupKey(pr.url);
        if (!unique.has(key)) unique.set(key, pr);
      }
    }
    // Titles are left out so that only the platform's titles come back.
    const enriched = await enrichPullRequestsWithStatus([...unique.values()].map(({ title: _title, ...pr }) => pr), {
      includeStatus: options.includeStatus,
      forceRefresh: options.forceRefresh,
      maxLiveChecks: MAX_LOOKUP_LIVE_CHECKS,
      concurrency: LOOKUP_STATUS_CONCURRENCY,
      waitMs: options.forceRefresh ? LOOKUP_REFRESH_STATUS_WAIT_MS : LOOKUP_STATUS_WAIT_MS,
      drives: options.drives,
      states: databaseStateStore,
    });
    const statusByKey = new Map(enriched.map((pr) => [normalizeStatusLookupKey(pr.url), pr]));

    return ids.map((sessionId) => {
      const result = results.get(sessionId)!;
      return {
        ...result,
        pullRequests: result.pullRequests.map((pr) => {
          const known = statusByKey.get(normalizeStatusLookupKey(pr.url));
          if (!known) return pr;
          return {
            ...pr,
            ...(known.title ? { title: known.title } : {}),
            ...(known.status ? { status: known.status, isDraft: known.status.isDraft } : {}),
          };
        }),
      };
    });
  },
};
