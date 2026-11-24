/**
 * 片段 nonce 一次性消费存储（移植自 platform-core/src/mcp/nonce-store.ts）。
 * 文件路径由注入方解析，本模块不硬编码绝对路径；过期记录惰性清理。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface NonceStore {
  consume(nonce: string, expiresAt: number): boolean;
  has(nonce: string): boolean;
}

interface NonceRecord {
  nonce: string;
  expiresAt: number;
  consumedAt: string;
}

interface PersistedFile {
  records: NonceRecord[];
}

export interface FileNonceStoreOptions {
  filePath: string;
  now?: () => number;
}

export class FileNonceStore implements NonceStore {
  private readonly filePath: string;
  private readonly now: () => number;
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
    const tmpFile = `${this.filePath}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmpFile, this.filePath);
  }
}
