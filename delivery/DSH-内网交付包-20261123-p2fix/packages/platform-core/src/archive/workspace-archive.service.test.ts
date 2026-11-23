import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { LocalArchiveStore } from './local-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import { packTar } from './tar-codec.js';
import type { ArchiveManifest, ArchiveStore } from './archive.types.js';

interface Harness {
  root: string;
  workspaceRoot: string;
  stateRoot: string;
  storeRoot: string;
  store: LocalArchiveStore;
  service: WorkspaceArchiveService;
}

function setup(opts: { maxArchiveBytes?: number; retainedGenerations?: number } = {}): Harness {
  const root = mkdtempSync(path.join(os.tmpdir(), 'arch-svc-'));
  const workspaceRoot = path.join(root, 'workspace');
  const stateRoot = path.join(root, 'state');
  const storeRoot = path.join(root, 'store');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  const store = new LocalArchiveStore({ root: storeRoot });
  const service = new WorkspaceArchiveService({
    workspaceRoot,
    stateRoot,
    store,
    maxArchiveBytes: opts.maxArchiveBytes ?? 200 * 1024 * 1024,
    retainedGenerations: opts.retainedGenerations ?? 10,
  });
  return { root, workspaceRoot, stateRoot, storeRoot, store, service };
}

function seedFile(base: string, rel: string, content: string): void {
  const abs = path.join(base, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

/**
 * 宿主 fs 删除能力探测：部分本地环境（Node24 + 过滤驱动）下 rmSync/unlinkSync 静默不删。
 * 探测失败时跳过“清理后目录不存在”类断言；核心不变量（目标工作区无残留）仍照常断言。
 */
function fsDeleteWorks(root: string): boolean {
  const probe = path.join(root, `del-probe-${process.pid}`);
  writeFileSync(probe, 'x');
  rmSync(probe, { force: true });
  return !existsSync(probe);
}

describe('WorkspaceArchiveService 打包排除规则', () => {
  it('① 排除 node_modules/ .git/ 缓存目录，保留工作区文件与会话状态 jsonl', async () => {
    const h = setup();
    const sid = 'sid-excl';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'hello-work');
    seedFile(h.workspaceRoot, `${sid}/out/o.txt`, 'hello-out');
    seedFile(h.workspaceRoot, `${sid}/work/node_modules/dep/index.js`, 'npm-dep');
    seedFile(h.workspaceRoot, `${sid}/.git/config`, 'git-config');
    seedFile(h.workspaceRoot, `${sid}/work/.cache/c.bin`, 'cache-bin');
    seedFile(h.workspaceRoot, `${sid}/work/__pycache__/x.pyc`, 'pyc');
    seedFile(h.stateRoot, `${sid}/session.jsonl`, '{"turn":1}');

    const res = await h.service.archive(sid);
    expect(res.mode).toBe('full');
    const paths = res.files.map((f) => f.path);
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(paths.some((p) => p.includes('.git'))).toBe(false);
    expect(paths.some((p) => p.includes('.cache'))).toBe(false);
    expect(paths.some((p) => p.includes('__pycache__'))).toBe(false);
    expect(paths).toContain('work/a.txt');
    expect(paths).toContain('out/o.txt');
    expect(res.files.some((f) => f.namespace === 'session-state' && f.path === 'session.jsonl')).toBe(true);
  });
});

describe('WorkspaceArchiveService 超限降级', () => {
  it('② 原始体积超阈值时只打包 out/，工作区其余文件与状态目录不进归档', async () => {
    const h = setup({ maxArchiveBytes: 100 });
    const sid = 'sid-large';
    seedFile(h.workspaceRoot, `${sid}/work/big.txt`, 'x'.repeat(500));
    seedFile(h.workspaceRoot, `${sid}/out/result.txt`, 'small-result');
    seedFile(h.stateRoot, `${sid}/session.jsonl`, 'state-line');

    const res = await h.service.archive(sid);
    expect(res.mode).toBe('partial-out-only');
    expect(res.rawBytes).toBeGreaterThan(100);
    expect(res.files.length).toBe(1);
    expect(res.files[0]).toMatchObject({ namespace: 'workspace', path: 'out/result.txt' });
  });
});

describe('WorkspaceArchiveService 代次与完整代选取', () => {
  it('③ 代次递增；不完整代（缺清单）被跳过，restore 取最新完整代', async () => {
    const h = setup();
    const sid = 'sid-gen';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'v1');
    const g1 = await h.service.archive(sid);
    expect(g1.generation).toBe(1);

    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'v2');
    const g2 = await h.service.archive(sid);
    expect(g2.generation).toBe(2);

    // 崩溃窗口残留：只写载荷、不落清单 → 不完整代
    const genDir = path.join(h.storeRoot, 'generations', sid);
    writeFileSync(path.join(genDir, '3.tar.zst'), Buffer.from('partial-payload'));

    const list = await h.service.listGenerations(sid);
    expect(list.map((g) => g.generation)).toEqual([1, 2, 3]);
    expect(list.find((g) => g.generation === 3)?.complete).toBe(false);

    const restored = await h.service.restore(sid);
    expect(restored.restored).toBe(true);
    expect(restored.generation).toBe(2);
  });
});

