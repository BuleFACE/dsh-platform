import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ArchiveArtifactMeta,
  ArchiveArtifactRef,
  ArchiveManifest,
  ArchiveStore,
  ArchiveFileEntry,
  PruneReport,
} from './archive.types.js';
import { SESSION_ID_RE } from './archive.types.js';

/**
 * 本地磁盘存档实现（段 1）。
 *
 * 目录布局（root 默认 `./.archive-store`，已纳入 .gitignore）：
 * ```
 * <root>/generations/<sid>/<generation>.manifest.json
 * <root>/generations/<sid>/<generation>.tar.zst
 * <root>/artifacts/<sid>/<sha256>            # 内容寻址字节
 * <root>/artifacts/<sid>/<sha256>.meta.json  # relPath/尺寸/时间戳侧车
 * ```
 * MinIO 实现留段 2：端口字段不变，仅替换本类的后端读写。
 */
export class LocalArchiveStore implements ArchiveStore {
  private readonly root: string;

  constructor(options: { root: string }) {
    this.root = path.resolve(options.root);
    mkdirSync(this.root, { recursive: true });
  }

  private assertSessionId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`非法 sessionId: ${sessionId}`);
    }
  }

  private genDir(sessionId: string): string {
    return path.join(this.root, 'generations', sessionId);
  }

  private manifestPath(sessionId: string, generation: number): string {
    return path.join(this.genDir(sessionId), `${generation}.manifest.json`);
  }

  private payloadPath(sessionId: string, generation: number): string {
    return path.join(this.genDir(sessionId), `${generation}.tar.zst`);
  }

  async putGeneration(sessionId: string, manifest: ArchiveManifest, payload: Buffer): Promise<void> {
    this.assertSessionId(sessionId);
    const dir = this.genDir(sessionId);
    mkdirSync(dir, { recursive: true });

    // 先落载荷，再落清单：进程在两步之间崩溃时，清单缺失 → 该代被识别为不完整代。
    const payloadTmp = `${this.payloadPath(sessionId, manifest.generation)}.tmp`;
    writeFileSync(payloadTmp, payload);
    renameSyncSafe(payloadTmp, this.payloadPath(sessionId, manifest.generation));

    const manifestTmp = `${this.manifestPath(sessionId, manifest.generation)}.tmp`;
    writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), 'utf8');
    renameSyncSafe(manifestTmp, this.manifestPath(sessionId, manifest.generation));
  }

  async readGeneration(
    sessionId: string,
    generation: number,
  ): Promise<{ manifest: ArchiveManifest; payload: Buffer } | null> {
    this.assertSessionId(sessionId);
    const manifestFile = this.manifestPath(sessionId, generation);
    const payloadFile = this.payloadPath(sessionId, generation);
    if (!existsSync(manifestFile) || !existsSync(payloadFile)) return null;
    let manifest: ArchiveManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as ArchiveManifest;
    } catch {
      return null;
    }
    return { manifest, payload: readFileSync(payloadFile) };
  }

  async listGenerations(sessionId: string): Promise<ArchiveManifest[]> {
    this.assertSessionId(sessionId);
    const dir = this.genDir(sessionId);
    if (!existsSync(dir)) return [];

    // prune 墓碑：删除被环境拦截时清单被 rename 为 `.manifest.json.pruned`（或写同名侧车），
    // 命中墓碑的代不得再出现在列表中。
    const tombstoned = new Set<number>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.manifest.json.pruned'))) {
      const generation = Number(file.replace(/\.manifest\.json\.pruned$/u, ''));
      if (Number.isInteger(generation)) tombstoned.add(generation);
    }

    const byGeneration = new Map<number, ArchiveManifest>();
    const manifestFiles = readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
    for (const file of manifestFiles) {
      const generation = Number(file.replace(/\.manifest\.json$/u, ''));
      if (!Number.isInteger(generation) || tombstoned.has(generation)) continue;
      try {
        const manifest = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as ArchiveManifest;
        byGeneration.set(generation, manifest);
      } catch {
        // 清单损坏：按不完整代登记，restore 跳过。
        byGeneration.set(generation, this.synthesizeIncomplete(sessionId, generation));
      }
    }

    // 载荷存在但清单缺失：崩溃窗口留下的不完整代。
    const payloadFiles = readdirSync(dir).filter((f) => f.endsWith('.tar.zst'));
    for (const file of payloadFiles) {
      const generation = Number(file.replace(/\.tar\.zst$/u, ''));
      if (!Number.isInteger(generation) || tombstoned.has(generation)) continue;
      if (!byGeneration.has(generation)) {
        byGeneration.set(generation, this.synthesizeIncomplete(sessionId, generation));
      }
    }

    return [...byGeneration.values()].sort((a, b) => a.generation - b.generation);
  }

  async putArtifact(sessionId: string, relPath: string, data: Buffer): Promise<ArchiveArtifactRef> {
    this.assertSessionId(sessionId);
    const safeRel = sanitizeRelPath(relPath);
    const checksum = createHash('sha256').update(data).digest('hex');
    const dir = path.join(this.root, 'artifacts', sessionId);
    mkdirSync(dir, { recursive: true });
    const artifactFile = path.join(dir, checksum);
    const metaFile = `${artifactFile}.meta.json`;

    const deduplicated = existsSync(artifactFile);
    if (!deduplicated) {
      writeFileSync(artifactFile, data);
      writeFileSync(
        metaFile,
        JSON.stringify(
          { sessionId, relPath: safeRel, checksum, size: data.length, createdAt: new Date().toISOString() },
          null,
          2,
        ),
        'utf8',
      );
    }

    return {
      sessionId,
      ref: pathToFileURL(artifactFile).href,
      checksum,
      size: data.length,
      deduplicated,
    };
  }

  async readArtifact(sessionId: string, checksum: string): Promise<Buffer | null> {
    this.assertSessionId(sessionId);
    if (!/^[a-f0-9]{64}$/u.test(checksum)) return null;
    const file = path.join(this.root, 'artifacts', sessionId, checksum);
    if (!existsSync(file)) return null;
    return readFileSync(file);
  }

  async listArtifacts(sessionId: string): Promise<ArchiveArtifactMeta[]> {
    this.assertSessionId(sessionId);
    const dir = path.join(this.root, 'artifacts', sessionId);
    if (!existsSync(dir)) return [];
    const metas: ArchiveArtifactMeta[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.meta.json')) continue;
      try {
        const meta = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as {
          relPath: string;
          checksum: string;
          size: number;
        };
        const artifactFile = path.join(dir, meta.checksum);
        if (!existsSync(artifactFile)) continue;
        metas.push({
          relPath: meta.relPath,
          checksum: meta.checksum,
          size: meta.size,
          ref: pathToFileURL(artifactFile).href,
        });
      } catch {
        continue;
      }
    }
    return metas;
  }

  async pruneGenerations(sessionId: string, retain: number): Promise<PruneReport> {
    const report: PruneReport = { deleted: 0, tombstoned: 0, failures: [] };
    if (retain < 1) return report;
    const generations = await this.listGenerations(sessionId);
    if (generations.length <= retain) return report;
    const stale = generations.slice(0, generations.length - retain);
    for (const gen of stale) {
      this.pruneOne(sessionId, gen.generation, report);
    }
    return report;
  }

  /**
   * 墓碑 / 孤儿载荷 GC 重试（IMP-12）：
   * 扫描已墓碑代次，重试删除残留载荷；载荷清除后回收墓碑；仍失败记入报告并告警。
   */
  async gcTombstones(sessionId?: string): Promise<PruneReport> {
    const report: PruneReport = { deleted: 0, tombstoned: 0, failures: [] };
    const sessionDirs = sessionId
      ? [this.genDir(sessionId)]
      : existsSync(path.join(this.root, 'generations'))
        ? readdirSync(path.join(this.root, 'generations')).map((sid) => path.join(this.root, 'generations', sid))
        : [];
    for (const dir of sessionDirs) {
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.manifest.json.pruned'))) {
        const generation = Number(file.replace(/\.manifest\.json\.pruned$/u, ''));
        if (!Number.isInteger(generation)) continue;
        const tombstone = path.join(dir, file);
        const manifestFile = this.manifestPath(path.basename(dir), generation);
        const orphan = `${this.payloadPath(path.basename(dir), generation)}.orphan`;
        const plainPayload = this.payloadPath(path.basename(dir), generation);
        try {
          rmSync(manifestFile, { force: true });
          rmSync(orphan, { force: true });
          rmSync(plainPayload, { force: true });
          if (!existsSync(orphan) && !existsSync(plainPayload) && !existsSync(manifestFile)) {
            rmSync(tombstone, { force: true });
            report.deleted += 1;
          } else {
            report.failures.push({
              generation,
              reason: '孤儿载荷/清单仍被环境拦截删除',
              failedAt: new Date().toISOString(),
            });
          }
        } catch (err) {
          report.failures.push({ generation, reason: errText(err), failedAt: new Date().toISOString() });
        }
      }
    }
    return report;
  }

  /**
   * 移除一代存档：
   * 1) 先 `rmSync(force)` 物理删除（生产 Linux 正常路径）；
   * 2) 删除被环境拦截（不抛错但文件仍在）：清单 rename 为 `<gen>.manifest.json.pruned` 墓碑，
   *    载荷 rename 为 `<gen>.tar.zst.orphan` 孤儿，使 `listGenerations` / `readGeneration`
   *    不再识别原名；
   * 3) rename 也失败：尽力写墓碑侧车，`listGenerations` 按墓碑跳过该代。
   * 删除失败不向调用方抛错，但写入报告（墓碑数 / 失败明细），由服务层置 failing 并告警。
   */
  private pruneOne(sessionId: string, generation: number, report: PruneReport): void {
    const manifestFile = this.manifestPath(sessionId, generation);
    const payloadFile = this.payloadPath(sessionId, generation);

    rmSync(payloadFile, { force: true });
    rmSync(manifestFile, { force: true });

    let tombstoned = false;
    if (existsSync(manifestFile)) {
      const tombstone = `${manifestFile}.pruned`;
      try {
        renameSync(manifestFile, tombstone);
      } catch {
        try {
          writeFileSync(tombstone, '', 'utf8');
        } catch {
          // 墓碑也写不进：记入失败，不抛
        }
      }
      tombstoned = true;
    }

    if (existsSync(payloadFile)) {
      const orphan = `${payloadFile}.orphan`;
      try {
        renameSync(payloadFile, orphan);
      } catch {
        // 载荷离场失败：清单隐藏后 readGeneration 不会再读到；记入失败
      }
      tombstoned = true;
    }

    if (!existsSync(manifestFile) && !existsSync(payloadFile)) {
      report.deleted += 1;
    } else {
      if (tombstoned) report.tombstoned += 1;
      report.failures.push({
        generation,
        reason: '本地删除被环境拦截，已写墓碑/孤儿，留待 GC 重试',
        failedAt: new Date().toISOString(),
      });
    }
  }

  private synthesizeIncomplete(sessionId: string, generation: number): ArchiveManifest {
    return {
      sessionId,
      generation,
      mode: 'full',
      createdAt: new Date(0).toISOString(),
      checksum: '',
      files: [] as ArchiveFileEntry[],
      rawBytes: 0,
      archiveBytes: 0,
      complete: false,
    };
  }
}

function renameSyncSafe(from: string, to: string): void {
  // 同目录 tmp→目标 rename 为原子替换，崩溃不留下半截载荷/清单。
  renameSync(from, to);
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 校验产物相对路径：拒绝绝对路径与 `..` 逃逸；归一为 POSIX 分隔符。 */
function sanitizeRelPath(relPath: string): string {
  const normalized = relPath.split(path.sep).join('/');
  if (path.isAbsolute(normalized) || normalized.startsWith('/')) {
    throw new Error(`产物路径必须为相对路径: ${relPath}`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`产物路径含 .. 非法段: ${relPath}`);
  }
  return segments.join('/');
}
