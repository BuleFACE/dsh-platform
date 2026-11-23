import { describe, expect, it } from 'vitest';
import { StateStore } from '../store/state-store.js';
import { AuditLog } from '../audit/audit-log.js';
import { PoolService, PoolQueueFullError } from './pool-service.js';
import type { SchedulerConfig } from '../config/types.js';
import { MockK8s, makeConfig, makePod, seedPool } from '../test-helpers.js';
import { podServiceName, podSuffix } from '../k8s/client.js';
import type { InstanceRecord } from '../store/state-store.js';

function buildPool(config: SchedulerConfig, mock: MockK8s, clock?: () => number) {
  const store = new StateStore(config.k8s.statePath);
  const audit = new AuditLog('');
  const pool = new PoolService({
    config,
    k8s: mock,
    store,
    audit,
    ...(clock ? { clock } : {}),
  });
  return { pool, store, audit };
}

describe('allocate 粘滞幂等', () => {
  it('同一 sessionId 多次 allocate 返回同一实例，二次 created=false', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-a-22222')]);

    const r1 = await pool.allocate('sid-1');
    const r2 = await pool.allocate('sid-1');
    expect(r1.pod).toBe(r2.pod);
    expect(r2.created).toBe(false);
    expect(store.getSession('sid-1')?.pod).toBe(r1.pod);
  });
});

describe('Pod 被杀后会话迁移重建', () => {
  it('既有实例消失后 allocate 迁移到新实例，并触发删 Pod 重建路径', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool } = buildPool(config, mock);
    const podA = makePod('warmpool-a-11111');
    const podB = makePod('warmpool-b-22222');
    await seedPool(pool, mock, [podA, podB]);

    const r1 = await pool.allocate('sid-1');
    expect(r1.pod).toBe(podA.name);

    await mock.deletePod('dsh-engine', podA.name);
    mock.pods = [podB];
    await pool.reconcile();

    const r2 = await pool.allocate('sid-1');
    expect(r2.pod).toBe(podB.name);
    expect(r2.created).toBe(true);
    expect(mock.deletedPods).toContain(podA.name);
  });
});

describe('空闲 TTL 回收', () => {
  it('超过 idleTtlSeconds 的会话被回收，实例回到 free 暖池', () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const config = makeConfig();
    config.sessionPod.idleTtlSeconds = 60;
    const mock = new MockK8s();
    const { pool, store } = buildPool(config, mock, clock);

    return seedPool(pool, mock, [makePod('warmpool-a-11111')])
      .then(() => pool.allocate('sid-1'))
      .then(() => {
        now += 61_000;
        pool.reapIdle();
        expect(store.getSession('sid-1')).toBeUndefined();
        const inst = store.getInstance('warmpool-a-11111');
        expect(inst?.phase).toBe('free');
      });
  });
});

describe('IMP-23：忙会话探活豁免强删', () => {
  it('在途 turn 所在实例探活失败只标 unhealthy/受保护，不删 Pod，待忙锁释放后再巡检', async () => {
    const config = makeConfig();
    config.k8s.probeFailureThreshold = 2;
    const mock = new MockK8s();
    const store = new StateStore(config.k8s.statePath);
    const audit = new AuditLog('');
    const pool = new PoolService({
      config,
      k8s: mock,
      store,
      audit,
      probe: async () => false,
    });
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);
    await pool.allocate('sid-1', undefined, 'u1');
    pool.setBusy('sid-1', true, 300);

    await pool.probeAll();
    await pool.probeAll();

    expect(mock.deletedPods).not.toContain('warmpool-a-11111');
    expect(audit.list().some((e) => e.type === 'probe-busy-skip')).toBe(true);
    const inst = store.getInstance('warmpool-a-11111');
    expect(inst?.healthy).toBe(false);
    expect(inst?.note).toBe('probe-busy-protected');
  });
});

describe('探活失败重建', () => {
  it('连续失败达阈值后删 Pod 重建并留审计记录', async () => {
    const config = makeConfig();
    config.k8s.probeFailureThreshold = 2;
    const mock = new MockK8s();
    const store = new StateStore(config.k8s.statePath);
    const audit = new AuditLog('');
    const pool = new PoolService({
      config,
      k8s: mock,
      store,
      audit,
      probe: async () => false,
    });
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    await pool.probeAll();
    await pool.probeAll();

    expect(mock.deletedPods).toContain('warmpool-a-11111');
    expect(audit.list().some((e) => e.type === 'probe-rebuild')).toBe(true);
  });
});

describe('孤儿 Service 清理', () => {
  it('对账时删除无对应存活 Pod 的残留 Service', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    // 注入一个指向已消失 Pod 的孤儿 Service
    mock.services.push({ name: 'warmpool-a-99999', nodePort: 30999, selector: {} });
    await pool.reconcile();

    expect(mock.deletedServices).toContain('warmpool-a-99999');
  });
});

