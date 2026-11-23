import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalArchiveStore } from './local-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import type { ArchiveStore } from './archive.types.js';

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
      async pruneGenerations(): Promise<void> {},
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
      async pruneGenerations(): Promise<void> {},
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
