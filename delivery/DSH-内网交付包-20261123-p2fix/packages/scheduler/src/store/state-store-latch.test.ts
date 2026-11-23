import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from './state-store.js';
import { RestoreLatch } from '../archive/restore-latch.js';

function tempStatePath(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sched-latch-'));
  return path.join(root, 'scheduler-state.json');
}

describe('IMP-24：RestoreLatch 并入 StateStore 持久化段', () => {
  it('pending 落状态文件后，重载 StateStore + 新 latch 仍保持 pending 阻塞', () => {
    const statePath = tempStatePath();

    const store1 = new StateStore(statePath);
    store1.load();
    const latch1 = new RestoreLatch({ persistence: store1, onPersist: () => store1.persist() });
    latch1.markRestoring('sid-pending');
    store1.persist();

    // 模拟进程重启：全新 StateStore 从状态文件加载，全新 RestoreLatch 重建门闩。
    const store2 = new StateStore(statePath);
    store2.load();
    const latch2 = new RestoreLatch({ persistence: store2, onPersist: () => store2.persist() });

    expect(latch2.isPending('sid-pending')).toBe(true);
    expect(latch2.state('sid-pending')).toBe('pending');
    expect(store2.listLatch().map((e) => e.sessionId)).toContain('sid-pending');
  });

  it('ready / failed 状态与回填代次一并重建', () => {
    const statePath = tempStatePath();
    const store1 = new StateStore(statePath);
    store1.load();
    const latch1 = new RestoreLatch({ persistence: store1, onPersist: () => store1.persist() });
    latch1.markRestored('sid-ready', 'generation-7');
    latch1.markFailed('sid-failed');
    store1.persist();

    const store2 = new StateStore(statePath);
    store2.load();
    const latch2 = new RestoreLatch({ persistence: store2, onPersist: () => store2.persist() });

    expect(latch2.state('sid-ready')).toBe('ready');
    expect(latch2.generation('sid-ready')).toBe('generation-7');
    expect(latch2.state('sid-failed')).toBe('failed');
  });

  it('旧格式状态文件（无 latch 段）兼容加载，门闩为空不报错', () => {
    const statePath = tempStatePath();
    writeFileSync(
      statePath,
      JSON.stringify({
        instances: [],
        sessions: [],
        queue: [],
        updatedAt: '2026-11-23T00:00:00.000Z',
      }),
      'utf8',
    );
    const store = new StateStore(statePath);
    store.load();
    expect(store.listLatch()).toEqual([]);

    // 状态文件缺段时持久化仍可写出 latch 段。
    const latch = new RestoreLatch({ persistence: store, onPersist: () => store.persist() });
    latch.markRestoring('sid-old-format');
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as { latch?: Record<string, unknown> };
    expect(raw.latch?.['sid-old-format']).toBeDefined();
  });

  it('mark* 立即 upsert 到持久化段，不等下一次 persist 调用', () => {
    const statePath = tempStatePath();
    const store = new StateStore(statePath);
    store.load();
    const latch = new RestoreLatch({ persistence: store });
    latch.markRestoring('sid-immediate');
    expect(store.listLatch().some((e) => e.sessionId === 'sid-immediate')).toBe(true);
  });
});
