import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { PrAutoDriveSummary, PullRequestDetail, PullRequestLiveStatus, PullRequestPlatform, PullRequestReviewer } from '@/shared/index.js';
import { CODEY_PR_SHEPHERD_SKILL } from '@/modules/providers/shared/skills/codey-bundled-skills.js';

const execFileAsync = promisify(execFile);

const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const CLI_TIMEOUT_MS = 25_000;
const HTTP_TIMEOUT_MS = 20_000;
const DEFAULT_LIVE_STATUS_TIMEOUT_MS = 10_000;
const ADO_TOKEN_CACHE_TTL_MS = 5 * 60_000;
const OPEN_STATUS_CACHE_TTL_MS = 60_000;
const TERMINAL_STATUS_CACHE_TTL_MS = 10 * 60_000;
const MAX_STATUS_CACHE_ENTRIES = 500;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_THREADS_IN_PROMPT = 15;
const MAX_CHECKS_IN_SUMMARY = 12;

export type ParsedPrTarget =
  | {
    platform: 'github';
    url: string;
    host: string;
    owner: string;
    repo: string;
    number: number;
    repository: string;
  }
  | {
    platform: 'ado';
    url: string;
    organization: string;
    project: string;
    repo: string;
    number: number;
    repository: string;
    apiBaseUrl: string;
  };

export type PrCheckItem = {
  name: string;
  state: 'passed' | 'failed' | 'pending';
  isBlocking: boolean;
  detailsUrl?: string;
  buildId?: number;
};

export type PrReviewThreadItem = {
  id: string;
  filePath?: string;
  line?: number;
  author?: string;
  updatedAt?: string;
  lastCommentId?: string;
  excerpt: string;
  isBot?: boolean;
  /** Opens the thread on the PR's page. */
  url?: string;
};

export type GitHubMergeMethod = 'squash' | 'merge' | 'rebase';

export type PrInspectionSnapshot = {
  target: ParsedPrTarget;
  title?: string;
  prState: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  headSha: string | null;
  sourceBranch?: string;
  targetBranch?: string;
  hasConflicts: boolean;
  mergeStatusDetail?: string;
  checks: PrCheckItem[];
  unresolvedThreads: PrReviewThreadItem[];
  /** Who was asked to review or did; absent where the platform did not say. */
  reviewers?: PullRequestReviewer[];
  approvalSatisfied: boolean;
  approvalDetail?: string;
  autoMergeEnabled: boolean;
  canMergeNow: boolean;
  /** The commit the merge put on the target branch, once merged; deployment tracking starts from it. */
  mergeCommitSha?: string;
  /** GitHub: whether the repository allows auto-merge, and the merge methods it allows, preferred first. */
  githubMerge?: { autoMergeAllowed: boolean; methods: GitHubMergeMethod[] };
  /** ADO internal IDs needed for enabling auto-complete or direct completion if desired. */
  adoMeta?: {
    projectId?: string;
    repoId?: string;
    createdById?: string;
    lastMergeSourceCommitId?: string;
  };
};

