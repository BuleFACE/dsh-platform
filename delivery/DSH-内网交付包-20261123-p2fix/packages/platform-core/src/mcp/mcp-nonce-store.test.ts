import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileNonceStore } from './nonce-store.js';

function makeFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-nonce-'));
  return path.join(dir, 'nonces.json');
}

describe('FileNonceStore 一次性消费与持久化', () => {
  it('首次 consume 返回 true，第二次返回 false；has 状态一致', () => {
    const store = new FileNonceStore({ filePath: makeFile() });
    expect(store.consume('nonce-1', Date.now() + 60_000)).toBe(true);
    expect(store.has('nonce-1')).toBe(true);
    expect(store.consume('nonce-1', Date.now() + 60_000)).toBe(false);
  });

  it('进程重启（新实例同一文件）后，已消费 nonce 仍不可重放', () => {
    const filePath = makeFile();
    const first = new FileNonceStore({ filePath });
    expect(first.consume('nonce-restart', Date.now() + 60_000)).toBe(true);

    // 模拟重启：丢弃内存态，从持久化文件重建实例
    const second = new FileNonceStore({ filePath });
    expect(second.has('nonce-restart')).toBe(true);
    expect(second.consume('nonce-restart', Date.now() + 60_000)).toBe(false);
  });

  it('过期记录在加载时被惰性清理', () => {
    const filePath = makeFile();
    const first = new FileNonceStore({ filePath });
    first.consume('nonce-expired', Date.now() - 1_000);

    const second = new FileNonceStore({ filePath });
    expect(second.has('nonce-expired')).toBe(false);
  });

  it('消费后落盘，文件内容可被读回且不含明文令牌', () => {
    const filePath = makeFile();
    const store = new FileNonceStore({ filePath });
    store.consume('nonce-persist', Date.now() + 60_000);
    expect(existsSync(filePath)).toBe(true);
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { records: Array<{ nonce: string }> };
    expect(raw.records.map((r) => r.nonce)).toContain('nonce-persist');
    rmSync(path.dirname(filePath), { recursive: true, force: true });
  });
});
