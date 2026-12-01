import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type {
  ArchiveFileEntry,
  ArchiveManifest,
  ArchiveResult,
  ArchiveServiceOptions,
  ArchiveStatus,
  PruneReport,
  RestoreResult,
} from './archive.types.js';
import { SESSION_ID_RE } from './archive.types.js';
import { packTar, unpackTar, type TarEntry } from './tar-codec.js';

/** 打包时排除的目录名（依赖目录、版本库、各类缓存）。 */
const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.cache',
  '__pycache__',
  '.pytest_cache',
  '.npm-cache',
  '.venv',
  'venv',
]);

const DEFAULT_MAX_ARCHIVE_BYTES = 200 * 1024 * 1024; // 200 MiB
const DEFAULT_RETAINED_GENERATIONS = 10;

interface CollectedFile {
  absPath: string;
  relPath: string;
  namespace: ArchiveFileEntry['namespace'];
  size: number;
}

/**
 * 工作区存档服务（M2.6）。
 *
 * - archive：打包 /workspace/<sid> + /root/.dsh 会话状态（jsonl 等），tar(ustar)+zstd；
 *   排除 node_modules/.git/缓存；超 maxArchiveBytes 降级为仅打 out/；产出 generation/manifest/checksum。
 * - restore：取最新完整代（不完整代跳过）；先验清单 HMAC 摘要再验载荷 checksum；
 *   先写暂存目录、双向核对条目与尺寸，全部完整后原子替换目标工作区；中途失败不触碰目标，再回退上一完整代。
 * - listGenerations：失败不阻塞 turn，仅置 archiveStatus=failing。
 * - 本服务不直接对外暴露 HTTP；端点见 archive.controller.ts，桥侧异步钩子见 engine-bridge。
 */