export type PrInspectorDeps = {
  runCli?: (file: string, args: string[], cwd?: string) => Promise<{ stdout: string; stderr: string }>;
  fetchJson?: (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;
};

const GITHUB_URL_RE = /^(https?):\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/i;
const ADO_DEV_URL_RE = /^(https?):\/\/dev\.azure\.com\/([^/\s?#]+)(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;
const ADO_VSTS_URL_RE = /^(https?):\/\/([A-Za-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?(?:\/([^/\s?#]+))?\/_git\/([^/\s?#]+)\/pullrequest\/([1-9]\d*)(?:[/?#].*)?$/i;

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parsePullRequestTargetUrl(rawUrl: string): ParsedPrTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  const adoDev = trimmed.match(ADO_DEV_URL_RE);
  if (adoDev) {
    const [, protocol, rawOrg, rawProject, rawRepo, numStr] = adoDev;
    const org = decodePart(rawOrg);
    const repo = decodePart(rawRepo);
    const project = rawProject ? decodePart(rawProject) : repo;
    const number = Number(numStr);
    const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    const canonicalUrl = `${cleanProtocol}://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${number}`;
    return {
      platform: 'ado',
      url: canonicalUrl,
      organization: org,
      project,
      repo,
      number,
      repository: project.toLowerCase() === repo.toLowerCase() ? repo : `${project}/${repo}`,
      apiBaseUrl: `${cleanProtocol}://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}`,
    };
  }

  const adoVsts = trimmed.match(ADO_VSTS_URL_RE);
  if (adoVsts) {
    const [, protocol, org, rawProject, rawRepo, numStr] = adoVsts;
    const repo = decodePart(rawRepo);
    const project = rawProject ? decodePart(rawProject) : repo;
    const number = Number(numStr);
    const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    const canonicalUrl = `${cleanProtocol}://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${number}`;
    return {
      platform: 'ado',
      url: canonicalUrl,
      organization: org,
      project,
      repo,
      number,
      repository: project.toLowerCase() === repo.toLowerCase() ? repo : `${project}/${repo}`,
      apiBaseUrl: `${cleanProtocol}://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}`,
    };
  }

  const gh = trimmed.match(GITHUB_URL_RE);
  if (gh) {
    const [, protocol, host, owner, repo, numStr] = gh;
    const cleanProtocol = protocol.toLowerCase() === 'http' ? 'http' : 'https';
    const cleanHost = host.toLowerCase();
    const number = Number(numStr);
    return {
      platform: 'github',
      url: `${cleanProtocol}://${cleanHost}/${owner}/${repo}/pull/${number}`,
      host: cleanHost,
      owner,
      repo,
      number,
      repository: `${owner}/${repo}`,
    };
  }

  return null;
}

async function defaultRunCli(file: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: cwd || undefined,
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER_BYTES,
    windowsHide: true,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

async function defaultFetchJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}: ${bodyText.slice(0, 200)}`);
  }
  return response.json();
}

function stripHtmlAndWhitespace(raw: string, maxLen = 280): string {
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function isInformationalAdoThread(content: string, authorName: string): boolean {
  const lowerAuthor = authorName.toLowerCase();
  if (lowerAuthor.includes('azure pipelines') || lowerAuthor.includes('build service')) {
    return true;
  }
  const trimmed = content.trim();
  if (/^<!--\s*[\w-]*ci-build:/i.test(trimmed)) {
    return true;
  }
  if (/diff coverage check succeeded/i.test(trimmed) || /^#\s*pr summary\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function classifyGitHubCheck(item: Record<string, unknown>): PrCheckItem {
  const name = String(item.name ?? item.context ?? 'Check').trim() || 'Check';
  const detailsUrl = typeof item.detailsUrl === 'string'
    ? item.detailsUrl
    : typeof item.targetUrl === 'string'
      ? item.targetUrl
      : undefined;

  const conclusion = typeof item.conclusion === 'string' ? item.conclusion.toUpperCase() : '';
  const status = typeof item.status === 'string' ? item.status.toUpperCase() : '';
  const legacyState = typeof item.state === 'string' ? item.state.toUpperCase() : '';

  if (conclusion) {
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) {
      return { name, state: 'passed', isBlocking: true, detailsUrl };
    }
    if (['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(conclusion)) {
      return { name, state: 'failed', isBlocking: true, detailsUrl };
    }
  }
  if (status && ['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED'].includes(status)) {
    return { name, state: 'pending', isBlocking: true, detailsUrl };
  }
  if (legacyState) {
    if (legacyState === 'SUCCESS') return { name, state: 'passed', isBlocking: true, detailsUrl };
    if (['FAILURE', 'ERROR'].includes(legacyState)) return { name, state: 'failed', isBlocking: true, detailsUrl };
    return { name, state: 'pending', isBlocking: true, detailsUrl };
  }
  return { name, state: 'pending', isBlocking: true, detailsUrl };
}

const GITHUB_PR_GRAPHQL = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    autoMergeAllowed
    squashMergeAllowed
    mergeCommitAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      title
      state
      isDraft
      headRefName
      baseRefName
      headRefOid
      mergeCommit {
        oid
      }
      mergeable
      mergeStateStatus
      reviewDecision
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(last: 5) {
            nodes {
              id
              body
              url
              updatedAt
              author {
                login
                __typename
              }
            }
          }
        }
      }
      latestReviews(first: 30) {
        nodes {
          state
          author {
            login
          }
        }
      }
      reviewRequests(first: 30) {
        nodes {
          requestedReviewer {
            ... on User {
              login
            }
          }
        }
      }
    }
  }
}
`;

const GITHUB_REVIEW_VOTES: Record<string, PullRequestReviewer['vote']> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'rejected',
  COMMENTED: 'commented',
};

/** Reviewers by their latest review, then those asked who have not reviewed (teams are left out: reading them needs another scope). */
function readGitHubReviewers(pr: Record<string, unknown>): PullRequestReviewer[] {
  const nodes = (value: unknown) => ((value as { nodes?: Array<Record<string, unknown> | null> } | null)?.nodes ?? []);
  const reviewers = new Map<string, PullRequestReviewer>();
  for (const review of nodes(pr.latestReviews)) {
    const login = (review?.author as { login?: unknown } | null)?.login;
    if (typeof login !== 'string') continue;
    reviewers.set(login, { name: login, vote: GITHUB_REVIEW_VOTES[String(review?.state)] ?? 'waiting' });
  }
  for (const request of nodes(pr.reviewRequests)) {
    const login = (request?.requestedReviewer as { login?: unknown } | null)?.login;
    // Asked again after a review: the earlier vote no longer counts.
    if (typeof login === 'string') reviewers.set(login, { name: login, vote: 'waiting' });
  }
  return [...reviewers.values()];
}

export async function inspectGitHubPr(
  target: Extract<ParsedPrTarget, { platform: 'github' }>,
  options: { cwd?: string; deps?: PrInspectorDeps } = {},
): Promise<PrInspectionSnapshot> {
  const runCli = options.deps?.runCli ?? defaultRunCli;
  const hostnameArgs = target.host !== 'github.com' ? ['--hostname', target.host] : [];
  const { stdout } = await runCli(
    'gh',
    [
      'api',
      'graphql',
      ...hostnameArgs,
      '-f',
      `query=${GITHUB_PR_GRAPHQL}`,
      '-F',
      `owner=${target.owner}`,
      '-F',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
    ],
    options.cwd,
  );

  const payload = JSON.parse(stdout) as {
    data?: { repository?: { pullRequest?: Record<string, unknown> } & Record<string, unknown> };
    errors?: Array<{ message?: string }>;
  };
  const repository = payload.data?.repository;
  const pr = repository?.pullRequest;
  if (!pr) {
    const errMsg = payload.errors?.map((e) => e.message).filter(Boolean).join('; ') || 'Pull request not found';
    throw new Error(`GitHub PR inspection failed: ${errMsg}`);
  }

  const rawState = String(pr.state ?? 'OPEN').toUpperCase();
  const prState: 'open' | 'merged' | 'closed' = rawState === 'MERGED'
    ? 'merged'
    : rawState === 'CLOSED'
      ? 'closed'
      : 'open';

  const commitNode = ((pr.commits as { nodes?: Array<{ commit?: Record<string, unknown> }> })?.nodes ?? [])[0]?.commit;
  const headSha = typeof pr.headRefOid === 'string'
    ? pr.headRefOid
    : typeof commitNode?.oid === 'string'
      ? commitNode.oid
      : null;

  const rollupNodes = (
    ((commitNode?.statusCheckRollup as { contexts?: { nodes?: Array<Record<string, unknown>> } })?.contexts?.nodes)
    ?? []
  );
  const checks = rollupNodes.map(classifyGitHubCheck);

  const mergeCommitOid = (pr.mergeCommit as { oid?: unknown } | null | undefined)?.oid;

  const rawThreads = ((pr.reviewThreads as { nodes?: Array<Record<string, unknown>> })?.nodes ?? []);
  const unresolvedThreads: PrReviewThreadItem[] = [];
  for (const thread of rawThreads) {
    if (thread.isResolved === true) {
      continue;
    }
    const comments = ((thread.comments as { nodes?: Array<Record<string, unknown>> })?.nodes ?? []);
    const last = comments[comments.length - 1];
    if (!last) {
      continue;
    }
    const authorObj = (last.author && typeof last.author === 'object')
      ? last.author as { login?: string; __typename?: string }
      : null;
    const excerpt = stripHtmlAndWhitespace(String(last.body ?? ''));
    unresolvedThreads.push({
      id: String(thread.id ?? ''),
      filePath: typeof thread.path === 'string' ? thread.path : undefined,
      line: typeof thread.line === 'number' ? thread.line : undefined,
      author: authorObj?.login,
      updatedAt: typeof last.updatedAt === 'string' ? last.updatedAt : undefined,
      lastCommentId: typeof last.id === 'string' ? last.id : undefined,
      excerpt,
      ...(typeof last.url === 'string' ? { url: last.url } : {}),
      isBot: authorObj?.__typename === 'Bot' || Boolean(authorObj?.login && /\[bot\]$|^copilot$/i.test(authorObj.login)),
    });
  }

  const mergeable = String(pr.mergeable ?? 'UNKNOWN').toUpperCase();
  const mergeStateStatus = String(pr.mergeStateStatus ?? 'UNKNOWN').toUpperCase();
  const reviewDecision = typeof pr.reviewDecision === 'string' ? pr.reviewDecision.toUpperCase() : '';
  const hasConflicts = mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY';

  // `REVIEW_REQUIRED` / `CHANGES_REQUESTED` explicitly block merge; empty/APPROVED satisfy review requirement.
  const approvalSatisfied = reviewDecision === 'APPROVED'
    || (reviewDecision === '' && mergeStateStatus !== 'BLOCKED');

  const failingChecks = checks.filter((c) => c.state === 'failed');
  const pendingChecks = checks.filter((c) => c.state === 'pending');
  const autoMergeEnabled = Boolean(pr.autoMergeRequest);
  const isDraft = Boolean(pr.isDraft);

  const canMergeNow = prState === 'open'
    && !isDraft
    && !hasConflicts
    && failingChecks.length === 0
    && pendingChecks.length === 0
    && unresolvedThreads.length === 0
    && approvalSatisfied
    && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(mergeStateStatus);

  const allowedMethods = ([
    ['squash', repository?.squashMergeAllowed],
    ['merge', repository?.mergeCommitAllowed],
    ['rebase', repository?.rebaseMergeAllowed],
  ] as const).filter(([, allowed]) => allowed === true).map(([method]) => method);
  const githubMerge = typeof repository?.autoMergeAllowed === 'boolean'
    ? { autoMergeAllowed: repository.autoMergeAllowed, methods: allowedMethods }
    : undefined;

  return {
    target,
    title: typeof pr.title === 'string' ? pr.title : undefined,
    prState,
    isDraft,
    headSha,
    sourceBranch: typeof pr.headRefName === 'string' ? pr.headRefName : undefined,
    targetBranch: typeof pr.baseRefName === 'string' ? pr.baseRefName : undefined,
    hasConflicts,
    mergeStatusDetail: mergeStateStatus !== 'UNKNOWN' ? mergeStateStatus : undefined,
    checks,
    unresolvedThreads,
    reviewers: readGitHubReviewers(pr),
    approvalSatisfied,
    approvalDetail: reviewDecision || undefined,
    autoMergeEnabled,
    canMergeNow,
    ...(prState === 'merged' && typeof mergeCommitOid === 'string' ? { mergeCommitSha: mergeCommitOid } : {}),
    ...(githubMerge ? { githubMerge } : {}),
  };
}

let cachedAdoToken: { token: string; expiresAt: number } | null = null;
let inFlightAdoToken: Promise<string> | null = null;

async function getAdoAccessToken(
  runCli: NonNullable<PrInspectorDeps['runCli']>,
  options: { cwd?: string; useCache: boolean; forceRefresh?: boolean },
): Promise<string> {
  const fetchFresh = async (): Promise<string> => {
    const { stdout: tokenStdout } = await runCli(
      'az',
      [
        'account',
        'get-access-token',
        '--resource',
        ADO_RESOURCE,
        '--query',
        'accessToken',
        '-o',
        'tsv',
        '--only-show-errors',
      ],
      options.cwd,
    );
    const token = tokenStdout.trim();
    if (!token || /\s/.test(token)) {
      throw new Error('Azure CLI login required to inspect ADO pull requests (`az login`).');
    }
    return token;
  };

  if (!options.useCache) {
    return fetchFresh();
  }

  const now = Date.now();
  if (!options.forceRefresh && cachedAdoToken && cachedAdoToken.expiresAt > now) {
    return cachedAdoToken.token;
  }

  if (options.forceRefresh) {
    cachedAdoToken = null;
  }

  if (!inFlightAdoToken) {
    inFlightAdoToken = fetchFresh()
      .then((token) => {
        cachedAdoToken = { token, expiresAt: Date.now() + ADO_TOKEN_CACHE_TTL_MS };
        return token;
      })
      .finally(() => {
        inFlightAdoToken = null;
      });
  }

  return inFlightAdoToken;
}

/** ADO votes: 10 and 5 approve, -5 waits for the author, -10 rejects, 0 has not voted. */
function readAdoReviewers(reviewers: Array<Record<string, unknown>>): PullRequestReviewer[] {
  return reviewers.flatMap((reviewer) => {
    const name = typeof reviewer.displayName === 'string' ? reviewer.displayName.trim() : '';
    if (!name) return [];
    const vote = typeof reviewer.vote === 'number' ? reviewer.vote : 0;
    return [{
      name,
      vote: vote >= 5 ? 'approved' as const : vote <= -5 ? 'rejected' as const : 'waiting' as const,
      ...(reviewer.isRequired === true ? { required: true } : {}),
    }];
  });
}

export async function inspectAdoPr(
  target: Extract<ParsedPrTarget, { platform: 'ado' }>,
  options: { cwd?: string; deps?: PrInspectorDeps } = {},
): Promise<PrInspectionSnapshot> {
  const runCli = options.deps?.runCli ?? defaultRunCli;
  const fetchJson = options.deps?.fetchJson ?? defaultFetchJson;
  const useTokenCache = !options.deps?.runCli;

  let token = await getAdoAccessToken(runCli, { cwd: options.cwd, useCache: useTokenCache });
  let headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const repoSeg = encodeURIComponent(target.repo);
  const prUrl = `${target.apiBaseUrl}/_apis/git/repositories/${repoSeg}/pullrequests/${target.number}?api-version=7.1`;
  let pr: Record<string, unknown>;
  try {
    pr = (await fetchJson(prUrl, { headers })) as Record<string, unknown>;
  } catch (error) {
    if (useTokenCache && error instanceof Error && /\bHTTP 401\b/.test(error.message)) {
      token = await getAdoAccessToken(runCli, { cwd: options.cwd, useCache: true, forceRefresh: true });
      headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      pr = (await fetchJson(prUrl, { headers })) as Record<string, unknown>;
    } else {
      throw error;
    }
  }

  const rawStatus = String(pr.status ?? 'active').toLowerCase();
  const prState: 'open' | 'merged' | 'closed' = rawStatus === 'completed'
    ? 'merged'
    : rawStatus === 'abandoned'
      ? 'closed'
      : 'open';

  const repoObj = (pr.repository && typeof pr.repository === 'object') ? pr.repository as Record<string, unknown> : null;
  const projectObj = (repoObj?.project && typeof repoObj.project === 'object') ? repoObj.project as Record<string, unknown> : null;
  const projectId = typeof projectObj?.id === 'string' ? projectObj.id : undefined;
  const repoId = typeof repoObj?.id === 'string' ? repoObj.id : undefined;
  const createdByObj = (pr.createdBy && typeof pr.createdBy === 'object') ? pr.createdBy as Record<string, unknown> : null;
  const createdById = typeof createdByObj?.id === 'string' ? createdByObj.id : undefined;
  const lastMergeSource = (pr.lastMergeSourceCommit && typeof pr.lastMergeSourceCommit === 'object')
    ? pr.lastMergeSourceCommit as Record<string, unknown>
    : null;
  const headSha = typeof lastMergeSource?.commitId === 'string' ? lastMergeSource.commitId : null;
  const lastMergeCommit = (pr.lastMergeCommit && typeof pr.lastMergeCommit === 'object')
    ? pr.lastMergeCommit as Record<string, unknown>
    : null;

  const mergeStatus = String(pr.mergeStatus ?? '').toLowerCase();
  // In ADO, `rejectedByPolicy` indicates unmet branch policies (evaluated separately below), not git merge conflicts.
  const hasConflicts = mergeStatus === 'conflicts' || mergeStatus === 'failure';
  const isDraft = Boolean(pr.isDraft);
  const autoMergeEnabled = Boolean(pr.autoCompleteSetBy);

  const threadsUrl = `${target.apiBaseUrl}/_apis/git/repositories/${repoSeg}/pullrequests/${target.number}/threads?api-version=7.1`;
  const threadsPromise = fetchJson(threadsUrl, { headers }).catch(() => ({ value: [] }));
  const policiesPromise = projectId
    ? fetchJson(
      `${target.apiBaseUrl}/_apis/policy/evaluations?artifactId=${encodeURIComponent(`vstfs:///CodeReview/CodeReviewId/${projectId}/${target.number}`)}&api-version=7.1-preview.1`,
      { headers },
    ).catch(() => ({ value: [] }))
    : Promise.resolve({ value: [] });

  const [threadsPayload, policiesPayload] = await Promise.all([threadsPromise, policiesPromise]) as [
    { value?: Array<Record<string, unknown>> },
    { value?: Array<Record<string, unknown>> },
  ];

  const checks: PrCheckItem[] = [];
  let blockingReviewerRejectedOrPending = false;
  let hasBlockingPolicyRejected = false;
  let hasBlockingPolicyPending = false;

  for (const evalItem of policiesPayload.value ?? []) {
    const cfg = (evalItem.configuration && typeof evalItem.configuration === 'object')
      ? evalItem.configuration as Record<string, unknown>
      : null;
    if (!cfg || cfg.isEnabled === false || cfg.isDeleted === true) {
      continue;
    }
    const isBlocking = cfg.isBlocking !== false;
    const typeObj = (cfg.type && typeof cfg.type === 'object') ? cfg.type as Record<string, unknown> : null;
    const typeName = String(typeObj?.displayName ?? '').trim();
    const settingsObj = (cfg.settings && typeof cfg.settings === 'object') ? cfg.settings as Record<string, unknown> : null;
    // A status policy has no `displayName`; the status it waits for names it.
    const displayName = [settingsObj?.displayName, settingsObj?.defaultDisplayName, settingsObj?.statusName]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find(Boolean) || typeName || 'Policy';
    const evalStatus = String(evalItem.status ?? '').toLowerCase();
    const ctxObj = (evalItem.context && typeof evalItem.context === 'object') ? evalItem.context as Record<string, unknown> : null;
    const buildId = typeof ctxObj?.buildId === 'number' ? ctxObj.buildId : undefined;

    const lowerType = typeName.toLowerCase();
    // A status a review-compliance service posts (Microsoft's "Code Review
    // Compliance Policy") stays pending until the required reviews are in: it
    // is waiting for approval, not for CI, and nothing a fix pushes moves it.
    const isReviewStatusPolicy = lowerType === 'status'
      && /code\s*review/i.test(`${String(settingsObj?.statusGenre ?? '')} ${String(settingsObj?.statusName ?? '')} ${displayName}`);
    const isReviewerPolicy = lowerType.includes('reviewer') || lowerType.includes('presence') || isReviewStatusPolicy;
    const isCommentPolicy = lowerType.includes('comment');
    const isMergeStrategyPolicy = lowerType.includes('merge strategy');
    const isCiPolicy = !isReviewStatusPolicy && (lowerType === 'build' || lowerType === 'status' || lowerType.includes('check'));

    if (isBlocking && evalStatus !== 'approved' && evalStatus !== 'notapplicable') {
      if (isReviewerPolicy) {
        blockingReviewerRejectedOrPending = true;
      } else if (!isCommentPolicy && !isMergeStrategyPolicy) {
        if (evalStatus === 'rejected' || evalStatus === 'broken') {
          hasBlockingPolicyRejected = true;
        } else {
          hasBlockingPolicyPending = true;
        }
      }
    }

    if (isCiPolicy) {
      let state: 'passed' | 'failed' | 'pending' = 'pending';
      if (evalStatus === 'approved' || evalStatus === 'notapplicable') {
        state = 'passed';
      } else if (evalStatus === 'rejected' || evalStatus === 'broken') {
        state = 'failed';
      }
      checks.push({
        name: displayName,
        state,
        isBlocking,
        buildId,
        ...(buildId ? { detailsUrl: `${target.apiBaseUrl}/_build/results?buildId=${buildId}` } : {}),
      });
    }
  }

  const unresolvedThreads: PrReviewThreadItem[] = [];
  for (const thread of threadsPayload.value ?? []) {
    if (thread.isDeleted === true) {
      continue;
    }
    const status = String(thread.status ?? '').toLowerCase();
    // Only `active` and `pending` (or numeric 1 / 6) threads require attention; `fixed`, `closed`, `wontFix`, `byDesign` are resolved.
    if (status && !['active', 'pending', '1', '6'].includes(status)) {
      continue;
    }
    const comments = (Array.isArray(thread.comments) ? thread.comments : [])
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .filter((c) => c.isDeleted !== true && String(c.commentType ?? 'text').toLowerCase() === 'text');
    if (comments.length === 0) {
      continue;
    }
    const firstComment = comments[0];
    const lastComment = comments[comments.length - 1];
    const firstAuthorObj = (firstComment.author && typeof firstComment.author === 'object')
      ? firstComment.author as Record<string, unknown>
      : null;
    const lastAuthorObj = (lastComment.author && typeof lastComment.author === 'object')
      ? lastComment.author as Record<string, unknown>
      : null;
    const firstAuthor = String(firstAuthorObj?.displayName ?? '').trim();
    const lastAuthor = String(lastAuthorObj?.displayName ?? '').trim();
    const firstContent = String(firstComment.content ?? '');
    if (comments.length === 1 && isInformationalAdoThread(firstContent, firstAuthor)) {
      continue;
    }
    // If the PR author already replied last on an active thread and did not resolve it yet,
    // keep tracking it only if it's still active (agent may need to resolve or await human reply);
    // to prevent infinite self-reply loops, we include lastCommentId in the fingerprint!
    const ctx = (thread.threadContext && typeof thread.threadContext === 'object')
      ? thread.threadContext as Record<string, unknown>
      : null;
    const rightStart = (ctx?.rightFileStart && typeof ctx.rightFileStart === 'object')
      ? ctx.rightFileStart as Record<string, unknown>
      : null;
    const leftStart = (ctx?.leftFileStart && typeof ctx.leftFileStart === 'object')
      ? ctx.leftFileStart as Record<string, unknown>
      : null;
    const line = typeof rightStart?.line === 'number'
      ? rightStart.line
      : typeof leftStart?.line === 'number'
        ? leftStart.line
        : undefined;

    unresolvedThreads.push({
      id: String(thread.id ?? ''),
      filePath: typeof ctx?.filePath === 'string' ? ctx.filePath : undefined,
      line,
      author: lastAuthor || firstAuthor || undefined,
      updatedAt: typeof lastComment.lastUpdatedDate === 'string' ? lastComment.lastUpdatedDate : undefined,
      lastCommentId: lastComment.id !== undefined ? String(lastComment.id) : undefined,
      excerpt: stripHtmlAndWhitespace(String(lastComment.content ?? '')),
      ...(thread.id !== undefined ? { url: `${target.url}?discussionId=${encodeURIComponent(String(thread.id))}` } : {}),
      isBot: /copilot|agency|bot/i.test(firstAuthor),
    });
  }

  const reviewers = Array.isArray(pr.reviewers) ? pr.reviewers as Array<Record<string, unknown>> : [];
  const hasRejectingReviewer = reviewers.some((r) => typeof r.vote === 'number' && r.vote <= -5);
  const approvalSatisfied = !blockingReviewerRejectedOrPending && !hasRejectingReviewer;

  const blockingFailedChecks = checks.filter((c) => c.isBlocking && c.state === 'failed');
  const blockingPendingChecks = checks.filter((c) => c.isBlocking && c.state === 'pending');

  const canMergeNow = prState === 'open'
    && !isDraft
    && !hasConflicts
    && blockingFailedChecks.length === 0
    && blockingPendingChecks.length === 0
    && !hasBlockingPolicyRejected
    && !hasBlockingPolicyPending
    && unresolvedThreads.length === 0
    && approvalSatisfied;

  return {
    target,
    title: typeof pr.title === 'string' ? pr.title : undefined,
    prState,
    isDraft,
    headSha,
    sourceBranch: typeof pr.sourceRefName === 'string' ? pr.sourceRefName.replace(/^refs\/heads\//, '') : undefined,
    targetBranch: typeof pr.targetRefName === 'string' ? pr.targetRefName.replace(/^refs\/heads\//, '') : undefined,
    hasConflicts,
    mergeStatusDetail: mergeStatus || undefined,
    checks,
    unresolvedThreads,
    reviewers: readAdoReviewers(reviewers),
    approvalSatisfied,
    approvalDetail: hasRejectingReviewer
      ? 'reviewer_rejected'
      : blockingReviewerRejectedOrPending
        ? 'reviewers_required'
        : 'approved',
    autoMergeEnabled,
    canMergeNow,
    ...(prState === 'merged' && typeof lastMergeCommit?.commitId === 'string' ? { mergeCommitSha: lastMergeCommit.commitId } : {}),
    adoMeta: {
      projectId,
      repoId,
      createdById,
      lastMergeSourceCommitId: headSha ?? undefined,
    },
  };
}

export async function inspectPullRequest(
  prUrl: string,
  options: { cwd?: string; deps?: PrInspectorDeps } = {},
): Promise<PrInspectionSnapshot> {
  const target = parsePullRequestTargetUrl(prUrl);
  if (!target) {
    throw new Error(`Unsupported pull request URL: ${prUrl}`);
  }
  if (target.platform === 'github') {
    return inspectGitHubPr(target, options);
  }
  return inspectAdoPr(target, options);
}

/**
 * Enables native auto-merge / auto-complete or merges directly when all requirements are satisfied.
 */
export async function triggerPrAutoMerge(
  snapshot: PrInspectionSnapshot,
  options: { cwd?: string; deps?: PrInspectorDeps } = {},
): Promise<{ enabled: boolean; merged: boolean; detail: string }> {
  const runCli = options.deps?.runCli ?? defaultRunCli;
  if (snapshot.target.platform === 'github') {
    const settings = snapshot.githubMerge;
    // Without auto-merge the drive merges the PR itself once GitHub lets it.
    if (!snapshot.canMergeNow && settings?.autoMergeAllowed === false) {
      return {
        enabled: false,
        merged: false,
        detail: 'The repository does not allow auto-merge; the PR is merged once it is approved and mergeable.',
      };
    }
    // Squash when the repository allows it; with unknown settings, a merge commit if squash is refused.
    // Not running interactively, `gh pr merge` needs a method.
    const methods: GitHubMergeMethod[] = settings?.methods.length ? settings.methods.slice(0, 1) : ['squash', 'merge'];
    let firstError: unknown;
    for (const method of methods) {
      try {
        await runCli('gh', [
          'pr',
          'merge',
          snapshot.target.url,
          `--${method}`,
          '--delete-branch',
          ...(snapshot.canMergeNow ? [] : ['--auto']),
        ], options.cwd);
        return {
          enabled: true,
          merged: snapshot.canMergeNow,
          detail: snapshot.canMergeNow ? `Merged via gh pr merge --${method}` : `Enabled GitHub auto-merge (--auto --${method})`,
        };
      } catch (error) {
        firstError ??= error;
      }
    }
    throw firstError;
  }

  // Azure DevOps: use `az repos pr update --auto-complete true --squash true --delete-source-branch true`
  // which both enables auto-complete and immediately completes if all branch policies are already satisfied.
  const adoTarget = snapshot.target;
  const args = [
    'repos',
    'pr',
    'update',
    '--id',
    String(adoTarget.number),
    '--org',
    `https://dev.azure.com/${adoTarget.organization}`,
    '--auto-complete',
    'true',
    '--squash',
    'true',
    '--delete-source-branch',
    'true',
    '-o',
    'json',
    '--only-show-errors',
  ];
  try {
    await runCli('az', args, options.cwd);
    return {
      enabled: true,
      merged: false,
      detail: 'Enabled Azure DevOps auto-complete (--squash --delete-source-branch)',
    };
  } catch {
    // Some repositories disallow squash; retry auto-complete without forcing merge strategy.
    await runCli(
      'az',
      [
        'repos',
        'pr',
        'update',
        '--id',
        String(adoTarget.number),
        '--org',
        `https://dev.azure.com/${adoTarget.organization}`,
        '--auto-complete',
        'true',
        '-o',
        'json',
        '--only-show-errors',
      ],
      options.cwd,
    );
    return {
      enabled: true,
      merged: false,
      detail: 'Enabled Azure DevOps auto-complete',
    };
  }
}

export function buildSummaryFromSnapshot(snapshot: PrInspectionSnapshot, detail?: string): PrAutoDriveSummary {
  const blockingChecks = snapshot.checks.filter((c) => c.isBlocking);
  const effectiveChecks = blockingChecks.length > 0 ? blockingChecks : snapshot.checks;
  const failed = effectiveChecks.filter((c) => c.state === 'failed');
  const pending = effectiveChecks.filter((c) => c.state === 'pending');
  const passed = effectiveChecks.filter((c) => c.state === 'passed');

  return {
    prState: snapshot.prState,
    isDraft: snapshot.isDraft,
    hasConflicts: snapshot.hasConflicts,
    ciPending: pending.length,
    ciFailed: failed.length,
    ciPassed: passed.length,
    unresolvedComments: snapshot.unresolvedThreads.length,
    approvalSatisfied: snapshot.approvalSatisfied,
    autoMergeEnabled: snapshot.autoMergeEnabled,
    failingChecks: failed.slice(0, MAX_CHECKS_IN_SUMMARY).map((c) => c.name),
    pendingChecks: pending.slice(0, MAX_CHECKS_IN_SUMMARY).map((c) => c.name),
    ...(snapshot.sourceBranch ? { sourceBranch: snapshot.sourceBranch } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Deterministic fingerprint of the current actionable blockers for a PR.
 * Only changes when a new head commit lands, a new check fails, a new comment arrives,
 * or conflict state changes — preventing redundant wakeups for the exact same state.
 */
export function computeBlockerFingerprint(
  snapshot: PrInspectionSnapshot,
  config: { fixCi: boolean; addressComments: boolean; resolveConflicts: boolean },
): string | null {
  const parts: string[] = [];

  if (config.resolveConflicts && snapshot.hasConflicts) {
    parts.push(`conflict:${snapshot.headSha ?? 'none'}`);
  }
  if (config.fixCi) {
    const failed = snapshot.checks
      .filter((c) => c.isBlocking && c.state === 'failed')
      .map((c) => `${c.name}:${c.buildId ?? c.detailsUrl ?? 'failed'}`)
      .sort();
    if (failed.length > 0) {
      parts.push(`ci:${snapshot.headSha ?? 'none'}:${failed.join(',')}`);
    }
  }
  if (config.addressComments && snapshot.unresolvedThreads.length > 0) {
    const threads = snapshot.unresolvedThreads
      .map((t) => `${t.id}:${t.lastCommentId ?? t.updatedAt ?? ''}`)
      .sort();
    parts.push(`comments:${threads.join(',')}`);
  }

  return parts.length > 0 ? parts.join('|') : null;
}

/** Who a background worker works for, so its prompt can say where not to touch and which skill to follow. */
export type PrDriveWorkerContext = {
  parentSessionId: string;
  parentTitle: string | null;
  parentPath: string;
  skillFile: string | null;
};

/** The opening every background-worker prompt shares: whose PR it is, where not to work, and the skill to follow. */
export function buildPrWorkerBrief(
  worker: PrDriveWorkerContext,
  pr: { url: string; title?: string | null; sourceBranch?: string; targetBranch?: string },
  skillName: string,
): string[] {
  return [
    `You are Codey's background worker for the session "${worker.parentTitle || worker.parentSessionId}" (session ${worker.parentSessionId}). The user keeps working there while you take care of this PR, so don't wait for them.`,
    `- PR: ${pr.url}${pr.title ? ` — ${pr.title}` : ''}`,
    ...(pr.sourceBranch ? [`- Source branch \`${pr.sourceBranch}\` → target branch \`${pr.targetBranch ?? 'main'}\``] : []),
    `- The session's working tree is \`${worker.parentPath}\`. Do not modify it: it may hold the user's uncommitted work. Use your own worktree.`,
    worker.skillFile
      ? `- Follow the ${skillName} skill: read ${worker.skillFile} before you start (once per conversation is enough).`
      : `- Follow the ${skillName} skill if this machine has it.`,
    '- Reply briefly, in the language of the session title or PR description.',
    '',
  ];
}

export function buildPrDriveWakeupPrompt(
  snapshot: PrInspectionSnapshot,
  config: { fixCi: boolean; addressComments: boolean; resolveConflicts: boolean; autoMerge: boolean },
  wakeupNumber: number,
  maxWakeups: number,
  worker?: PrDriveWorkerContext,
): string {
  const lines: string[] = [
    `<codey-pr-auto-drive pr="${snapshot.target.url}" platform="${snapshot.target.platform}" number="${snapshot.target.number}" round="${wakeupNumber}/${maxWakeups}">`,
    ...(worker
      ? buildPrWorkerBrief(worker, {
        url: snapshot.target.url,
        title: snapshot.title,
        sourceBranch: snapshot.sourceBranch,
        targetBranch: snapshot.targetBranch,
      }, CODEY_PR_SHEPHERD_SKILL)
      : []),
    `PR Auto-Drive detected actionable blockers on ${snapshot.target.platform === 'github' ? 'GitHub' : 'Azure DevOps'} PR #${snapshot.target.number} (${snapshot.target.url}):`,
    '',
  ];

  if (config.resolveConflicts && snapshot.hasConflicts) {
    lines.push(`### 1. Merge Conflicts`);
    lines.push(
      `- Source branch \`${snapshot.sourceBranch ?? '(current)'}\` has merge conflicts with target branch \`${snapshot.targetBranch ?? 'main'}\`.`,
    );
    lines.push('- Fetch the latest target branch, rebase or merge to resolve all conflicts cleanly, run affected tests, and push.');
    lines.push('');
  }

  const failedChecks = config.fixCi
    ? snapshot.checks.filter((c) => c.isBlocking && c.state === 'failed')
    : [];
  if (failedChecks.length > 0) {
    lines.push(`### Failing CI Checks (${failedChecks.length})`);
    for (const check of failedChecks.slice(0, MAX_CHECKS_IN_SUMMARY)) {
      const extra = check.buildId
        ? ` (buildId=${check.buildId})`
        : check.detailsUrl
          ? ` (${check.detailsUrl})`
          : '';
      lines.push(`- ${check.name}${extra}`);
    }
    lines.push('- Inspect the failing CI logs/errors, fix the root cause (or re-run if it is a verified transient infra flake), verify locally, and push.');
    lines.push('');
  }

  if (config.addressComments && snapshot.unresolvedThreads.length > 0) {
    lines.push(`### Active / Unresolved Review Comments (${snapshot.unresolvedThreads.length})`);
    for (const thread of snapshot.unresolvedThreads.slice(0, MAX_THREADS_IN_PROMPT)) {
      const loc = thread.filePath
        ? `${thread.filePath}${thread.line ? `:${thread.line}` : ''}`
        : 'general';
      const who = thread.author ? ` [${thread.author}]` : '';
      lines.push(`- Thread #${thread.id} (${loc})${who}: ${thread.excerpt}`);
    }
    if (snapshot.unresolvedThreads.length > MAX_THREADS_IN_PROMPT) {
      lines.push(`- ... and ${snapshot.unresolvedThreads.length - MAX_THREADS_IN_PROMPT} more unresolved threads.`);
    }
    lines.push('- Review each active thread carefully. Fix valid issues, push commits, and reply directly to each thread explaining the fix (or why a suggestion was intentionally declined). Resolve/mark fixed automated review threads and clearly fixed threads; if a human reviewer asks a design/product decision question, reply clearly and avoid force-resolving disputed human threads.');
    lines.push('');
  }

  lines.push('### Guardrails');
  lines.push('- Work on this PR\'s branch/worktree only. Keep changes focused on making this PR ready to merge.');
  lines.push('- Run relevant unit/lint checks before pushing.');
  if (config.autoMerge) {
    lines.push('- Once pushed, Codey\'s PR Auto-Drive monitor will continue watching CI and automatically enable auto-merge / complete the PR once all checks and required approvals pass.');
  }
  if (worker) {
    lines.push('- End your reply with one `<codey-pr-status state="pushed|waiting|needs_human">one-line summary</codey-pr-status>` line; `needs_human` pauses the drive and shows the summary to the user.');
  }
  lines.push('</codey-pr-auto-drive>');

  return lines.join('\n');
}

export function normalizePrPlatform(platform: PullRequestPlatform): PullRequestPlatform {
  return platform === 'ado' ? 'ado' : 'github';
}

export function buildLiveStatusFromSnapshot(
  snapshot: PrInspectionSnapshot,
  checkedAt = new Date().toISOString(),
): PullRequestLiveStatus {
  const summary = buildSummaryFromSnapshot(snapshot);
  return {
    state: summary.prState,
    isDraft: summary.isDraft,
    hasConflicts: summary.hasConflicts,
    ciPending: summary.ciPending,
    ciFailed: summary.ciFailed,
    ciPassed: summary.ciPassed,
    unresolvedComments: summary.unresolvedComments,
    approvalSatisfied: summary.approvalSatisfied,
    ...(snapshot.approvalDetail ? { approvalDetail: snapshot.approvalDetail } : {}),
    autoMergeEnabled: summary.autoMergeEnabled,
    ...(snapshot.mergeStatusDetail ? { mergeStatusDetail: snapshot.mergeStatusDetail } : {}),
    ...(summary.sourceBranch ? { sourceBranch: summary.sourceBranch } : {}),
    checkedAt,
  };
}

export function buildLiveStatusFromDriveSummary(
  summary: PrAutoDriveSummary,
  checkedAt?: string | null,
): PullRequestLiveStatus {
  return {
    state: summary.prState,
    isDraft: summary.isDraft,
    hasConflicts: summary.hasConflicts,
    ciPending: summary.ciPending,
    ciFailed: summary.ciFailed,
    ciPassed: summary.ciPassed,
    unresolvedComments: summary.unresolvedComments,
    approvalSatisfied: summary.approvalSatisfied,
    autoMergeEnabled: summary.autoMergeEnabled,
    ...(summary.sourceBranch ? { sourceBranch: summary.sourceBranch } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

type CachedPrStatusEntry = {
  status: PullRequestLiveStatus;
  title?: string;
  cachedAt: number;
};

const liveStatusCache = new Map<string, CachedPrStatusEntry>();
const inFlightStatusByUrl = new Map<string, Promise<{ status: PullRequestLiveStatus; title?: string } | null>>();

function canonicalizePrCacheKey(prUrl: string): string {
  const parsed = parsePullRequestTargetUrl(prUrl);
  return (parsed?.url ?? prUrl).trim().toLowerCase().replace(/\/+$/, '');
}

function getCacheTtlMs(state: PullRequestLiveStatus['state']): number {
  return state === 'merged' || state === 'closed'
    ? TERMINAL_STATUS_CACHE_TTL_MS
    : OPEN_STATUS_CACHE_TTL_MS;
}

export function recordPullRequestSnapshot(
  snapshot: PrInspectionSnapshot,
  checkedAt = new Date().toISOString(),
  nowMs = Date.now(),
): PullRequestLiveStatus {
  const status = buildLiveStatusFromSnapshot(snapshot, checkedAt);
  const key = canonicalizePrCacheKey(snapshot.target.url);
  if (liveStatusCache.size >= MAX_STATUS_CACHE_ENTRIES && !liveStatusCache.has(key)) {
    const oldestKey = liveStatusCache.keys().next().value;
    if (oldestKey !== undefined) {
      liveStatusCache.delete(oldestKey);
    }
  }
  liveStatusCache.set(key, {
    status,
    ...(snapshot.title ? { title: snapshot.title } : {}),
    cachedAt: nowMs,
  });
  return status;
}

export function getCachedPullRequestStatus(
  prUrl: string,
  options: { allowStale?: boolean; now?: number } = {},
): { status: PullRequestLiveStatus; title?: string; fresh: boolean } | null {
  const entry = liveStatusCache.get(canonicalizePrCacheKey(prUrl));
  if (!entry) {
    return null;
  }
  const nowMs = options.now ?? Date.now();
  const fresh = nowMs - entry.cachedAt < getCacheTtlMs(entry.status.state);
  if (!fresh && !options.allowStale) {
    return null;
  }
  return {
    status: entry.status,
    ...(entry.title ? { title: entry.title } : {}),
    fresh,
  };
}

export async function inspectPullRequestStatus(
  prUrl: string,
  options: {
    cwd?: string;
    forceRefresh?: boolean;
    timeoutMs?: number;
    deps?: PrInspectorDeps;
    now?: () => number;
  } = {},
): Promise<{ status: PullRequestLiveStatus; title?: string } | null> {
  const nowMs = (options.now ?? Date.now)();
  const cacheKey = canonicalizePrCacheKey(prUrl);
  const cached = getCachedPullRequestStatus(prUrl, { allowStale: true, now: nowMs });
  if (!options.forceRefresh && cached?.fresh) {
    return { status: cached.status, ...(cached.title ? { title: cached.title } : {}) };
  }

  const useSharedInFlight = !options.deps && !options.forceRefresh;
  if (useSharedInFlight) {
    const existing = inFlightStatusByUrl.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_LIVE_STATUS_TIMEOUT_MS;
  const run = (async (): Promise<{ status: PullRequestLiveStatus; title?: string } | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapshot = await Promise.race([
        inspectPullRequest(prUrl, { cwd: options.cwd, deps: options.deps }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('PR status inspection timed out')), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const checkedAt = new Date((options.now ?? Date.now)()).toISOString();
      const status = recordPullRequestSnapshot(snapshot, checkedAt, (options.now ?? Date.now)());
      return {
        status,
        ...(snapshot.title ? { title: snapshot.title } : {}),
      };
    } catch {
      return cached
        ? { status: cached.status, ...(cached.title ? { title: cached.title } : {}) }
        : null;
    } finally {
      clearTimeout(timer);
    }
  })();

  if (useSharedInFlight) {
    inFlightStatusByUrl.set(cacheKey, run);
    void run.finally(() => {
      if (inFlightStatusByUrl.get(cacheKey) === run) {
        inFlightStatusByUrl.delete(cacheKey);
      }
    });
  }

  return run;
}

const MAX_DETAIL_CHECKS = 200;
const MAX_DETAIL_THREADS = 100;

/**
 * What a PR waits for, item by item: its checks, open threads and reviewers.
 * Used by the provider routes for the session's delivery board, which shows
 * counts from the live status and reads this when a step is opened.
 */
export async function describePullRequest(
  prUrl: string,
  options: { cwd?: string; deps?: PrInspectorDeps; now?: () => number } = {},
): Promise<PullRequestDetail> {
  const snapshot = await inspectPullRequest(prUrl, { cwd: options.cwd, deps: options.deps });
  const nowMs = (options.now ?? Date.now)();
  const status = recordPullRequestSnapshot(snapshot, new Date(nowMs).toISOString(), nowMs);
  const rank = { failed: 0, pending: 1, passed: 2 } as const;
  return {
    url: snapshot.target.url,
    ...(snapshot.title ? { title: snapshot.title } : {}),
    status,
    ...(snapshot.sourceBranch ? { sourceBranch: snapshot.sourceBranch } : {}),
    ...(snapshot.targetBranch ? { targetBranch: snapshot.targetBranch } : {}),
    ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
    canMergeNow: snapshot.canMergeNow,
    checks: [...snapshot.checks]
      .sort((a, b) => rank[a.state] - rank[b.state] || Number(b.isBlocking) - Number(a.isBlocking))
      .slice(0, MAX_DETAIL_CHECKS)
      .map(({ name, state, isBlocking, detailsUrl }) => ({ name, state, isBlocking, ...(detailsUrl ? { url: detailsUrl } : {}) })),
    threads: snapshot.unresolvedThreads.slice(0, MAX_DETAIL_THREADS).map(({ id, filePath, line, author, updatedAt, excerpt, isBot, url }) => ({
      id,
      excerpt,
      ...(filePath ? { filePath } : {}),
      ...(line ? { line } : {}),
      ...(author ? { author } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(isBot ? { isBot: true } : {}),
      ...(url ? { url } : {}),
    })),
    reviewers: snapshot.reviewers ?? [],
  };
}

export function clearPrInspectorCaches(): void {
  liveStatusCache.clear();
  inFlightStatusByUrl.clear();
  cachedAdoToken = null;
  inFlightAdoToken = null;
}

