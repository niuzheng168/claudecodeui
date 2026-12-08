import { randomBytes } from 'node:crypto';

import { AppError } from '@/shared/index.js';
import type { MaintenanceRunRecord, ProjectMemoryMaintenanceJob } from '@/shared/index.js';

import { ProjectMemoryService } from './project-memory.service.js';
import type { Memory, MemoryLifecycle } from './project-memory.service.js';

type InventoryEntry = Memory & { accessCount: number; lastAccessedAt: number | null; bodyBytes: number };
type ProbeClient = (path: string, body: unknown) => Promise<unknown>;

type MaintenanceOptions = {
  now?: () => number;
  activeSoftLimit?: number;
  ephemeralArchiveDays?: number;
  coldEvergreenDays?: number;
  obsoleteRetentionDays?: number;
  maxMutationsPerRun?: number;
  maxProbesPerRun?: number;
  oversizedTopicBytes?: number;
};

const EPHEMERAL_FILENAME = /(?:^|[-_])(?:release|pending|incident|remediation|findings|log|changelog|20\d{2}[-_]?\d{2}[-_]?\d{2})(?:[-_.]|$)/i;
const SERIES_RELEASE = /^([a-z0-9-]+?)-\d+\.\d+(?:\.\d+)?-release\.md$/i;
const PATH_ANCHOR = /`([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10})`/g;

export function inferLifecycle(entry: Memory): MemoryLifecycle {
  if (entry.lifecycle) return entry.lifecycle;
  if (entry.filename === 'core.md') return 'evergreen';
  if (EPHEMERAL_FILENAME.test(entry.filename)) return 'ephemeral';
  return 'evergreen';
}

export function extractPathAnchors(body: string): string[] {
  const paths = new Set<string>();
  for (const match of body.matchAll(PATH_ANCHOR)) {
    const candidate = match[1];
    if (!candidate || candidate.startsWith('http') || candidate.includes('..') || candidate.startsWith('/')) continue;
    paths.add(candidate);
    if (paths.size >= 10) break;
  }
  return [...paths];
}

/**
 * Main node's automated weekly & manual memory maintenance worker.
 * Runs a 4-phase pipeline: deterministic inventory/aging -> optional Git-ref code
 * verification via Portal -> bounded LLM consolidation/correction -> guarded atomic commit.
 */
export class MaintenanceJobsService {
  private busy = false;
  private readonly now: () => number;
  private readonly activeSoftLimit: number;
  private readonly ephemeralArchiveDays: number;
  private readonly coldEvergreenDays: number;
  private readonly obsoleteRetentionDays: number;
  private readonly maxMutationsPerRun: number;
  private readonly maxProbesPerRun: number;
  private readonly oversizedTopicBytes: number;

  constructor(
    private readonly store: ProjectMemoryService,
    private readonly request: ProbeClient,
    private readonly accountOwner?: () => string | undefined,
    options: MaintenanceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.activeSoftLimit = options.activeSoftLimit ?? 80;
    this.ephemeralArchiveDays = options.ephemeralArchiveDays ?? 30;
    this.coldEvergreenDays = options.coldEvergreenDays ?? 180;
    this.obsoleteRetentionDays = options.obsoleteRetentionDays ?? 90;
    this.maxMutationsPerRun = options.maxMutationsPerRun ?? 20;
    this.maxProbesPerRun = options.maxProbesPerRun ?? 40;
    this.oversizedTopicBytes = options.oversizedTopicBytes ?? 16 * 1024;
  }

  async enqueue(owner: string, project: string, value: unknown) {
    const body = (value ?? {}) as { jobId?: unknown; trigger?: unknown; deep?: unknown };
    const jobId = typeof body.jobId === 'string' && /^[a-f0-9]{64}$/.test(body.jobId)
      ? body.jobId
      : randomBytes(32).toString('hex');
    const trigger = body.trigger === 'manual' ? 'manual' : 'weekly';
    const deep = body.deep === true;
    const previous = await this.store.maintenanceJob(owner, project, jobId);
    if (!previous) {
      await this.store.maintenanceJob(owner, project, jobId, {
        jobId, owner, project, trigger, ...(deep ? { deep: true } : {}),
        status: 'queued', nextAt: this.now(), attempts: 0,
      });
    }
    return { jobId, status: previous?.status ?? 'queued', contract: 3 };
  }

