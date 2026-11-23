/**
 * MCP 片段 nonce 一次性消费存储（BLK-8 修复）。
 *
 * - 接口 `NonceStore`：`consume(nonce)` 首次返回 true，已用过返回 false；
 * - `FileNonceStore` 以 JSON 文件持久化（内存 Map 仅为缓存，文件为准），
 *   进程重启 / 重建实例后同一 nonce 仍不可重放；
 * - 文件路径由工厂 / 调用方注入（取自 `archive.stateRoot` 或测试 tmp 目录），
 *   本模块不硬编码任何绝对路径；过期记录在加载与落盘时惰性清理。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface NonceStore {
  /** 一次性消费：未用过 → 登记并返回 true；已用过 → 返回 false。 */
  consume(nonce: string, expiresAt: number): boolean;
  /** 仅查询是否已用过（不消费）。 */
  has(nonce: string): boolean;
}

interface NonceRecord {
  nonce: string;
  /** 对应片段 expiresAt（epoch ms）；过期记录随惰性清理移除。 */
  expiresAt: number;
  consumedAt: string;
}

interface PersistedFile {
  records: NonceRecord[];
}

export interface FileNonceStoreOptions {
  /** nonce 持久化文件绝对路径（由注入方解析，禁止在本模块硬编码）。 */
  filePath: string;
  /** 时钟注入（测试用）；默认 Date.now。 */
  now?: () => number;
}

export class FileNonceStore implements NonceStore {
  private readonly filePath: string;
  private readonly now: () => number;
  /** nonce -> expiresAt；内存缓存，持久化文件为准。 */
  private readonly used = new Map<string, number>();

  constructor(options: FileNonceStoreOptions) {
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    this.load();
  }

  has(nonce: string): boolean {
    return this.used.has(nonce);
  }

  consume(nonce: string, expiresAt: number): boolean {
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expiresAt);
    this.persist();
    return true;
  }

  // ------------------------------------------------------------- 内部

  private load(): void {
    if (!existsSync(this.filePath)) return;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: PersistedFile;
    try {
      parsed = JSON.parse(raw) as PersistedFile;
    } catch {
      return;
    }
    if (!parsed || !Array.isArray(parsed.records)) return;
    const now = this.now();
    for (const rec of parsed.records) {
      if (
        typeof rec.nonce === 'string' &&
        typeof rec.expiresAt === 'number' &&
        rec.expiresAt > now
      ) {
        this.used.set(rec.nonce, rec.expiresAt);
      }
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const now = this.now();
    const records: NonceRecord[] = [...this.used.entries()]
      .filter(([, expiresAt]) => expiresAt > now)
      .map(([nonce, expiresAt]) => ({
        nonce,
        expiresAt,
        consumedAt: new Date(now).toISOString(),
      }));
    const payload: PersistedFile = { records };
    // 先写临时文件再原子改名，避免半截 JSON 被当成合法库存。
    const tmpFile = `${this.filePath}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmpFile, this.filePath);
  }
}