export class WorkspaceArchiveService {
  private readonly options: Required<
    Omit<ArchiveServiceOptions, 'clock' | 'logger' | 'manifestSecret' | 'sessionAliasResolver'>
  > &
    Pick<ArchiveServiceOptions, 'clock' | 'logger' | 'manifestSecret' | 'sessionAliasResolver'>;
  private readonly statuses = new Map<string, ArchiveStatus>();
  /** per-session 串行锁：archive/restore 同一 sessionId 排队执行，避免交错写工作区（IMP-11）。 */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: ArchiveServiceOptions) {
    this.options = {
      workspaceRoot: options.workspaceRoot,
      stateRoot: options.stateRoot,
      store: options.store,
      maxArchiveBytes: options.maxArchiveBytes > 0 ? options.maxArchiveBytes : DEFAULT_MAX_ARCHIVE_BYTES,
      retainedGenerations:
        options.retainedGenerations > 0 ? options.retainedGenerations : DEFAULT_RETAINED_GENERATIONS,
      clock: options.clock,
      logger: options.logger,
      manifestSecret: options.manifestSecret,
      sessionAliasResolver: options.sessionAliasResolver,
    };
  }

  /**
   * 归档读路径键解析：平台 sid 命中适配器 registry 时映射到桥会话 id 再读存储；
   * 未命中回退原 sid。写路径（uploadArtifact）保持桥会话 id 原名，不改冻结口径。
   */
  private resolveStoreSid(sessionId: string): string {
    const alias = this.options.sessionAliasResolver?.(sessionId);
    return alias && alias !== '' ? alias : sessionId;
  }

  getStatus(sessionId: string): ArchiveStatus {
    return this.statuses.get(sessionId) ?? 'idle';
  }

  // --------------------------------------------------------------- archive

  async archive(sessionId: string): Promise<ArchiveResult> {
    this.assertSessionId(sessionId);
    return this.withLock(sessionId, () => this.archiveLocked(sessionId));
  }

  private async archiveLocked(sessionId: string): Promise<ArchiveResult> {
    try {
      const collected = this.collect(sessionId);
      const rawBytes = collected.reduce((sum, f) => sum + f.size, 0);
      const mode = rawBytes > this.options.maxArchiveBytes ? 'partial-out-only' : 'full';

      const scoped = mode === 'partial-out-only' ? collected.filter(isOutFile) : collected;
      const entries: TarEntry[] = scoped.map((file) => ({
        name: `${file.namespace === 'session-state' ? 'state' : 'workspace'}/${file.relPath}`,
        content: readFileSync(file.absPath),
      }));

      const tar = packTar(entries);
      const payload = zstdCompressSync(tar);
      const checksum = createHash('sha256').update(payload).digest('hex');

      const existing = await this.options.store.listGenerations(sessionId);
      const generation = existing.reduce((max, g) => Math.max(max, g.generation), 0) + 1;
      const manifest: ArchiveManifest = {
        sessionId,
        generation,
        mode,
        createdAt: this.nowIso(),
        checksum,
        files: scoped.map((f) => ({ path: f.relPath, namespace: f.namespace, size: f.size })),
        rawBytes,
        archiveBytes: payload.length,
        complete: true,
      };
      manifest.manifestDigest = this.digestManifest(manifest);

      await this.options.store.putGeneration(sessionId, manifest, payload);

      // prune 必须 await 并读取报告：删除失败写墓碑并上报，不再 fire-and-forget 吞错（BLK-7）。
      const pruneReport = await this.options.store.pruneGenerations(sessionId, this.options.retainedGenerations);
      if (pruneReport.failures.length > 0) {
        this.statuses.set(sessionId, 'failing');
        this.options.logger?.warn?.('prune 部分代次删除失败（已写墓碑/留待 GC）', {
          sessionId,
          failures: pruneReport.failures,
        });
      } else {
        this.statuses.set(sessionId, 'ok');
      }

      this.options.logger?.info?.('archive ok', {
        sessionId,
        generation,
        mode,
        rawBytes,
        archiveBytes: payload.length,
      });
      return {
        sessionId,
        generation,
        mode,
        checksum,
        files: manifest.files,
        rawBytes,
        archiveBytes: payload.length,
        status: this.statuses.get(sessionId) ?? 'ok',
      };
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      this.options.logger?.warn?.(`archive failed: ${errText(error)}`, { sessionId });
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  // --------------------------------------------------------------- restore

  async restore(sessionId: string, generation?: number): Promise<RestoreResult> {
    this.assertSessionId(sessionId);
    return this.withLock(sessionId, () => this.restoreLocked(sessionId, generation));
  }

  private async restoreLocked(sessionId: string, generation?: number): Promise<RestoreResult> {
    try {
      const generations = await this.options.store.listGenerations(sessionId);
      // 完整代：有载荷 checksum，且清单 HMAC 摘要可独立校验通过（IMP-9）。
      const complete = generations.filter((g) => g.complete && g.checksum && this.verifyManifestDigest(g));
      if (complete.length === 0) {
        this.statuses.set(sessionId, 'failing');
        return { sessionId, restored: false, generation: null, filesRestored: 0, fallbackUsed: false, message: '无可用完整代' };
      }

      const candidates: ArchiveManifest[] = [];
      if (generation !== undefined) {
        const targeted = complete.find((g) => g.generation === generation);
        if (targeted) candidates.push(targeted);
      }
      for (const g of [...complete].sort((a, b) => b.generation - a.generation)) {
        if (!candidates.includes(g)) candidates.push(g);
      }

      let fallbackUsed = false;
      for (const candidate of candidates) {
        const loaded = await this.options.store.readGeneration(sessionId, candidate.generation);
        if (!loaded) {
          fallbackUsed = true;
          continue;
        }
        if (!this.checksumMatches(loaded.payload, candidate.checksum)) {
          fallbackUsed = true;
          continue;
        }
        try {
          const filesRestored = this.extractAndSwap(sessionId, loaded.payload, candidate);
          this.statuses.set(sessionId, 'ok');
          this.options.logger?.info?.('restore ok', { sessionId, generation: candidate.generation, fallbackUsed, filesRestored });
          return {
            sessionId,
            restored: true,
            generation: candidate.generation,
            mode: candidate.mode,
            filesRestored,
            fallbackUsed,
          };
        } catch (extractErr) {
          // 暂存阶段任何失败都未触碰目标工作区；回退上一完整代（BLK-6）。
          this.options.logger?.warn?.(`restore 代 ${candidate.generation} 失败，尝试上一完整代: ${errText(extractErr)}`, {
            sessionId,
          });
          fallbackUsed = true;
        }
      }

      this.statuses.set(sessionId, 'failing');
      return { sessionId, restored: false, generation: null, filesRestored: 0, fallbackUsed, message: '全部完整代恢复失败' };
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      this.options.logger?.warn?.(`restore failed: ${errText(error)}`, { sessionId });
      return { sessionId, restored: false, generation: null, filesRestored: 0, fallbackUsed: false, message: errText(error) };
    }
  }

  // ------------------------------------------------------------- artifact

  /** 产物上传透传到存储端口；失败置 failing 并上抛，由端点/钩子层兜底。 */
  async uploadArtifact(sessionId: string, relPath: string, data: Buffer) {
    this.assertSessionId(sessionId);
    try {
      const ref = await this.options.store.putArtifact(sessionId, relPath, data);
      this.statuses.set(sessionId, 'ok');
      return ref;
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      this.options.logger?.warn?.(`uploadArtifact failed: ${errText(error)}`, { sessionId, relPath });
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /** 读取产物字节；存储端口返回 null 时上抛 404 由端点层转译。 */
  async readArtifact(sessionId: string, checksum: string): Promise<Buffer | null> {
    this.assertSessionId(sessionId);
    return this.options.store.readArtifact(this.resolveStoreSid(sessionId), checksum);
  }

  /** 列出会话产物元数据（供门户消息挂载产物清单）。 */
  async listArtifacts(sessionId: string) {
    this.assertSessionId(sessionId);
    return this.options.store.listArtifacts(this.resolveStoreSid(sessionId));
  }

  // ------------------------------------------------------------- generations

  /** 列出代次；存储/解析失败不抛，置 failing 并返回空列表，避免阻塞 turn。 */
  async listGenerations(sessionId: string): Promise<ArchiveManifest[]> {
    this.assertSessionId(sessionId);
    try {
      return await this.options.store.listGenerations(sessionId);
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      this.options.logger?.warn?.(`listGenerations failed: ${errText(error)}`, { sessionId });
      return [];
    }
  }

  /** 墓碑 / 孤儿载荷 GC 重试透传；失败置 failing 并告警，不阻塞 turn。 */
  async gcTombstones(sessionId?: string): Promise<PruneReport> {
    try {
      const report = await this.options.store.gcTombstones(sessionId);
      if (report.failures.length > 0) {
        this.options.logger?.warn?.('墓碑 GC 仍有残留', { failures: report.failures });
      }
      return report;
    } catch (error) {
      this.options.logger?.warn?.(`gcTombstones failed: ${errText(error)}`, { sessionId });
      return {
        deleted: 0,
        tombstoned: 0,
        failures: [{ generation: 0, reason: errText(error), failedAt: this.nowIso() }],
      };
    }
  }

  // --------------------------------------------------------------- internal

  private collect(sessionId: string): CollectedFile[] {
    const workspaceDir = path.join(this.options.workspaceRoot, sessionId);
    const stateDir = path.join(this.options.stateRoot, sessionId);
    const collected: CollectedFile[] = [];

    if (existsSync(workspaceDir)) {
      this.walk(workspaceDir, workspaceDir, 'workspace', collected);
    }
    if (existsSync(stateDir)) {
      this.walk(stateDir, stateDir, 'session-state', collected);
    }
    return collected;
  }

  private walk(
    absDir: string,
    rootDir: string,
    namespace: ArchiveFileEntry['namespace'],
    out: CollectedFile[],
  ): void {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }) as Array<{
        name: string;
        isDirectory(): boolean;
        isFile(): boolean;
      }>;
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
        this.walk(absPath, rootDir, namespace, out);
        continue;
      }
      if (!entry.isFile()) continue;
      let size: number;
      try {
        size = statSync(absPath).size;
      } catch {
        continue;
      }
      out.push({
        absPath,
        relPath: path.relative(rootDir, absPath).split(path.sep).join('/'),
        namespace,
        size,
      });
    }
  }

  /**
   * 暂存解压 + 校验 + 原子替换（BLK-6 / IMP-9）：
   * 1) 条目集与清单双向核对，逐条比对尺寸；
   * 2) 全部写入会话专属暂存目录，目标工作区在此之前不被触碰；
   * 3) 校验通过后按命名空间 rename 原子替换；任一环节失败只清理暂存，目标保持原样。
   */
  private extractAndSwap(sessionId: string, payload: Buffer, manifest: ArchiveManifest): number {
    const tar = zstdDecompressSync(payload);
    const entries = unpackTar(tar);

    const expected = new Map<string, ArchiveFileEntry>();
    for (const f of manifest.files) expected.set(archiveEntryName(f), f);

    const matched = new Set<string>();
    for (const entry of entries) {
      const exp = expected.get(entry.name);
      if (!exp) throw new Error(`归档条目 ${entry.name} 不在清单内`);
      if (matched.has(entry.name)) throw new Error(`归档条目重复: ${entry.name}`);
      if (entry.content.length !== exp.size) {
        throw new Error(`条目 ${entry.name} 尺寸不符：清单 ${exp.size}，实得 ${entry.content.length}`);
      }
      matched.add(entry.name);
    }
    for (const name of expected.keys()) {
      if (!matched.has(name)) throw new Error(`清单条目 ${name} 缺失于归档包`);
    }

    const stageParent = mkdtempSync(path.join(this.options.workspaceRoot, `.restore-stage-${sessionId}-`));
    const workspaceStage = path.join(stageParent, 'workspace');
    const stateStage = path.join(stageParent, 'state');
    mkdirSync(workspaceStage, { recursive: true });
    mkdirSync(stateStage, { recursive: true });

    try {
      for (const entry of entries) {
        const exp = expected.get(entry.name);
        const base = exp?.namespace === 'session-state' ? stateStage : workspaceStage;
        const target = this.stageTarget(base, entry.name, exp?.namespace);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, entry.content);
      }

      this.swapDir(workspaceStage, path.join(this.options.workspaceRoot, sessionId));
      this.swapDir(stateStage, path.join(this.options.stateRoot, sessionId));
    } finally {
      rmSync(stageParent, { recursive: true, force: true });
    }
    return matched.size;
  }

  /** 暂存目录内落盘路径：拒绝越出暂存基目录前缀。 */
  private stageTarget(base: string, archiveName: string, namespace?: ArchiveFileEntry['namespace']): string {
    const [prefix, ...rest] = archiveName.split('/');
    const rel = rest.join('/');
    const expectedPrefix = namespace === 'session-state' ? 'state' : 'workspace';
    if (prefix !== expectedPrefix) throw new Error(`归档条目命名空间不符: ${archiveName}`);
    const target = path.resolve(base, rel);
    if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
      throw new Error(`归档条目越出暂存目录: ${archiveName}`);
    }
    return target;
  }

  /** 暂存目录 → 目标目录原子替换；失败回滚备份，不留半写目标。 */
  private swapDir(stageDir: string, targetDir: string): void {
    mkdirSync(path.dirname(targetDir), { recursive: true });
    if (!existsSync(targetDir)) {
      renameSync(stageDir, targetDir);
      return;
    }
    const backup = `${targetDir}.old-${randomUUID().slice(0, 8)}`;
    renameSync(targetDir, backup);
    try {
      renameSync(stageDir, targetDir);
    } catch (swapErr) {
      try {
        renameSync(backup, targetDir);
      } catch {
        // 回滚也失败：保留备份目录供人工排查，不覆盖原始目标。
      }
      throw swapErr instanceof Error ? swapErr : new Error(String(swapErr));
    }
    rmSync(backup, { recursive: true, force: true });
  }

  private checksumMatches(payload: Buffer, expected: string): boolean {
    const actual = createHash('sha256').update(payload).digest('hex');
    return actual === expected;
  }

  // ---------------------------------------------------- 清单 HMAC 摘要（IMP-9）

  private digestManifest(manifest: ArchiveManifest): string {
    const secret = this.options.manifestSecret ?? '';
    const canonical = canonicalJson(manifest, ['manifestDigest']);
    return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  }

  private verifyManifestDigest(manifest: ArchiveManifest): boolean {
    if (!manifest.manifestDigest) return true; // 旧格式清单：无摘要字段，回退载荷 checksum 兜底。
    const actual = this.digestManifest(manifest);
    const a = Buffer.from(actual, 'utf8');
    const b = Buffer.from(manifest.manifestDigest, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private nowIso(): string {
    return new Date((this.options.clock ?? Date.now)()).toISOString();
  }

  private assertSessionId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`非法 sessionId: ${sessionId}`);
    }
  }

  // ------------------------------------------------------------- 会话锁

  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prior.then(
      () => fn(),
      () => fn(),
    );
    this.locks.set(sessionId, next.catch(() => undefined));
    return next;
  }
}

function archiveEntryName(file: ArchiveFileEntry): string {
  return `${file.namespace === 'session-state' ? 'state' : 'workspace'}/${file.path}`;
}

function isOutFile(file: CollectedFile): boolean {
  return file.namespace === 'workspace' && file.relPath.split('/')[0] === 'out';
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 递归按键排序序列化；排除指定字段，保证 HMAC 载荷稳定。 */
function canonicalJson(value: unknown, exclude: string[]): string {
  return JSON.stringify(sortCanonical(value, exclude));
}

function sortCanonical(value: unknown, exclude: string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => sortCanonical(v, exclude));
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (exclude.includes(key)) continue;
      out[key] = sortCanonical(source[key], exclude);
    }
    return out;
  }
  return value;
}