  async status(owner: string, project: string, id: string) {
    const job = await this.store.maintenanceJob(owner, project, id);
    if (!job) throw new AppError('No such maintenance job.', { statusCode: 404 });
    return { jobId: id, status: job.status, runId: job.runId ?? null, lastError: job.lastError ?? null, attempts: job.attempts };
  }

  async tick() {
    if (this.busy) return;
    const owner = this.accountOwner?.();
    if (this.accountOwner && !owner) return;
    this.busy = true;
    try {
      const selected = new Map<string, ProjectMemoryMaintenanceJob>();
      for (const job of (await this.store.pendingMaintenanceJobs(owner)).sort((a, b) => a.nextAt - b.nextAt)) {
        if (!selected.has(`${job.owner}/${job.project}`)) selected.set(`${job.owner}/${job.project}`, job);
      }
      for (const job of [...selected.values()].slice(0, 2)) {
        await this.process(job);
      }
    } finally {
      this.busy = false;
    }
  }

  async runNow(owner: string, project: string, options: { jobId?: string; trigger?: 'weekly' | 'manual'; deep?: boolean } = {}): Promise<MaintenanceRunRecord> {
    const job: ProjectMemoryMaintenanceJob = {
      jobId: options.jobId ?? randomBytes(32).toString('hex'),
      owner,
      project,
      trigger: options.trigger ?? 'manual',
      ...(options.deep ? { deep: true } : {}),
      status: 'working',
      nextAt: this.now(),
      attempts: 1,
    };
    return this.execute(job);
  }

  private async process(job: ProjectMemoryMaintenanceJob) {
    try {
      job.status = 'working';
      job.attempts += 1;
      await this.store.maintenanceJob(job.owner, job.project, job.jobId, job);
      const run = await this.execute(job);
      job.status = 'done';
      job.runId = run.runId;
      delete job.lastError;
      job.nextAt = this.now() + 5000;
    } catch (error) {
      const status = (error as { status?: number; statusCode?: number }).status ?? (error as AppError).statusCode;
      job.status = status === 404 || job.attempts >= 5 ? 'failed' : 'retrying';
      job.lastError = status === 404 ? 'project_unavailable' : 'retry_pending';
      job.nextAt = this.now() + Math.min(1800_000, 10_000 * 2 ** Math.min(job.attempts, 8));
    }
    try { await this.store.maintenanceJob(job.owner, job.project, job.jobId, job); }
    catch (error) { if ((error as AppError).statusCode !== 404) throw error; }
  }

