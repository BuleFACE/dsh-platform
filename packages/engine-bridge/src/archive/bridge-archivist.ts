import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { BridgeArchiveConfig } from '../types.js';
import type { ArchiveHook, HookRestoreResult } from './port.js';

/** 桥内会话存档状态口径与 platform-core 对齐：idle | ok | failing。 */
export type BridgeArchiveStatus = 'idle' | 'ok' | 'failing';

interface SnapshotEntry {
  size: number;
  mtimeMs: number;
}

/** 会话 cwd 快照：relPath(POSIX, 相对 cwd) -> { size, mtimeMs }。 */
type Snapshot = Map<string, SnapshotEntry>;

const DEFAULT_MAX_FILE_BYTES = 10_485_760;
const DEFAULT_MAX_FILES_PER_TURN = 200;

/** 固定忽略目录段（契约 §3）；隐藏文件/目录由 startsWith('.') 统一覆盖。 */
const FIXED_IGNORED_SEGMENTS = new Set(['.git', '.dsh', '.cache', 'node_modules']);
/** 固定忽略后缀（长后缀优先匹配）。 */
const IGNORED_SUFFIXES = ['.lock.tmp', '.log', '.tmp', '.temp', '.swp'];

/**
 * 桥内归档协调器：把三动作（turn 末归档 / 恢复 / 全 cwd 增量产物上传）编排到注入的 ArchiveHook。
 *
 * 失败口径：所有异常在本层兜底捕获，只记日志与内部状态，不改变 turn 结果、不上抛；
 * 异步动作由 runner 在 turn 结束后 fire-and-forget 触发，不阻塞响应。
 *
 * 产物发现：turn 开始对 cwd 建基线，turn 结束 diff 出新增与修改的文件再上传；
 * 覆盖模型直接写在会话根目录的产物（如 report.md），不再单独遍历 out/。
 */
export class BridgeArchivist {
  private readonly statuses = new Map<string, BridgeArchiveStatus>();
  private readonly baselines = new Map<string, Snapshot>();
  /** 会话维度已上传 checksum 集合（Pod 生命周期内去重）。 */
  private readonly uploaded = new Map<string, Set<string>>();
  private readonly maxFileBytes: number;
  private readonly maxFilesPerTurn: number;
  private readonly excludes: string[];

  constructor(private readonly hook: ArchiveHook, config?: BridgeArchiveConfig) {
    this.maxFileBytes = config?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxFilesPerTurn = config?.maxFilesPerTurn ?? DEFAULT_MAX_FILES_PER_TURN;
    this.excludes = config?.excludes ?? [];
  }

  /** turn 开始、spawn 子进程之前：对 cwd 建基线快照；失败只记日志，不阻断 turn。 */
  beginTurn(sessionId: string, cwd: string): void {
    try {
      this.baselines.set(sessionId, scanSnapshot(cwd, this.excludes));
    } catch (error) {
      console.warn(`[bridge-archive] 基线快照失败 ${sessionId}: ${msg(error)}`);
    }
  }

  /** turn 末编排：先归档，再 diff 上传增量产物；两步相互独立，单步失败不影响另一步。 */
  async afterTurn(sessionId: string, cwd: string): Promise<void> {
    try {
      await this.hook.archive(sessionId);
      this.statuses.set(sessionId, 'ok');
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      console.warn(`[bridge-archive] archive 失败 ${sessionId}: ${msg(error)}`);
    }

    try {
      await this.uploadDiffArtifacts(sessionId, cwd);
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      console.warn(`[bridge-archive] 增量产物上传失败 ${sessionId}: ${msg(error)}`);
    }
  }

  /** 恢复动作（供分配链路经内部端点调用）；失败转 failing 状态并返回业务结果，不抛 5xx。 */
  async restore(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    try {
      const result = await this.hook.restore(sessionId, generation);
      this.statuses.set(sessionId, result.restored ? 'ok' : 'failing');
      return result;
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      return { restored: false, message: msg(error) };
    }
  }

  getStatus(sessionId: string): BridgeArchiveStatus {
    return this.statuses.get(sessionId) ?? 'idle';
  }

