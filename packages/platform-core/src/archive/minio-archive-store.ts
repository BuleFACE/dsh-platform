import { createHash } from 'node:crypto';
import type {
  ArchiveArtifactMeta,
  ArchiveArtifactRef,
  ArchiveFileEntry,
  ArchiveManifest,
  ArchiveStore,
  PruneReport,
} from './archive.types.js';
import { SESSION_ID_RE } from './archive.types.js';
import { MinioS3Client, type S3Transport } from './minio-s3-client.js';

/**
 * MinIO / S3 兼容对象存档实现（段 2）。
 *
 * 键布局（与 {@link LocalArchiveStore} 目录语义一一对应，可按 session/generation 隔离）：
 * ```
 * <prefix>generations/<sid>/<generation>.manifest.json
 * <prefix>generations/<sid>/<generation>.tar.zst
 * <prefix>artifacts/<sid>/<sha256>            # 内容寻址字节
 * <prefix>artifacts/<sid>/<sha256>.meta.json  # relPath/尺寸/时间戳侧车
 * ```
 *
 * 语义对齐本地实现：先落载荷再落清单（崩溃窗口清单缺失 = 不完整代）；清单/载荷任一缺失
 * 或清单损坏读回 null；产物按内容 sha256 去重、引用稳定；prune 仅保留最近 N 代、尽力而为不抛。
 */
export interface MinioArchiveStoreOptions {
  /** 形如 `http://192.168.66.10:9000`。 */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** S3 区域，默认 us-east-1。 */
  region?: string;
  /** 对象键统一前缀（多租户隔离可选），默认空。 */
  prefix?: string;
  /** 预留：密钥引用名；本期凭据以 accessKey/secretKey 直注为准。 */
  secretRef?: string;
  timeoutMs?: number;
  /** 测试注入传输层。 */
  transport?: S3Transport;
}

export class MinioArchiveStore implements ArchiveStore {
  private readonly client: MinioS3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(options: MinioArchiveStoreOptions) {
    this.bucket = options.bucket.trim();
    this.prefix = normalizePrefix(options.prefix);
    this.client = new MinioS3Client({
      endpoint: options.endpoint,
      bucket: this.bucket,
      accessKey: options.accessKey,
      secretKey: options.secretKey,
      region: options.region,
      timeoutMs: options.timeoutMs,
      transport: options.transport,
    });
  }

  async putGeneration(sessionId: string, manifest: ArchiveManifest, payload: Buffer): Promise<void> {
    this.assertSessionId(sessionId);

    // 先落载荷，再落清单：两步之间崩溃时清单缺失 → 该代被识别为不完整代。
    await this.client.putObject(this.payloadKey(sessionId, manifest.generation), payload, 'application/zstd');
    await this.client.putObject(
      this.manifestKey(sessionId, manifest.generation),
      Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
      'application/json',
    );
  }

  async readGeneration(
    sessionId: string,
    generation: number,
  ): Promise<{ manifest: ArchiveManifest; payload: Buffer } | null> {
    this.assertSessionId(sessionId);
    const manifestBuf = await this.client.getObject(this.manifestKey(sessionId, generation));
    if (!manifestBuf) return null;
    let manifest: ArchiveManifest;
    try {
      manifest = JSON.parse(manifestBuf.toString('utf8')) as ArchiveManifest;
    } catch {
      return null;
    }
    const payload = await this.client.getObject(this.payloadKey(sessionId, generation));
    if (!payload) return null;
    return { manifest, payload };
  }