describe('WorkspaceArchiveService 恢复回退', () => {
  it('④ 最新完整代校验失败时回退上一完整代，fallbackUsed=true', async () => {
    const h = setup();
    const sid = 'sid-fallback';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-1-content');
    await h.service.archive(sid);

    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-2-content');
    await h.service.archive(sid);

    // 损坏第 2 代载荷：checksum 校验必然失败
    writeFileSync(path.join(h.storeRoot, 'generations', sid, '2.tar.zst'), Buffer.from('corrupted-payload'));

    const res = await h.service.restore(sid);
    expect(res.restored).toBe(true);
    expect(res.generation).toBe(1);
    expect(res.fallbackUsed).toBe(true);
    // 回退恢复的是第 1 代内容
    expect(readFileSync(path.join(h.workspaceRoot, sid, 'work', 'a.txt'), 'utf8')).toBe('gen-1-content');
  });
});

describe('WorkspaceArchiveService 失败口径', () => {
  it('⑥ listGenerations 失败不阻塞：返回空列表并置 archiveStatus=failing', async () => {
    const h = setup();
    const failingStore: ArchiveStore = {
      async putGeneration(): Promise<void> {
        throw new Error('store unavailable');
      },
      async readGeneration(): Promise<null> {
        return null;
      },
      async listGenerations(): Promise<[]> {
        throw new Error('list boom');
      },
      async putArtifact() {
        throw new Error('store unavailable');
      },
      async pruneGenerations() {
        return { deleted: 0, tombstoned: 0, failures: [] };
      },
      async gcTombstones() {
        return { deleted: 0, tombstoned: 0, failures: [] };
      },
    };
    const service = new WorkspaceArchiveService({
      workspaceRoot: h.workspaceRoot,
      stateRoot: h.stateRoot,
      store: failingStore,
      maxArchiveBytes: 200 * 1024 * 1024,
      retainedGenerations: 10,
    });

    const list = await service.listGenerations('sid-fail');
    expect(list).toEqual([]);
    expect(service.getStatus('sid-fail')).toBe('failing');
  });

  it('archive 失败置 failing 状态并上抛，由端点/钩子层兜底', async () => {
    const h = setup();
    seedFile(h.workspaceRoot, 'sid-fail/work/a.txt', 'x');
    const failingStore: ArchiveStore = {
      async putGeneration(): Promise<void> {
        throw new Error('write boom');
      },
      async readGeneration(): Promise<null> {
        return null;
      },
      async listGenerations(): Promise<[]> {
        return [];
      },
      async putArtifact() {
        throw new Error('write boom');
      },
      async pruneGenerations() {
        return { deleted: 0, tombstoned: 0, failures: [] };
      },
      async gcTombstones() {
        return { deleted: 0, tombstoned: 0, failures: [] };
      },
    };
    const service = new WorkspaceArchiveService({
      workspaceRoot: h.workspaceRoot,
      stateRoot: h.stateRoot,
      store: failingStore,
      maxArchiveBytes: 200 * 1024 * 1024,
      retainedGenerations: 10,
    });

    await expect(service.archive('sid-fail')).rejects.toThrow('write boom');
    expect(service.getStatus('sid-fail')).toBe('failing');
  });
});

describe('WorkspaceArchiveService 代次保留', () => {
  it('归档成功后仅保留最近 retainedGenerations 代', async () => {
    const h = setup({ retainedGenerations: 2 });
    const sid = 'sid-retain';
    for (let i = 1; i <= 3; i += 1) {
      seedFile(h.workspaceRoot, `${sid}/work/a.txt`, `gen-${i}`);
      await h.service.archive(sid);
    }
    const list = await h.service.listGenerations(sid);
    expect(list.map((g) => g.generation)).toEqual([2, 3]);
  });
});