  /**
   * 全 cwd 增量 diff：基线 ∪ 当前快照，取新增与 size/mtimeMs 变化的路径；
   * 重命名按删 + 增处理。单文件失败不中断其余文件；超限/超上限/去重跳过并计数。
   */
  private async uploadDiffArtifacts(sessionId: string, cwd: string): Promise<void> {
    const baseline = this.baselines.get(sessionId) ?? new Map<string, SnapshotEntry>();
    let current: Snapshot;
    try {
      current = scanSnapshot(cwd, this.excludes);
    } catch (error) {
      console.warn(`[bridge-archive] 结束快照失败 ${sessionId}: ${msg(error)}`);
      return;
    }
    // 本轮结束快照作为下一轮基线；无基线（桥重启/惰性登记）时本轮按全量处理。
    this.baselines.set(sessionId, current);

    const changed = diffChanged(baseline, current);
    const seen = this.uploaded.get(sessionId) ?? new Set<string>();
    let uploadedCount = 0;
    let dropped = 0;
    let oversized = 0;

    for (const relPath of changed) {
      const abs = path.join(cwd, ...relPath.split('/'));
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      // 跳过符号链接与非普通文件。
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size > this.maxFileBytes) {
        oversized += 1;
        continue;
      }

      let data: Buffer;
      try {
        data = readFileSync(abs);
      } catch {
        continue;
      }
      const checksum = sha256Hex(data);
      // Pod 生命周期内同内容不再重复 POST。
      if (seen.has(checksum)) continue;

      if (uploadedCount >= this.maxFilesPerTurn) {
        dropped += 1;
        continue;
      }

      try {
        const result = await this.hook.uploadArtifact(sessionId, relPath, data);
        seen.add(checksum);
        if (result?.checksum) seen.add(result.checksum);
        // 对端判重命中同样记入本地集合，避免下一轮重复上传。
        if (result?.deduplicated) seen.add(checksum);
        uploadedCount += 1;
      } catch (error) {
        this.statuses.set(sessionId, 'failing');
        console.warn(
          `[bridge-archive] 单文件上传失败 session=${sessionId} rel=${relPath} bytes=${data.length} ${msg(error)}`,
        );
      }
    }

    this.uploaded.set(sessionId, seen);
    if (oversized > 0) {
      console.warn(`[bridge-archive] 超过单文件字节上限，跳过 ${oversized} 个 session=${sessionId}`);
    }
    if (dropped > 0) {
      console.warn(`[bridge-archive] 单 turn 文件数超限，丢弃 ${dropped} 个 session=${sessionId}`);
    }
  }
}

/** 扫描 cwd 全部未忽略文件，生成快照；目录缺失/不可读视为空快照。 */
function scanSnapshot(cwd: string, excludes: readonly string[]): Snapshot {
  const snapshot: Snapshot = new Map();
  walkDir(cwd, cwd, excludes, snapshot);
  return snapshot;
}

interface DirentLike {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

function walkDir(dir: string, cwd: string, excludes: readonly string[], out: Snapshot): void {
  let entries: DirentLike[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as DirentLike[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const relPosix = path.relative(cwd, abs).split(path.sep).join('/');
    if (isIgnored(relPosix, excludes)) continue;

    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      walkDir(abs, cwd, excludes, out);
    } else if (stat.isFile()) {
      out.set(relPosix, { size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
}

/** 固定忽略规则 + 部署侧额外忽略项（契约 §3）。 */
function isIgnored(relPosix: string, extra: readonly string[]): boolean {
  const segments = relPosix.split('/');
  const name = segments[segments.length - 1] ?? '';

  for (const seg of segments) {
    if (seg.startsWith('.')) return true;
    if (FIXED_IGNORED_SEGMENTS.has(seg)) return true;
    if (extra.includes(seg)) return true;
  }
  if (name.startsWith('.')) return true;
  if (name === '.DS_Store') return true;
  if (name.endsWith('~')) return true;
  for (const suffix of IGNORED_SUFFIXES) {
    if (name.endsWith(suffix)) return true;
  }
  if (extra.includes(name)) return true;
  return false;
}

/** 基线与当前快照比对：新增路径 ∪ size/mtimeMs 变化路径。 */
function diffChanged(baseline: Snapshot, current: Snapshot): string[] {
  const changed: string[] = [];
  for (const [rel, cur] of current) {
    const base = baseline.get(rel);
    if (!base || base.size !== cur.size || base.mtimeMs !== cur.mtimeMs) {
      changed.push(rel);
    }
  }
  return changed;
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
