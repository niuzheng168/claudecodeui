import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { AppError, redactProjectMemoryText as redact } from '@/shared/index.js';

const execFileAsync = promisify(execFile);

const MAX_PATHS = 50;
const MAX_MATCHES = 20;
const MAX_SLICE_LINES = 120;
const MAX_SLICE_BYTES = 8 * 1024;
const MAX_LOG_COMMITS = 30;
const GIT_TIMEOUT_MS = 3000;
const MAX_GIT_BUFFER = 512 * 1024;

const REF_NAME = /^[A-Za-z0-9._/@^-]{1,200}$/;
const COMMIT_HASH = /^[a-f0-9]{7,40}$/;

const SENSITIVE_SEGMENT = /(?:^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|\.jks$|secret|credential|id_rsa|id_ed25519)/i;

function fail(message: string, statusCode = 400): never {
  throw new AppError(message, { code: 'CODE_PROBE_ERROR', statusCode });
}

function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/');
  if (normalized === '.git/config' || normalized.startsWith('.git/')) return true;
  return normalized.split('/').some(segment => SENSITIVE_SEGMENT.test(segment));
}

function sanitizeRelPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('Invalid relative path.');
  }
  const normalized = value.trim().replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized || normalized.startsWith('-') || normalized.split('/').some(part => part === '..' || part === '.')) {
    fail('Path traversal or invalid segment is not allowed.');
  }
  return normalized;
}

function sanitizeRef(value: unknown): string {
  if (typeof value !== 'string' || !REF_NAME.test(value) || value.startsWith('-') || value.includes('..') || value.includes('@{')) {
    fail('Invalid git ref.');
  }
  return value;
}

async function runGit(cwd: string, args: string[], allowNonZero = false): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
    return { stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
    if (err.killed) fail('Git probe timed out.', 504);
    if (allowNonZero && typeof err.code === 'number') {
      return { stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? ''), code: err.code };
    }
    fail('Git probe command failed.', 400);
  }
}

async function resolveRepoRoot(root: unknown): Promise<string> {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || root.length > 1024) {
    fail('Invalid repository root.');
  }
  const resolved = path.resolve(root.trim());
  const st = await lstat(resolved).catch(() => null);
  if (!st || !st.isDirectory()) fail('Repository root does not exist.', 404);
  const real = await realpath(resolved);
  const top = await runGit(real, ['rev-parse', '--is-inside-work-tree'], true);
  if (top.code !== 0 || top.stdout.trim() !== 'true') fail('Directory is not a git repository.', 400);
  return real;
}

async function resolveDefaultBranch(cwd: string): Promise<{ name: string; ref: string; commit: string; committedAt: string } | null> {
  const originHead = await runGit(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], true);
  const candidates: Array<{ name: string; ref: string }> = [];
  if (originHead.code === 0) {
    const full = originHead.stdout.trim();
    const short = full.replace(/^refs\/remotes\/origin\//, '');
    if (short) {
      candidates.push({ name: short, ref: full });
      candidates.push({ name: short, ref: `refs/heads/${short}` });
    }
  }
  for (const name of ['main', 'master']) {
    candidates.push({ name, ref: `refs/heads/${name}` });
    candidates.push({ name, ref: `refs/remotes/origin/${name}` });
  }
  const head = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], true);
  if (head.code === 0 && head.stdout.trim() && head.stdout.trim() !== 'HEAD') {
    const current = head.stdout.trim();
    candidates.push({ name: current, ref: `refs/heads/${current}` });
  }
  candidates.push({ name: 'HEAD', ref: 'HEAD' });

  for (const candidate of candidates) {
    const rev = await runGit(cwd, ['rev-parse', '--verify', `${candidate.ref}^{commit}`], true);
    if (rev.code === 0 && COMMIT_HASH.test(rev.stdout.trim())) {
      const commit = rev.stdout.trim();
      const info = await runGit(cwd, ['show', '-s', '--format=%cI', commit], true);
      return { name: candidate.name, ref: candidate.ref, commit, committedAt: info.stdout.trim() };
    }
  }
  return null;
}

async function resolveBranchRef(cwd: string, branch: string): Promise<{ ref: string; commit: string; committedAt: string } | null> {
  const clean = sanitizeRef(branch);
  const candidates = [
    `refs/heads/${clean}`,
    `refs/remotes/origin/${clean}`,
    clean,
  ];
  for (const candidate of candidates) {
    const rev = await runGit(cwd, ['rev-parse', '--verify', `${candidate}^{commit}`], true);
    if (rev.code === 0 && COMMIT_HASH.test(rev.stdout.trim())) {
      const commit = rev.stdout.trim();
      const info = await runGit(cwd, ['show', '-s', '--format=%cI', commit], true);
      return { ref: candidate, commit, committedAt: info.stdout.trim() };
    }
  }
  return null;
}

