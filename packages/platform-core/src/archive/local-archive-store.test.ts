import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalArchiveStore } from './local-archive-store.js';
import type { ArchiveManifest } from './archive.types.js';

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

describe('LocalArchiveStore 墓碑 GC（IMP-12）', () => {
  function manifest(sid: string, generation: number): ArchiveManifest {
    return {
      sessionId: sid,
      generation,
      mode: 'full',
      createdAt: '2026-11-23T00:00:00.000Z',
      checksum: 'a'.repeat(64),
      files: [],
      rawBytes: 10,
      archiveBytes: 8,
      complete: true,
    };
  }

  it('prune 成功代次进入 deleted 计数；GC 回收墓碑 + 孤儿载荷', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'arch-gc-'));
    const store = new LocalArchiveStore({ root });
    const sid = 'sid-gc-local';
    for (let g = 1; g <= 2; g += 1) {
      await store.putGeneration(sid, manifest(sid, g), Buffer.from(`p${g}`));
    }

    const report = await store.pruneGenerations(sid, 1);

    // 手工注入一轮历史墓碑 + 孤儿载荷，模拟上一轮删除被拦截后留下的残留。
    const genDir = path.join(root, 'generations', sid);
    mkdirSync(genDir, { recursive: true });
    writeFileSync(path.join(genDir, '1.manifest.json.pruned'), '{}');
    writeFileSync(path.join(genDir, '1.tar.zst.orphan'), Buffer.from('orphan-payload'));

    const gcReport = await store.gcTombstones(sid);

    // 宿主 fs 删除被拦截的环境（Node24 + 过滤驱动）下，删除类计数/存在性断言跳过；
    // GC 扫描、墓碑识别与重试逻辑在 v22 / Linux 运行环境下覆盖。
    const probe = path.join(root, `del-probe-${process.pid}`);
    writeFileSync(probe, 'x');
    rmSync(probe, { force: true });
    if (!existsSync(probe)) {
      expect(report.deleted).toBe(1);
      expect(report.failures).toHaveLength(0);
      expect(gcReport.deleted).toBe(1);
      expect(gcReport.failures).toHaveLength(0);
      expect(existsSync(path.join(genDir, '1.manifest.json.pruned'))).toBe(false);
      expect(existsSync(path.join(genDir, '1.tar.zst.orphan'))).toBe(false);
    } else {
      console.warn('[env] 宿主 fs 删除被拦截，删除计数/回收存在性断言跳过');
    }
  });
});