  async listGenerations(sessionId: string): Promise<ArchiveManifest[]> {
    this.assertSessionId(sessionId);
    const genPrefix = this.generationPrefix(sessionId);
    const keys = await this.client.listKeys(genPrefix);

    // prune 墓碑（与本地实现同口径）：清单被改名/侧车为 `.manifest.json.pruned` 的代不再出现。
    const tombstoned = new Set<number>();
    for (const key of keys) {
      const base = key.slice(genPrefix.length);
      const tomb = /^(\d+)\.manifest\.json\.pruned$/u.exec(base);
      if (tomb) tombstoned.add(Number(tomb[1]));
    }

    const byGeneration = new Map<number, ArchiveManifest>();
    for (const key of keys) {
      const base = key.slice(genPrefix.length);
      const manifestMatch = /^(\d+)\.manifest\.json$/u.exec(base);
      if (!manifestMatch) continue;
      const generation = Number(manifestMatch[1]);
      if (!Number.isInteger(generation) || tombstoned.has(generation)) continue;
      const manifestBuf = await this.client.getObject(key);
      if (!manifestBuf) continue;
      try {
        byGeneration.set(generation, JSON.parse(manifestBuf.toString('utf8')) as ArchiveManifest);
      } catch {
        byGeneration.set(generation, this.synthesizeIncomplete(sessionId, generation));
      }
    }

    // 载荷存在但清单缺失：崩溃窗口留下的不完整代。
    for (const key of keys) {
      const base = key.slice(genPrefix.length);
      const payloadMatch = /^(\d+)\.tar\.zst$/u.exec(base);
      if (!payloadMatch) continue;
      const generation = Number(payloadMatch[1]);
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
    const artifactKey = this.artifactKey(sessionId, checksum);
    const metaKey = `${artifactKey}.meta.json`;

    const deduplicated = (await this.client.getObject(metaKey)) !== null;
    if (!deduplicated) {
      const meta = {
        sessionId,
        relPath: safeRel,
        checksum,
        size: data.length,
        createdAt: new Date().toISOString(),
      };
      await this.client.putObject(artifactKey, data);
      await this.client.putObject(metaKey, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'), 'application/json');
    }

    return {
      sessionId,
      ref: `s3://${this.bucket}/${artifactKey}`,
      checksum,
      size: data.length,
      deduplicated,
    };
  }

  async pruneGenerations(sessionId: string, retain: number): Promise<PruneReport> {
    const report: PruneReport = { deleted: 0, tombstoned: 0, failures: [] };
    if (retain < 1) return report;
    const generations = await this.listGenerations(sessionId);
    if (generations.length <= retain) return report;
    const stale = generations.slice(0, generations.length - retain);
    for (const gen of stale) {
      await this.pruneOne(sessionId, gen.generation, report);
    }
    return report;
  }

  /**
   * 墓碑 / 孤儿载荷 GC 重试（IMP-12）：对已墓碑代次重试删除残留载荷；
   * 载荷清除后回收墓碑对象；仍失败记入报告。
   */
  async gcTombstones(sessionId?: string): Promise<PruneReport> {
    const report: PruneReport = { deleted: 0, tombstoned: 0, failures: [] };
    const prefix = sessionId ? this.generationPrefix(sessionId) : `${this.prefix}generations/`;
    const keys = await this.client.listKeys(prefix);
    const tombstoneRe = /^(\d+)\.manifest\.json\.pruned$/u;
    for (const key of keys) {
      const base = key.slice(prefix.length);
      const match = tombstoneRe.exec(base);
      if (!match) continue;
      const generation = Number(match[1]);
      const sid = sessionId ?? this.sessionIdFromKey(key);
      if (!sid) continue;
      const manifestKey = this.manifestKey(sid, generation);
      const payloadKey = this.payloadKey(sid, generation);
      try {
        // 重试删除原始清单与载荷，最后回收墓碑；任一缺失按 404 视为已删。
        await this.client.deleteObject(manifestKey);
        await this.client.deleteObject(payloadKey);
        await this.client.deleteObject(key);
        report.deleted += 1;
      } catch (err) {
        report.failures.push({ generation, reason: errText(err), failedAt: new Date().toISOString() });
      }
    }
    return report;
  }

  /** 读取产物字节；不存在返回 null。 */
  async readArtifact(sessionId: string, checksum: string): Promise<Buffer | null> {
    this.assertSessionId(sessionId);
    if (!/^[a-f0-9]{64}$/u.test(checksum)) return null;
    return this.client.getObject(this.artifactKey(sessionId, checksum));
  }

  async listArtifacts(sessionId: string): Promise<ArchiveArtifactMeta[]> {
    this.assertSessionId(sessionId);
    const prefix = `${this.prefix}artifacts/${sessionId}/`;
    const keys = await this.client.listKeys(prefix);
    const metas: ArchiveArtifactMeta[] = [];
    for (const key of keys) {
      if (!key.endsWith('.meta.json')) continue;
      const metaBuf = await this.client.getObject(key);
      if (!metaBuf) continue;
      try {
        const meta = JSON.parse(metaBuf.toString('utf8')) as {
          relPath: string;
          checksum: string;
          size: number;
        };
        metas.push({
          relPath: meta.relPath,
          checksum: meta.checksum,
          size: meta.size,
          ref: `s3://${this.bucket}/${this.artifactKey(sessionId, meta.checksum)}`,
        });
      } catch {
        continue;
      }
    }
    return metas;
  }

  // --------------------------------------------------------------- internal

  /**
   * 删除一代：await 两个 DELETE；404 视为成功。5xx / 网络失败不吞错——
   * 写 `.manifest.json.pruned` 墓碑对象（listGenerations 跳过），载荷留待 GC 重试，
   * 失败明细进入报告，由服务层置 failing 并告警（BLK-7）。
   */
  private async pruneOne(sessionId: string, generation: number, report: PruneReport): Promise<void> {
    const manifestKey = this.manifestKey(sessionId, generation);
    const payloadKey = this.payloadKey(sessionId, generation);
    let manifestDeleted = true;
    let payloadDeleted = true;
    let lastReason = '';

    try {
      await this.client.deleteObject(manifestKey);
    } catch (err) {
      manifestDeleted = false;
      lastReason = errText(err);
    }
    try {
      await this.client.deleteObject(payloadKey);
    } catch (err) {
      payloadDeleted = false;
      lastReason = lastReason || errText(err);
    }

    if (manifestDeleted && payloadDeleted) {
      report.deleted += 1;
      return;
    }

    // 删除失败：写墓碑对象，列表跳过该代；载荷不物理删除，等 GC 重试。
    const tombstoneBody = JSON.stringify({
      generation,
      reason: lastReason,
      failedAt: new Date().toISOString(),
      deleted: false,
    });
    try {
      await this.client.putObject(
        `${manifestKey}.pruned`,
        Buffer.from(tombstoneBody, 'utf8'),
        'application/json',
      );
      report.tombstoned += 1;
    } catch (tombErr) {
      report.failures.push({ generation, reason: `墓碑写入失败: ${errText(tombErr)}`, failedAt: new Date().toISOString() });
    }
    report.failures.push({ generation, reason: lastReason || '删除失败', failedAt: new Date().toISOString() });
  }

  /** 从对象键反解 sessionId：`<prefix>generations/<sid>/<gen>....`。 */
  private sessionIdFromKey(key: string): string | null {
    const prefix = `${this.prefix}generations/`;
    if (!key.startsWith(prefix)) return null;
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? rest.slice(0, slash) : null;
  }

  private generationPrefix(sessionId: string): string {
    return `${this.prefix}generations/${sessionId}/`;
  }

  private manifestKey(sessionId: string, generation: number): string {
    return `${this.generationPrefix(sessionId)}${generation}.manifest.json`;
  }

  private payloadKey(sessionId: string, generation: number): string {
    return `${this.generationPrefix(sessionId)}${generation}.tar.zst`;
  }

  private artifactKey(sessionId: string, checksum: string): string {
    return `${this.prefix}artifacts/${sessionId}/${checksum}`;
  }

  private assertSessionId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`非法 sessionId: ${sessionId}`);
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

function normalizePrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? '').trim();
  if (trimmed === '') return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 校验产物相对路径：拒绝绝对路径与 `..` 逃逸；归一为 POSIX 分隔符。 */
function sanitizeRelPath(relPath: string): string {
  const normalized = relPath.split('\\').join('/');
  if (normalized.startsWith('/')) {
    throw new Error(`产物路径必须为相对路径: ${relPath}`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`产物路径含 .. 非法段: ${relPath}`);
  }
  return segments.join('/');
}