describe('Deployment 资源规格对账', () => {
  it('存量 Deployment 的 requests 与配置不一致时重新 apply（资源变更收敛）', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.k8s.memoryRequest = '64Mi';
    const { pool } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    await pool.reconcile();

    const last = mock.deployed[mock.deployed.length - 1];
    expect(last?.memoryRequest).toBe('64Mi');
    expect(last?.memoryLimit).toBe('2Gi');
  });
});

describe('IMP-26：limits 漂移纳入规格对账', () => {
  it('存量 Deployment limits 与配置不一致时重新 apply 收敛 limits', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.k8s.memoryLimit = '3Gi';
    const { pool } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    await pool.reconcile();

    const last = mock.deployed[mock.deployed.length - 1];
    expect(last?.memoryLimit).toBe('3Gi');
    expect(last?.memoryRequest).toBe('512Mi');
  });
});

describe('对账范围收敛（外名工作负载不受干扰）', () => {
  it('标签误带的外名 Pod/Service 不被纳入暖池，也不被回收或删除', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    const own = makePod('warmpool-a-11111');
    // 模拟标签选择器漏出的其他工作线 Pod/Service
    const foreignPod = makePod('dsh-engine-test-7b9789dbd-abcde', { 'dsh/revision': '' });
    foreignPod.labels = { app: 'dsh-engine-test' };
    mock.pods = [own, foreignPod];
    mock.services = [
      { name: podServiceName(own.name), nodePort: 30001, selector: {} },
      { name: 'dsh-engine-test-svc', nodePort: 30002, selector: {} },
    ];

    await pool.reconcile();

    // 外名 Pod 不进实例表
    expect(store.getInstance(foreignPod.name)).toBeUndefined();
    // 不删外名 Pod、不删外名 Service
    expect(mock.deletedPods).not.toContain(foreignPod.name);
    expect(mock.deletedServices).not.toContain('dsh-engine-test-svc');
    // 自有实例正常纳入
    expect(store.getInstance(own.name)?.pod).toBe(own.name);
  });
});

describe('rolling upgrade draining', () => {
  it('draining 实例不再分配新会话；存量会话结束后回收', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool } = buildPool(config, mock);
    const podA = makePod('warmpool-a-11111', { 'dsh/scheduler-draining': 'true' });
    const podB = makePod('warmpool-b-22222');
    await seedPool(pool, mock, [podA, podB]);

    const r = await pool.allocate('sid-1');
    expect(r.pod).toBe(podB.name);

    pool.release('sid-1');
    await pool.reconcile();

    expect(mock.deletedPods).toContain(podA.name);
    expect(mock.deletedServices).toContain('warmpool-a-11111');
  });
});

describe('单实例单活跃会话不变量', () => {
  it('一个实例只挂一个活跃会话；第二个会话无空闲实例时进入排队并 429，不共挂', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111')]);

    const r1 = await pool.allocate('sid-1', undefined, 'u1');
    expect(r1.pod).toBe('warmpool-a-11111');

    await expect(pool.allocate('sid-2', undefined, 'u2')).rejects.toBeInstanceOf(PoolQueueFullError);
    // 实例上仍只有第一个会话
    const inst = store.getInstance('warmpool-a-11111');
    expect(inst?.sessions).toEqual(['sid-1']);
    expect(store.listSessions()).toHaveLength(1);
    // 第二个会话进入队列
    expect(store.getQueued('sid-2')).toBeDefined();
  });
});

describe('三层上限与排队出队', () => {
  it('全局上限满额后排队；释放空闲实例后 FIFO 出队分配', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.sessionPod.globalMaxSessions = 1;
    const { pool, store, audit } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    await pool.allocate('sid-1', undefined, 'u1');
    await expect(pool.allocate('sid-2', undefined, 'u2')).rejects.toBeInstanceOf(PoolQueueFullError);
    expect(store.getQueued('sid-2')).toBeDefined();

    pool.release('sid-1');
    // 出队：sid-2 被分配到剩余空闲实例
    expect(store.getQueued('sid-2')).toBeUndefined();
    const sess2 = store.getSession('sid-2');
    expect(sess2?.pod).toBe('warmpool-b-22222');
    expect(audit.list().some((e) => e.type === 'dequeue')).toBe(true);
  });

  it('单用户上限：同一 userId 超上限排队，其他 userId 仍可分配', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.sessionPod.maxSessionsPerUser = 1;
    const { pool, store } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    await pool.allocate('sid-1', undefined, 'u1');
    await expect(pool.allocate('sid-2', undefined, 'u1')).rejects.toBeInstanceOf(PoolQueueFullError);
    const r3 = await pool.allocate('sid-3', undefined, 'u2');
    expect(r3.pod).toBe('warmpool-b-22222');
    expect(store.getQueued('sid-2')).toBeDefined();
  });
});