describe('BLK-6：解压中途失败不留半写残留，回退完整上一代', () => {
  it('最新代解压抛错后，目标工作区无 leak/越界残留，且不含暂存/备份目录', async () => {
    const h = setup();
    const sid = 'sid-half-fix';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-1-content');
    await h.service.archive(sid);

    // 手工构造第 2 代：条目 1 正常写 leak.txt；条目 2 路径越界，解压到条目 1 后抛错。
    const tar = packTar([
      { name: 'workspace/leak.txt', content: Buffer.from('g2-leftover') },
      { name: 'workspace/../../escape.txt', content: Buffer.from('escaped') },
    ]);
    const payload = zstdCompressSync(tar);
    const manifest: ArchiveManifest = {
      sessionId: sid,
      generation: 2,
      mode: 'full',
      createdAt: '2026-11-23T00:00:00.000Z',
      checksum: createHash('sha256').update(payload).digest('hex'),
      files: [
        { path: 'leak.txt', namespace: 'workspace', size: 11 },
        { path: '../../escape.txt', namespace: 'workspace', size: 7 },
      ],
      rawBytes: 18,
      archiveBytes: payload.length,
      complete: true,
    };
    await h.store.putGeneration(sid, manifest, payload);

    const res = await h.service.restore(sid);
    expect(res.restored).toBe(true);
    expect(res.generation).toBe(1);
    expect(res.fallbackUsed).toBe(true);

    // 无半写残留：leak.txt / escape 均不存在；上一代完整内容回退到位。
    expect(existsSync(path.join(h.workspaceRoot, sid, 'leak.txt'))).toBe(false);
    expect(existsSync(path.join(h.workspaceRoot, sid, '..', 'escape.txt'))).toBe(false);
    expect(readFileSync(path.join(h.workspaceRoot, sid, 'work', 'a.txt'), 'utf8')).toBe('gen-1-content');

    // 暂存目录与备份目录均已清理（宿主删除被拦截的环境下跳过该存在性断言）。
    if (fsDeleteWorks(h.root)) {
      const siblings = readdirSync(h.workspaceRoot);
      expect(siblings.some((n) => n.startsWith('.restore-stage-'))).toBe(false);
      const targetEntries = existsSync(path.join(h.workspaceRoot, sid))
        ? readdirSync(path.join(h.workspaceRoot, sid))
        : [];
      expect(targetEntries.some((n) => n.includes('.old-'))).toBe(false);
    } else {
      console.warn('[env] 宿主 fs 删除被拦截，暂存/备份目录清理断言跳过');
    }
  });

  it('成功恢复以整代快照替换目标：快照之后产生的未归档文件不被增量叠加', async () => {
    const h = setup();
    const sid = 'sid-swap';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-1-content');
    await h.service.archive(sid);

    // 快照之后才出现的未归档文件（不在任何归档代内）。
    seedFile(h.workspaceRoot, `${sid}/work/stale.txt`, 'stale-from-before');
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-2-content');
    await h.service.archive(sid);

    const res = await h.service.restore(sid, 1);
    expect(res.restored).toBe(true);
    expect(res.generation).toBe(1);
    expect(existsSync(path.join(h.workspaceRoot, sid, 'work', 'stale.txt'))).toBe(false);
    expect(readFileSync(path.join(h.workspaceRoot, sid, 'work', 'a.txt'), 'utf8')).toBe('gen-1-content');
  });
});

describe('IMP-9：清单 HMAC 摘要独立校验，篡改清单回退上一代', () => {
  it('载荷+清单共改但摘要未重算时，该代被跳过并回退完整上一代', async () => {
    const h = setup();
    const sid = 'sid-digest';
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-1-content');
    await h.service.archive(sid);
    seedFile(h.workspaceRoot, `${sid}/work/a.txt`, 'gen-2-content');
    await h.service.archive(sid);

    // 直接改写第 2 代清单内容（rawBytes 被改），manifestDigest 仍是旧值 → 摘要校验失败。
    const manifestFile = path.join(h.storeRoot, 'generations', sid, '2.manifest.json');
    const raw = JSON.parse(readFileSync(manifestFile, 'utf8')) as ArchiveManifest;
    raw.rawBytes = 999_999;
    writeFileSync(manifestFile, JSON.stringify(raw), 'utf8');

    const res = await h.service.restore(sid);
    expect(res.restored).toBe(true);
    // 摘要校验在候选筛选阶段拒绝被篡改的第 2 代，直接回到完整第 1 代。
    expect(res.generation).toBe(1);
    expect(readFileSync(path.join(h.workspaceRoot, sid, 'work', 'a.txt'), 'utf8')).toBe('gen-1-content');
  });
});

describe('IMP-11：同会话 archive/restore 串行锁', () => {
  it('并发两次 restore 时，底层 store 在飞请求不重叠', async () => {
    const h = setup();
    seedFile(h.workspaceRoot, 'sid-lock/work/a.txt', 'locked');
    await h.service.archive('sid-lock');

    let inFlight = 0;
    let maxInFlight = 0;
    const gated: ArchiveStore = {
      putGeneration: (sid, manifest, payload) => h.store.putGeneration(sid, manifest, payload),
      readGeneration: (sid, gen) => h.store.readGeneration(sid, gen),
      putArtifact: (sid, rel, data) => h.store.putArtifact(sid, rel, data),
      pruneGenerations: (sid, retain) => h.store.pruneGenerations(sid, retain),
      gcTombstones: (sid) => h.store.gcTombstones(sid),
      async listGenerations(sessionId: string) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await h.store.listGenerations(sessionId);
        } finally {
          inFlight -= 1;
        }
      },
    };
    const service = new WorkspaceArchiveService({
      workspaceRoot: h.workspaceRoot,
      stateRoot: h.stateRoot,
      store: gated,
      maxArchiveBytes: 200 * 1024 * 1024,
      retainedGenerations: 10,
    });

    await Promise.all([service.restore('sid-lock'), service.restore('sid-lock')]);
    expect(maxInFlight).toBe(1);
  });
});