/**
 * Read-only, Git-ref-based code verification service for development/source nodes.
 * Always reads committed Git objects (defaulting to main/default branch unless a
 * memory explicitly specifies a feature branch), never mutates or depends on a
 * developer's dirty working tree, and blocks sensitive files and shell execution.
 */
export class CodeProbeService {
  async probe(value: unknown): Promise<Record<string, unknown>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Probe request must be an object.');
    const req = value as Record<string, unknown>;
    const op = req.op;
    if (typeof op !== 'string' || !['ref_status', 'stat_paths', 'grep', 'read_slice', 'git_log'].includes(op)) {
      fail('Unsupported code probe operation.');
    }
    const cwd = await resolveRepoRoot(req.root);

    if (op === 'ref_status') {
      const def = await resolveDefaultBranch(cwd);
      if (!def) fail('Repository has no commits.', 404);
      if (req.branch === undefined || req.branch === null || req.branch === '') {
        return {
          defaultBranch: def.name,
          ref: def.ref,
          branch: null,
          branchExists: true,
          mergedIntoDefault: false,
          commit: def.commit,
          committedAt: def.committedAt,
        };
      }
      if (typeof req.branch !== 'string') fail('Invalid branch name.');
      const target = await resolveBranchRef(cwd, req.branch);
      if (!target) {
        // Check if branch name appears in merge commits on default branch to distinguish merged vs abandoned
        const mergedLog = await runGit(cwd, ['log', def.ref, '--merges', '-n', '200', '--format=%s'], true);
        const escaped = req.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const mergedBySubject = mergedLog.code === 0 && new RegExp(`\\b${escaped}\\b`).test(mergedLog.stdout);
        return {
          defaultBranch: def.name,
          ref: null,
          branch: req.branch,
          branchExists: false,
          mergedIntoDefault: mergedBySubject,
          commit: null,
          committedAt: null,
        };
      }
      const ancestor = await runGit(cwd, ['merge-base', '--is-ancestor', target.commit, def.commit], true);
      return {
        defaultBranch: def.name,
        ref: target.ref,
        branch: req.branch,
        branchExists: true,
        mergedIntoDefault: ancestor.code === 0,
        commit: target.commit,
        committedAt: target.committedAt,
      };
    }