describe('忙锁豁免', () => {
  it('忙会话超过 idle TTL 不被回收；解忙后才参与 TTL 判定', () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const config = makeConfig();
    config.sessionPod.idleTtlSeconds = 60;
    const mock = new MockK8s();
    const { pool, store } = buildPool(config, mock, clock);

    return seedPool(pool, mock, [makePod('warmpool-a-11111')])
      .then(() => pool.allocate('sid-1', undefined, 'u1'))
      .then(() => {
        pool.setBusy('sid-1', true, 300);
        now += 61_000;
        pool.reapIdle();
        expect(store.getSession('sid-1')).toBeDefined();
        const inst = store.getInstance('warmpool-a-11111');
        expect(inst?.phase).toBe('bound');

        pool.setBusy('sid-1', false);
        pool.reapIdle();
        expect(store.getSession('sid-1')).toBeUndefined();
      });
  });

  it('draining 实例上的忙会话不被抢占回收', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    const podA = makePod('warmpool-a-11111', { 'dsh/scheduler-draining': 'true' });
    const podB = makePod('warmpool-b-22222');
    await seedPool(pool, mock, [podA, podB]);

    const r = await pool.allocate('sid-1', undefined, 'u1');
    expect(r.pod).toBe(podB.name);
    // 模拟存量会话原本就在 draining 实例 A 上（升级前绑定），并持忙锁
    const sess = store.getSession('sid-1')!;
    sess.pod = podA.name;
    const instB = store.getInstance(podB.name)!;
    instB.sessions = [];
    instB.phase = 'free';
    const nowIso = new Date().toISOString();
    const instA: InstanceRecord = {
      pod: podA.name,
      suffix: podSuffix(podA.name),
      nodePort: 30001,
      engineUrl: 'http://192.168.66.10:30001',
      phase: 'draining',
      sessions: ['sid-1'],
      ready: true,
      healthy: true,
      failureCount: 0,
      lastUsedAt: nowIso,
      createdAt: nowIso,
      draining: true,
      revision: 'phase1-v1',
      note: '',
      archiveStatus: 'idle',
    };
    store.upsertInstance(instA);
    pool.setBusy('sid-1', true, 300);
    mock.deletedPods = []; // 清掉 seedPool 阶段对空 draining 实例的回收记录
    await pool.reconcile();

    expect(mock.deletedPods).not.toContain(podA.name);
  });

  it('busyUntil 超时后兜底自动解锁（会话保留，不再持忙）', () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const config = makeConfig();
    config.sessionPod.busyLockTimeoutSeconds = 60;
    const mock = new MockK8s();
    const { pool, store, audit } = buildPool(config, mock, clock);

    return seedPool(pool, mock, [makePod('warmpool-a-11111')])
      .then(() => pool.allocate('sid-1', undefined, 'u1'))
      .then(() => {
        pool.setBusy('sid-1', true, 60);
        now += 61_000;
        pool.reapIdle();
        const sess = store.getSession('sid-1');
        expect(sess?.busy).toBe(false);
        expect(sess?.busyUntil).toBeNull();
        expect(audit.list().some((e) => e.type === 'busy-expire')).toBe(true);
        // 兜底解锁后会话仍在（未到 idle TTL）
        expect(sess).toBeDefined();
      });
  });
});

describe('驱逐残留不进视图/不探活', () => {
  it('非 Running（Failed/Evicted/Succeeded）Pod 不纳入实例表', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const { pool, store } = buildPool(config, mock);
    const running = makePod('warmpool-a-11111');
    const evicted = makePod('warmpool-b-22222');
    evicted.phase = 'Failed';
    const succeeded = makePod('warmpool-c-33333');
    succeeded.phase = 'Succeeded';
    mock.pods = [running, evicted, succeeded];
    await pool.reconcile();
    expect(store.getInstance(running.name)).toBeDefined();
    expect(store.getInstance(evicted.name)).toBeUndefined();
    expect(store.getInstance(succeeded.name)).toBeUndefined();
  });

  it('已不在存活集合的残留实例不被串行探活', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const store = new StateStore(config.k8s.statePath);
    const audit = new AuditLog('');
    let probes = 0;
    const pool = new PoolService({
      config,
      k8s: mock,
      store,
      audit,
      probe: async () => {
        probes += 1;
        return true;
      },
    });
    const running = makePod('warmpool-a-11111');
    await seedPool(pool, mock, [running]);
    // 手动塞入一个已不在存活集合的残留实例（两次对账之间的窗口）
    store.upsertInstance({
      pod: 'warmpool-stale-99999',
      suffix: 'stale-99999',
      nodePort: 30999,
      engineUrl: 'http://192.168.66.10:30999',
      phase: 'bound',
      sessions: [],
      ready: true,
      healthy: false,
      failureCount: 9,
      lastUsedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      draining: false,
      revision: 'phase1-v1',
      note: '',
    });
    const before = probes;
    await pool.probeAll();
    // 只探活存活实例；残留实例不计入探活次数
    expect(probes).toBe(before + 1);
  });
});
