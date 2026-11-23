import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalArchiveStore } from './local-archive-store.js';

function setup(): LocalArchiveStore {
  const root = mkdtempSync(path.join(os.tmpdir(), 'arch-store-'));
  return new LocalArchiveStore({ root });
}

describe('LocalArchiveStore 产物去重', () => {
  it('⑤ 相同内容第二次上传命中既有条目，引用稳定不变；不同内容引用不同', async () => {
    const store = setup();

    const first = await store.putArtifact('sid-1', 'out/a.txt', Buffer.from('hello-content'));
    expect(first.deduplicated).toBe(false);
    expect(first.ref).toMatch(/^file:\/\//);

    const second = await store.putArtifact('sid-1', 'out/a-copy.txt', Buffer.from('hello-content'));
    expect(second.deduplicated).toBe(true);
    expect(second.ref).toBe(first.ref);
    expect(second.checksum).toBe(first.checksum);

    const other = await store.putArtifact('sid-1', 'out/b.txt', Buffer.from('other-content'));
    expect(other.deduplicated).toBe(false);
    expect(other.ref).not.toBe(first.ref);
  });

  it('产物路径含 .. 或绝对路径被拒绝', async () => {
    const store = setup();
    await expect(store.putArtifact('sid-1', '../escape.txt', Buffer.from('x'))).rejects.toThrow();
    await expect(store.putArtifact('sid-1', '/etc/passwd', Buffer.from('x'))).rejects.toThrow();
  });
});
