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
  ArchiveArtifactRef,
  ArchiveManifest,
  ArchiveStore,
  ArchiveFileEntry,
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

    const byGeneration = new Map<number, ArchiveManifest>();
    const manifestFiles = readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
    for (const file of manifestFiles) {
      const generation = Number(file.replace(/\.manifest\.json$/u, ''));
      if (!Number.isInteger(generation)) continue;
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
      if (!Number.isInteger(generation)) continue;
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

  async pruneGenerations(sessionId: string, retain: number): Promise<void> {
    if (retain < 1) return;
    const generations = await this.listGenerations(sessionId);
    if (generations.length <= retain) return;
    const stale = generations.slice(0, generations.length - retain);
    for (const gen of stale) {
      rmSync(this.payloadPath(sessionId, gen.generation), { force: true });
      rmSync(this.manifestPath(sessionId, gen.generation), { force: true });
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
