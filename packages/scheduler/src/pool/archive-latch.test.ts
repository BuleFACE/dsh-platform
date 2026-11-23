import { describe, expect, it } from 'vitest';
import { StateStore } from '../store/state-store.js';
import { AuditLog } from '../audit/audit-log.js';
import { PoolService, RestorePendingError } from './pool-service.js';
import { RestoreLatch } from '../archive/restore-latch.js';
import type { SchedulerConfig } from '../config/types.js';
import { MockK8s, makeConfig, makePod, seedPool } from '../test-helpers.js';

function buildPool(config: SchedulerConfig, mock: MockK8s) {
  const store = new StateStore(config.k8s.statePath);
  const audit = new AuditLog('');
  const latch = new RestoreLatch();
  const pool = new PoolService({ config, k8s: mock, store, audit, latch });
  return { pool, store, audit, latch };
}

describe('分配链路恢复门闩（M2.6）', () => {
  it('pending 时 allocate 抛 429 等待/重试，不绑定实例、不返回 engineUrl', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store, latch } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    latch.markRestoring('sid-1');
    await expect(pool.allocate('sid-1')).rejects.toBeInstanceOf(RestorePendingError);

    // 门闩未放行：不产生会话记录，实例保持空闲
    expect(store.getSession('sid-1')).toBeUndefined();
    const inst = store.getInstance('warmpool-a-11111');
    expect(inst?.sessions).toEqual([]);
  });

  it('恢复 ready 后 allocate 放行，返回 engineUrl 与 workspaceGeneration，状态 ok', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store, latch } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    latch.markRestoring('sid-1');
    await expect(pool.allocate('sid-1')).rejects.toBeInstanceOf(RestorePendingError);

    pool.markRestoreState('sid-1', 'ready', 'gen-3');
    const result = await pool.allocate('sid-1');
    expect(result.engineUrl).toBeTruthy();
    expect(result.workspaceGeneration).toBe('gen-3');

    const sess = store.getSession('sid-1');
    expect(sess?.workspaceGeneration).toBe('gen-3');
    expect(sess?.archiveStatus).toBe('ok');
  });

  it('恢复 failed 解除阻塞，allocate 按新会话放行，状态 failing', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    pool.markRestoreState('sid-2', 'failed');
    const result = await pool.allocate('sid-2');
    expect(result.engineUrl).toBeTruthy();
    expect(result.workspaceGeneration).toBeNull();
    expect(store.getSession('sid-2')?.archiveStatus).toBe('failing');
  });

  it('status 视图暴露会话 archiveStatus/workspaceGeneration 与实例 archiveStatus', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    pool.markRestoreState('sid-3', 'ready', 'gen-9');
    await pool.allocate('sid-3');

    const status = pool.status();
    const sess = status.sessions.find((s) => s.sessionId === 'sid-3');
    expect(sess).toMatchObject({ workspaceGeneration: 'gen-9', archiveStatus: 'ok' });
    expect(status.instances[0]).toMatchObject({ archiveStatus: 'idle' });

    pool.setInstanceArchiveStatus(status.instances[0]!.pod, 'ok');
    expect(pool.status().instances[0]?.archiveStatus).toBe('ok');
  });
});