    const ref = req.ref ? sanitizeRef(req.ref) : (await resolveDefaultBranch(cwd))?.ref;
    if (!ref) fail('Unable to resolve git ref.', 404);
    const verify = await runGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], true);
    if (verify.code !== 0) fail('Git ref not found.', 404);
    const resolvedCommit = verify.stdout.trim();

    if (op === 'stat_paths') {
      if (!Array.isArray(req.paths) || req.paths.length === 0 || req.paths.length > MAX_PATHS) {
        fail(`paths must be a non-empty array of at most ${MAX_PATHS} entries.`);
      }
      const paths = req.paths.map(sanitizeRelPath);
      const results: Array<{ path: string; exists: boolean; type?: string; blocked?: boolean }> = [];
      const allowed = paths.filter(p => !isSensitivePath(p));
      const found = new Map<string, string>();
      if (allowed.length) {
        const ls = await runGit(cwd, ['ls-tree', '-z', resolvedCommit, '--', ...allowed], true);
        if (ls.code === 0 && ls.stdout) {
          for (const entry of ls.stdout.split('\0').filter(Boolean)) {
            const tab = entry.indexOf('\t');
            if (tab < 0) continue;
            const meta = entry.slice(0, tab).split(' ');
            const filePath = entry.slice(tab + 1);
            found.set(filePath, meta[1] ?? 'blob');
          }
        }
      }
      for (const p of paths) {
        if (isSensitivePath(p)) {
          results.push({ path: p, exists: false, blocked: true });
        } else if (found.has(p)) {
          results.push({ path: p, exists: true, type: found.get(p) });
        } else {
          results.push({ path: p, exists: false });
        }
      }
      return { commit: resolvedCommit, results };
    }

    if (op === 'grep') {
      if (typeof req.pattern !== 'string' || !req.pattern.trim() || req.pattern.length > 200) {
        fail('Invalid grep pattern.');
      }
      const maxMatches = req.maxMatches === undefined ? MAX_MATCHES : Number(req.maxMatches);
      if (!Number.isSafeInteger(maxMatches) || maxMatches < 1 || maxMatches > MAX_MATCHES) {
        fail(`maxMatches must be 1..${MAX_MATCHES}.`);
      }
      const args = ['grep', '-n', '-I', '-F', '--max-count', String(maxMatches), '-e', req.pattern, resolvedCommit];
      if (req.pathspec !== undefined) {
        const specs = Array.isArray(req.pathspec) ? req.pathspec.slice(0, 10).map(sanitizeRelPath) : [sanitizeRelPath(req.pathspec)];
        args.push('--', ...specs);
      }
      const res = await runGit(cwd, args, true);
      if (res.code !== 0 && res.code !== 1) fail('Git grep failed.', 400);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        if (!rawLine || matches.length >= maxMatches) continue;
        // Format: <commit>:<path>:<line>:<text>
        const first = rawLine.indexOf(':');
        if (first < 0) continue;
        const rest1 = rawLine.slice(first + 1);
        const second = rest1.indexOf(':');
        if (second < 0) continue;
        const filePath = rest1.slice(0, second);
        if (isSensitivePath(filePath)) continue;
        const rest2 = rest1.slice(second + 1);
        const third = rest2.indexOf(':');
        if (third < 0) continue;
        const line = Number(rest2.slice(0, third));
        const text = redact(rest2.slice(third + 1)).slice(0, 300);
        if (Number.isSafeInteger(line)) matches.push({ path: filePath, line, text });
      }
      return { commit: resolvedCommit, matches };
    }

    if (op === 'read_slice') {
      const rel = sanitizeRelPath(req.path);
      if (isSensitivePath(rel)) fail('Access to sensitive files is forbidden.', 403);
      const startLine = req.startLine === undefined ? 1 : Number(req.startLine);
      const endLine = req.endLine === undefined ? startLine + MAX_SLICE_LINES - 1 : Number(req.endLine);
      if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine) {
        fail('Invalid line range.');
      }
      const cappedEnd = Math.min(endLine, startLine + MAX_SLICE_LINES - 1);
      const shown = await runGit(cwd, ['show', `${resolvedCommit}:${rel}`], true);
      if (shown.code !== 0) fail('File not found at ref.', 404);
      if (shown.stdout.includes('\0')) fail('Binary files are not supported.', 400);
      const allLines = shown.stdout.split(/\r?\n/);
      const slice = allLines.slice(startLine - 1, cappedEnd).join('\n');
      const redacted = redact(slice);
      const buf = Buffer.from(redacted, 'utf8');
      const truncated = buf.length > MAX_SLICE_BYTES;
      const content = truncated ? buf.subarray(0, MAX_SLICE_BYTES).toString('utf8') : redacted;
      return {
        commit: resolvedCommit,
        path: rel,
        startLine,
        endLine: Math.min(cappedEnd, allLines.length),
        totalLines: allLines.length,
        truncated,
        content,
      };
    }

    // op === 'git_log'
    const limit = req.limit === undefined ? MAX_LOG_COMMITS : Number(req.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOG_COMMITS) {
      fail(`limit must be 1..${MAX_LOG_COMMITS}.`);
    }
    let range = resolvedCommit;
    if (req.sinceCommit !== undefined && req.sinceCommit !== null && req.sinceCommit !== '') {
      if (typeof req.sinceCommit !== 'string' || !COMMIT_HASH.test(req.sinceCommit)) fail('Invalid sinceCommit.');
      const checkSince = await runGit(cwd, ['rev-parse', '--verify', `${req.sinceCommit}^{commit}`], true);
      if (checkSince.code === 0) range = `${checkSince.stdout.trim()}..${resolvedCommit}`;
    }
    const args = ['log', range, '-n', String(limit), '--name-only', '--format=---COMMIT---%n%H%n%cI%n%s'];
    if (Array.isArray(req.paths) && req.paths.length > 0) {
      const specs = req.paths.slice(0, MAX_PATHS).map(sanitizeRelPath).filter(p => !isSensitivePath(p));
      if (specs.length) args.push('--', ...specs);
    }
    const logRes = await runGit(cwd, args, true);
    if (logRes.code !== 0) fail('Git log failed.', 400);
    const commits: Array<{ commit: string; date: string; subject: string; files: string[] }> = [];
    for (const block of logRes.stdout.split('---COMMIT---').slice(1)) {
      const lines = block.trim().split(/\r?\n/);
      if (lines.length < 3) continue;
      const [commit, date, subject, ...rest] = lines;
      const files = rest.filter(line => line.trim() && !isSensitivePath(line.trim())).slice(0, 50);
      commits.push({ commit, date, subject: redact(subject).slice(0, 200), files });
    }
    return { commit: resolvedCommit, commits };
  }
}