  private async execute(job: ProjectMemoryMaintenanceJob): Promise<MaintenanceRunRecord> {
    const startedAt = this.now();
    const runId = `maint-${randomBytes(8).toString('hex')}`;
    const inventory = await this.store.maintenanceInventory(job.owner, job.project);
    const active = inventory.entries.filter(e => e.state === 'adopted' && !e.archived);
    const operations: Parameters<ProjectMemoryService['applyMaintenance']>[2]['operations'] = [];
    const verifiedIds: Array<{ id: string; commit: string }> = [];
    const plannedIds = new Set<string>();

    let probeCount = 0;
    let codeNodeId: string | null = null;
    let defaultBranch: string | null = null;
    let defaultCommit: string | null = null;
    let codeOffline = false;

    const callProbe = async (payload: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (codeOffline || probeCount >= this.maxProbesPerRun) return null;
      probeCount += 1;
      try {
        const res = await this.request(`/api/v1/memory/maintenance-jobs/${job.jobId}/code-probe`, payload) as Record<string, unknown>;
        if (typeof res?.codeNodeId === 'string') codeNodeId = res.codeNodeId;
        return res;
      } catch (error) {
        const status = (error as { status?: number; statusCode?: number }).status ?? (error as AppError).statusCode;
        if (status === 503 || status === 404 || status === 501) {
          codeOffline = true;
          return null;
        }
        return null;
      }
    };

    // --- Phase 2: Git-ref code verification (default branch + explicit feature branches) ---
    const refStatus = await callProbe({ op: 'ref_status' });
    if (refStatus && typeof refStatus.commit === 'string') {
      defaultBranch = typeof refStatus.defaultBranch === 'string' ? refStatus.defaultBranch : 'main';
      defaultCommit = refStatus.commit;

      // 2a. Check entries explicitly scoped to a feature branch
      const branchEntries = active.filter(e => Boolean(e.branch));
      const branchCache = new Map<string, Record<string, unknown> | null>();
      for (const entry of branchEntries) {
        const branch = entry.branch!;
        if (!branchCache.has(branch)) {
          branchCache.set(branch, await callProbe({ op: 'ref_status', branch }));
        }
        const status = branchCache.get(branch);
        if (!status) continue;
        if (status.mergedIntoDefault === true) {
          if (entry.mode === 'auto') {
            operations.push({
              action: 'promote_branch',
              id: entry.id,
              expectedVersion: entry.version,
              verifiedCommit: defaultCommit,
              reason: `分支 ${branch} 已合入 ${defaultBranch}，自动升级为主干记忆`,
              evidence: { branch, defaultBranch, commit: defaultCommit },
            });
            plannedIds.add(entry.id);
          } else {
            operations.push({
              action: 'flag_stale',
              id: entry.id,
              warning: {
                reason: `分支 ${branch} 已合入 ${defaultBranch}，建议移除分支标记并复核内容`,
                commit: defaultCommit,
                detectedAt: startedAt,
              },
              reason: `手动记忆所属分支 ${branch} 已合入 ${defaultBranch}`,
              evidence: { branch, defaultBranch, commit: defaultCommit },
            });
            plannedIds.add(entry.id);
          }
        } else if (status.branchExists === false) {
          const ageMs = startedAt - entry.updatedAt;
          if (ageMs >= 14 * 86400_000 || job.trigger === 'manual') {
            if (entry.mode === 'auto') {
              operations.push({
                action: 'archive',
                id: entry.id,
                expectedVersion: entry.version,
                archivedReason: 'branch_deleted_unmerged',
                reason: `分支 ${branch} 未合入 ${defaultBranch} 且已删除`,
                evidence: { branch, defaultBranch },
              });
              plannedIds.add(entry.id);
            } else {
              operations.push({
                action: 'flag_stale',
                id: entry.id,
                warning: {
                  reason: `分支 ${branch} 未合入 ${defaultBranch} 且已不存在，请确认是否保留`,
                  detectedAt: startedAt,
                },
                reason: `手动记忆所属分支 ${branch} 已不存在`,
                evidence: { branch, defaultBranch },
              });
              plannedIds.add(entry.id);
            }
          }
        }
      }

      // 2b. Verify file path anchors on default branch (or entry's own existing branch)
      const defaultAnchorEntries: Array<{ entry: InventoryEntry; anchors: string[] }> = [];
      for (const entry of active) {
        if (plannedIds.has(entry.id) || entry.filename === 'core.md') continue;
        if (entry.branch) continue; // Feature-branch anchor verification only against its own branch below
        if (entry.lastVerifiedCommit === defaultCommit) continue;
        const anchors = extractPathAnchors(entry.body);
        if (anchors.length) defaultAnchorEntries.push({ entry, anchors });
      }

      const uniqueDefaultPaths = [...new Set(defaultAnchorEntries.flatMap(item => item.anchors))].slice(0, 50);
      const pathExists = new Map<string, boolean>();
      if (uniqueDefaultPaths.length) {
        const statRes = await callProbe({ op: 'stat_paths', ref: refStatus.ref ?? defaultBranch, paths: uniqueDefaultPaths });
        if (statRes && Array.isArray(statRes.results)) {
          for (const item of statRes.results as Array<{ path: string; exists: boolean; blocked?: boolean }>) {
            if (!item.blocked) pathExists.set(item.path, item.exists);
          }
        }
      }

      const driftedCandidates: Array<{ entry: InventoryEntry; missingPaths: string[]; existingPaths: string[]; snippet?: string }> = [];
      for (const { entry, anchors } of defaultAnchorEntries) {
        const checked = anchors.filter(p => pathExists.has(p));
        if (!checked.length) continue;
        const missing = checked.filter(p => !pathExists.get(p));
        const existing = checked.filter(p => pathExists.get(p));
        if (missing.length === checked.length) {
          // Every referenced file path is gone from default branch
          if (entry.mode === 'auto') {
            operations.push({
              action: 'archive',
              id: entry.id,
              expectedVersion: entry.version,
              archivedReason: 'obsolete',
              reason: `引用的代码路径在 ${defaultBranch} 中均已不存在：${missing.join(', ')}`,
              evidence: { defaultBranch, commit: defaultCommit, missingPaths: missing },
            });
            plannedIds.add(entry.id);
          } else {
            operations.push({
              action: 'flag_stale',
              id: entry.id,
              warning: {
                reason: `引用的代码路径在 ${defaultBranch} 中已不存在：${missing.join(', ')}`,
                evidence: missing.join(', '),
                commit: defaultCommit,
                detectedAt: startedAt,
              },
              reason: `手动记忆引用的代码路径已不存在`,
              evidence: { defaultBranch, commit: defaultCommit, missingPaths: missing },
            });
            plannedIds.add(entry.id);
          }
        } else if (missing.length > 0) {
          driftedCandidates.push({ entry, missingPaths: missing, existingPaths: existing });
        } else {
          verifiedIds.push({ id: entry.id, commit: defaultCommit });
        }
      }

      // 2c. For partially drifted entries (some paths missing, some still exist):
      // auto -> ask LLM to correct based on evidence; manual -> flag_stale only.
      for (const candidate of driftedCandidates.slice(0, 5)) {
        if (candidate.entry.mode !== 'auto') {
          operations.push({
            action: 'flag_stale',
            id: candidate.entry.id,
            warning: {
              reason: `部分引用路径在 ${defaultBranch} 中已移除：${candidate.missingPaths.join(', ')}`,
              evidence: `missing: ${candidate.missingPaths.join(', ')}`,
              commit: defaultCommit,
              detectedAt: startedAt,
            },
            reason: '手动记忆部分引用路径已移除',
            evidence: { defaultBranch, commit: defaultCommit, missingPaths: candidate.missingPaths },
          });
          plannedIds.add(candidate.entry.id);
          continue;
        }
        const slice = candidate.existingPaths[0]
          ? await callProbe({ op: 'read_slice', ref: refStatus.ref ?? defaultBranch, path: candidate.existingPaths[0], startLine: 1, endLine: 80 })
          : null;
        try {
          const corrected = await this.store.runMaintenanceModel(
            `你是项目记忆纠错助手。仅基于给出的代码核验证据修订一条 auto 记忆：删除已不存在的路径说明，保留仍有效的内容。不得编造证据之外的事实，不得保存凭据。返回 JSON {"action":"correct"|"archive"|"keep","body":"...","reason":"..."}。`,
            {
              entry: { id: candidate.entry.id, filename: candidate.entry.filename, title: candidate.entry.title, body: candidate.entry.body.slice(0, 8000) },
              evidence: {
                defaultBranch,
                commit: defaultCommit,
                missingPaths: candidate.missingPaths,
                existingPaths: candidate.existingPaths,
                codeSlice: slice && typeof slice.content === 'string' ? slice.content.slice(0, 4000) : null,
              },
            },
          ) as { action?: string; body?: string; reason?: string };
          if (corrected?.action === 'correct' && typeof corrected.body === 'string' && corrected.body.trim()) {
            operations.push({
              action: 'correct',
              id: candidate.entry.id,
              expectedVersion: candidate.entry.version,
              body: corrected.body,
              verifiedCommit: defaultCommit,
              reason: corrected.reason || `基于 ${defaultBranch} 代码核验自动修正`,
              evidence: { defaultBranch, commit: defaultCommit, missingPaths: candidate.missingPaths },
            });
            plannedIds.add(candidate.entry.id);
          } else if (corrected?.action === 'archive') {
            operations.push({
              action: 'archive',
              id: candidate.entry.id,
              expectedVersion: candidate.entry.version,
              archivedReason: 'obsolete',
              reason: corrected.reason || `基于 ${defaultBranch} 代码核验判定已过时`,
              evidence: { defaultBranch, commit: defaultCommit, missingPaths: candidate.missingPaths },
            });
            plannedIds.add(candidate.entry.id);
          }
        } catch {
          // Model unavailable; keep entry untouched and retry next cycle.
        }
      }
    }

    // --- Phase 1 & 3: Deterministic Tiered Aging, Rollup, and Compaction (auto entries only) ---
    const autoActive = active.filter(e => e.mode === 'auto' && e.filename !== 'core.md' && !plannedIds.has(e.id));

    // 1a. Same-series release notes rollup: keep latest 3 active, rollup older ones into a compact digest.
    const releaseGroups = new Map<string, InventoryEntry[]>();
    for (const entry of autoActive) {
      const m = SERIES_RELEASE.exec(entry.filename);
      if (m) {
        const prefix = m[1].toLowerCase();
        const list = releaseGroups.get(prefix) ?? [];
        list.push(entry);
        releaseGroups.set(prefix, list);
      }
    }
    for (const [prefix, group] of releaseGroups) {
      if (group.length <= 5) continue;
      const sorted = [...group].sort((a, b) => b.updatedAt - a.updatedAt);
      const toRollup = sorted.slice(3);
      const digestLines = toRollup.map(e => {
        const firstLine = e.body.split(/\r?\n/).find(l => l.trim() && !l.startsWith('#'))?.trim().slice(0, 180) ?? '';
        return `- **${e.title || e.filename}** (${new Date(e.updatedAt).toISOString().slice(0, 10)}): ${firstLine}`;
      });
      const digestBody = `# ${prefix} 历史发布记录汇总\n\n以下较早版本的发布记录已自动折叠归档：\n\n${digestLines.join('\n')}`;
      const quarter = `${new Date(startedAt).getUTCFullYear()}-q${Math.floor(new Date(startedAt).getUTCMonth() / 3) + 1}`;
      operations.push({
        action: 'create',
        filename: `${prefix}-releases-${quarter}-rollup.md`,
        kind: 'fact',
        title: `${prefix} 历史发布汇总 (${quarter})`,
        body: digestBody,
        lifecycle: 'rollup',
        reason: `折叠 ${toRollup.length} 条较早的 ${prefix} 发布记录`,
        evidence: { series: prefix, count: toRollup.length },
      });
      for (const old of toRollup) {
        operations.push({
          action: 'rollup',
          id: old.id,
          expectedVersion: old.version,
          archivedReason: 'rolled_up',
          reason: `已折叠至 ${prefix}-releases-${quarter}-rollup.md`,
          evidence: { series: prefix },
        });
        plannedIds.add(old.id);
      }
    }

    // 1b. Independent stale ephemeral auto topics (> 30d old & no recent access) -> cold archive
    const ephemeralCutoff = startedAt - this.ephemeralArchiveDays * 86400_000;
    for (const entry of autoActive) {
      if (plannedIds.has(entry.id)) continue;
      if (inferLifecycle(entry) !== 'ephemeral') continue;
      const lastTouch = Math.max(entry.updatedAt, entry.lastAccessedAt ?? 0);
      if (lastTouch <= ephemeralCutoff) {
        operations.push({
          action: 'archive',
          id: entry.id,
          expectedVersion: entry.version,
          archivedReason: 'stale_ephemeral',
          reason: `时效性记忆超过 ${this.ephemeralArchiveDays} 天未更新且无检索命中，自动冷归档`,
          evidence: { updatedAt: entry.updatedAt, lastAccessedAt: entry.lastAccessedAt, accessCount: entry.accessCount },
        });
        plannedIds.add(entry.id);
      }
    }

    // 1c. Cold evergreen auto topics: ONLY when total active topics exceed activeSoftLimit (default 80)
    // and entry has 0 reads for >= 180 days and is not referenced by core.md.
    const remainingActiveCount = active.length - operations.filter(o => o.action === 'archive' || o.action === 'rollup' || o.action === 'merge').length;
    if (remainingActiveCount > this.activeSoftLimit) {
      const coreBody = active.find(e => e.filename === 'core.md')?.body ?? '';
      const coldCutoff = startedAt - this.coldEvergreenDays * 86400_000;
      const coldCandidates = autoActive
        .filter(e => !plannedIds.has(e.id)
          && inferLifecycle(e) === 'evergreen'
          && e.accessCount === 0
          && e.updatedAt <= coldCutoff
          && !coreBody.includes(e.filename)
          && !coreBody.includes(e.id))
        .sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = remainingActiveCount - this.activeSoftLimit;
      for (const entry of coldCandidates.slice(0, excess)) {
        operations.push({
          action: 'archive',
          id: entry.id,
          expectedVersion: entry.version,
          archivedReason: 'cold_evergreen',
          reason: `活跃主题数超过 ${this.activeSoftLimit}，且该条目连续 ${this.coldEvergreenDays} 天零检索命中，移入冷归档（可随时检索唤醒）`,
          evidence: { updatedAt: entry.updatedAt, accessCount: entry.accessCount, activeSoftLimit: this.activeSoftLimit },
        });
        plannedIds.add(entry.id);
      }
    }

    // 1d. Oversized auto topics (> 16 KiB) -> LLM compact
    const oversized = autoActive.filter(e => !plannedIds.has(e.id) && e.bodyBytes > this.oversizedTopicBytes).slice(0, 2);
    for (const entry of oversized) {
      try {
        const compacted = await this.store.runMaintenanceModel(
          `压缩这条过长的项目记忆，去掉过程性废话和重复段落，只保留明确结论、约束条件、文件路径与关键原因。不得编造新事实，不得保存凭据。返回 JSON {"body":"压缩后的 Markdown"}。`,
          { filename: entry.filename, title: entry.title, body: entry.body.slice(0, 18000) },
        ) as { body?: string };
        if (typeof compacted?.body === 'string' && compacted.body.trim() && Buffer.byteLength(compacted.body) < entry.bodyBytes) {
          operations.push({
            action: 'compact',
            id: entry.id,
            expectedVersion: entry.version,
            body: compacted.body,
            reason: `主题超过 ${Math.round(this.oversizedTopicBytes / 1024)} KiB，自动提炼压缩`,
            evidence: { beforeBytes: entry.bodyBytes, afterBytes: Buffer.byteLength(compacted.body) },
          });
          plannedIds.add(entry.id);
        }
      } catch {
        // Model unavailable; skip compaction this run.
      }
    }

    return this.store.applyMaintenance(job.owner, job.project, {
      runId,
      trigger: job.trigger,
      expectedRevision: inventory.revision,
      deep: job.deep,
      maxMutations: this.maxMutationsPerRun,
      obsoleteRetentionDays: this.obsoleteRetentionDays,
      codeNodeId,
      defaultBranch,
      verifiedCommit: defaultCommit,
      probed: probeCount,
      startedAt,
      operations,
      verifiedIds,
    });
  }
}
