import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
 * - restore：取最新完整代（不完整代跳过）；失败回退上一完整代。
 * - listGenerations：失败不阻塞 turn，仅置 archiveStatus=failing。
 * - 本服务不直接对外暴露 HTTP；端点见 archive.controller.ts，桥侧异步钩子见 engine-bridge。
 */
export class WorkspaceArchiveService {
  private readonly options: Required<Omit<ArchiveServiceOptions, 'clock' | 'logger'>> &
    Pick<ArchiveServiceOptions, 'clock' | 'logger'>;
  private readonly statuses = new Map<string, ArchiveStatus>();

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
    };
  }

  getStatus(sessionId: string): ArchiveStatus {
    return this.statuses.get(sessionId) ?? 'idle';
  }

  // --------------------------------------------------------------- archive

  async archive(sessionId: string): Promise<ArchiveResult> {
    this.assertSessionId(sessionId);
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

      await this.options.store.putGeneration(sessionId, manifest, payload);
      await this.options.store.pruneGenerations(sessionId, this.options.retainedGenerations);

      this.statuses.set(sessionId, 'ok');
      this.options.logger?.info?.(`archive ok`, { sessionId, generation, mode, rawBytes, archiveBytes: payload.length });
      return {
        sessionId,
        generation,
        mode,
        checksum,
        files: manifest.files,
        rawBytes,
        archiveBytes: payload.length,
        status: 'ok',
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
    try {
      const generations = await this.options.store.listGenerations(sessionId);
      const complete = generations.filter((g) => g.complete && g.checksum);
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
          const filesRestored = this.extract(sessionId, loaded.payload, candidate.files);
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

  private extract(sessionId: string, payload: Buffer, manifestFiles: ArchiveFileEntry[]): number {
    const tar = zstdDecompressSync(payload);
    const entries = unpackTar(tar);
    const expected = new Set(manifestFiles.map((f) => `${f.namespace === 'session-state' ? 'state' : 'workspace'}/${f.path}`));
    let restored = 0;
    for (const entry of entries) {
      if (expected.size > 0 && !expected.has(entry.name)) continue;
      const target = this.resolveRestoreTarget(sessionId, entry.name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, entry.content);
      restored += 1;
    }
    return restored;
  }

  /** 归档名 → 恢复落盘路径；拒绝越出会话目录前缀。 */
  private resolveRestoreTarget(sessionId: string, archiveName: string): string {
    const [prefix, ...rest] = archiveName.split('/');
    const rel = rest.join('/');
    const base = prefix === 'state' ? path.join(this.options.stateRoot, sessionId) : path.join(this.options.workspaceRoot, sessionId);
    const target = path.resolve(base, rel);
    if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
      throw new Error(`归档条目越出会话目录: ${archiveName}`);
    }
    return target;
  }

  private checksumMatches(payload: Buffer, expected: string): boolean {
    const actual = createHash('sha256').update(payload).digest('hex');
    return actual === expected;
  }

  private nowIso(): string {
    return new Date((this.options.clock ?? Date.now)()).toISOString();
  }

  private assertSessionId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`非法 sessionId: ${sessionId}`);
    }
  }
}

function isOutFile(file: CollectedFile): boolean {
  return file.namespace === 'workspace' && file.relPath.split('/')[0] === 'out';
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
