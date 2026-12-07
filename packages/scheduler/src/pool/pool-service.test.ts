import { describe, expect, it } from 'vitest';
import { StateStore } from '../store/state-store.js';
import { AuditLog } from '../audit/audit-log.js';
import { PoolService, PoolQueueFullError, RestorePendingError } from './pool-service.js';
import { RestoreLatch } from '../archive/restore-latch.js';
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
    // 步进时钟：`promoteQueue` 按 `lastUsedAt` 升序挑实例（LRU）。真实时钟在同一毫秒内
    // 可能给两个实例盖出相同时间戳，比较器 `a < b ? -1 : 1` 对相等值两边都返回 1
    // （不是全序，见 #229），排序结果就变成任意——CI 上偶发把刚释放的 a 挑给 sid-2。
    // 这里用严格递增的假时钟把「先建 a 再建 b、sid-1 先占 a、释放后 a 变最新」固定下来。
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const clock = () => (now += 1000);
    const { pool, store, audit } = buildPool(config, mock, clock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    await pool.allocate('sid-1', undefined, 'u1');
    await expect(pool.allocate('sid-2', undefined, 'u2')).rejects.toBeInstanceOf(PoolQueueFullError);
    expect(store.getQueued('sid-2')).toBeDefined();

    pool.release('sid-1');
    // 出队：sid-2 被分配到剩余空闲实例（b 的 lastUsedAt 比刚释放的 a 更早 → LRU 先挑 b）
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
});

describe('项9：全局并发上限（跨会话 Pod 总并发）', () => {
  it('全局上限满额后，即使仍有空闲实例也排队 429；status 暴露 active/busy/queued/globalMax', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.sessionPod.globalMaxSessions = 2;
    config.warmPool.min = 0;
    config.warmPool.size = 4;
    config.warmPool.max = 8;
    mock.deploymentReplicas = 4;
    mock.deploymentReady = 4;
    const { pool, store } = buildPool(config, mock);
    await seedPool(pool, mock, [
      makePod('warmpool-a-11111'),
      makePod('warmpool-b-22222'),
      makePod('warmpool-c-33333'),
      makePod('warmpool-d-44444'),
    ]);

    await pool.allocate('sid-1', undefined, 'u1');
    await pool.allocate('sid-2', undefined, 'u2');
    // 第 3 个：虽有空闲实例 C/D，但触达全局硬上限 → 排队 429
    await expect(pool.allocate('sid-3', undefined, 'u3')).rejects.toBeInstanceOf(PoolQueueFullError);

    const status = pool.status();
    expect(status.pool.active).toBe(2);
    expect(status.pool.globalMax).toBe(2);
    expect(status.pool.queued).toBe(1);
    // 空闲实例仍在池内，只是全局上限挡住新会话
    expect(store.listInstances().filter((i) => i.sessions.length === 0)).toHaveLength(2);
  });

  it('全局计数随状态段持久化：调度器重启重载后仍守住上限', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.sessionPod.globalMaxSessions = 1;
    const store1 = new StateStore(config.k8s.statePath);
    const audit1 = new AuditLog('');
    const pool1 = new PoolService({ config, k8s: mock, store: store1, audit: audit1 });
    await seedPool(pool1, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);
    await pool1.allocate('sid-1', undefined, 'u1');
    store1.persist();

    // 模拟调度器重启：新 store 从状态文件重载，新 PoolService
    const store2 = new StateStore(config.k8s.statePath);
    store2.load();
    const audit2 = new AuditLog('');
    const pool2 = new PoolService({ config, k8s: mock, store: store2, audit: audit2 });
    await pool2.reconcile();

    // 重载后活跃会话仍计入全局上限，第二会话排队
    await expect(pool2.allocate('sid-2', undefined, 'u2')).rejects.toBeInstanceOf(PoolQueueFullError);
    expect(store2.getQueued('sid-2')).toBeDefined();
    expect(pool2.status().pool.active).toBe(1);
  });
});

describe('项9：对账循环驱动水位扩缩（2↔8）', () => {
  it('高压对账触发扩容 2→4；排空后连续低压观测缩容回到基线 2', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.warmPool.min = 2;
    config.warmPool.size = 2;
    config.warmPool.max = 8;
    config.autoscaler.scaleUpStep = 2;
    config.autoscaler.scaleDownStep = 1;
    config.autoscaler.scaleDownStreak = 2;
    config.autoscaler.scaleUpCooldownSeconds = 0;
    config.autoscaler.scaleDownCooldownSeconds = 0;
    mock.deploymentReplicas = 2;
    mock.deploymentReady = 2;
    const { pool, store, audit } = buildPool(config, mock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    // 占满 2 实例，再压一个排队会话 → 高压
    await pool.allocate('sid-1', undefined, 'u1');
    await pool.allocate('sid-2', undefined, 'u2');
    await expect(pool.allocate('sid-3', undefined, 'u3')).rejects.toBeInstanceOf(PoolQueueFullError);

    await pool.reconcile();
    expect(mock.scaled.some(([, r]) => r === 4)).toBe(true);
    expect(audit.list().some((e) => e.type === 'autoscaler-scale-up')).toBe(true);
    expect(pool.status().pool.desiredReplicas).toBe(4);
    expect(pool.status().pool.autoscaler.action).toBe('scale-up');

    // 排空全部会话（含排队出队的 sid-3）
    pool.release('sid-1');
    pool.release('sid-2');
    const sid3 = store.getSession('sid-3');
    if (sid3) pool.release('sid-3');

    // 缩容防抖 2 轮：第 1 轮 hold 累计低压（不缩），第 2 轮缩 4→3；再一轮 3→2
    await pool.reconcile();
    expect(audit.list().some((e) => e.type === 'autoscaler-scale-down')).toBe(false);
    await pool.reconcile();
    expect(mock.scaled.some(([, r]) => r === 3)).toBe(true);
    await pool.reconcile();
    expect(mock.scaled.some(([, r]) => r === 2)).toBe(true);
    expect(pool.status().pool.desiredReplicas).toBe(2);
  });

  it('扩容出新实例后，对账兜底把排队会话自动出队（无需下一个新请求触发）', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    config.warmPool.min = 2;
    config.warmPool.size = 2;
    config.warmPool.max = 8;
    mock.deploymentReplicas = 2;
    mock.deploymentReady = 2;
    const { pool, store, audit } = buildPool(config, mock);
    const podA = makePod('warmpool-a-11111');
    const podB = makePod('warmpool-b-22222');
    await seedPool(pool, mock, [podA, podB]);

    await pool.allocate('sid-1', undefined, 'u1');
    await pool.allocate('sid-2', undefined, 'u2');
    await expect(pool.allocate('sid-3', undefined, 'u3')).rejects.toBeInstanceOf(PoolQueueFullError);
    expect(store.getQueued('sid-3')).toBeDefined();

    // 扩容后新实例 C 进入集群视图；探活通过后标记 healthy
    const podC = makePod('warmpool-c-33333');
    mock.pods = [podA, podB, podC];
    mock.services.push({ name: podServiceName(podC.name), nodePort: 30002, selector: {} });
    await pool.reconcile();
    const instC = store.getInstance(podC.name);
    expect(instC).toBeDefined();
    instC!.healthy = true;

    // 再一轮对账：兜底出队把 sid-3 绑到 C，全程没有再调用 allocate
    await pool.reconcile();
    expect(store.getQueued('sid-3')).toBeUndefined();
    const sess3 = store.getSession('sid-3');
    expect(sess3?.pod).toBe(podC.name);
    expect(audit.list().some((e) => e.type === 'dequeue')).toBe(true);
  });

  it('扩容冷却期内重复高压不二次扩容（对账防抖/冷却落地到 k8s 调用）', async () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const mock = new MockK8s();
    const config = makeConfig();
    config.warmPool.min = 2;
    config.warmPool.size = 2;
    config.warmPool.max = 8;
    config.autoscaler.scaleUpCooldownSeconds = 30;
    config.autoscaler.scaleUpStep = 2;
    mock.deploymentReplicas = 2;
    const { pool } = buildPool(config, mock, clock);
    await seedPool(pool, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);

    await pool.allocate('sid-1', undefined, 'u1');
    await pool.allocate('sid-2', undefined, 'u2');
    await expect(pool.allocate('sid-3', undefined, 'u3')).rejects.toBeInstanceOf(PoolQueueFullError);

    await pool.reconcile();
    const scalesAfterFirst = mock.scaled.length;
    now += 10_000; // 冷却 30s 内
    await pool.reconcile();
    expect(mock.scaled.length).toBe(scalesAfterFirst); // 冷却内不重复 scale
    expect(pool.status().pool.autoscaler.action).toBe('hold');
  });
});

describe('项9：降冷唤醒状态恢复', () => {
  function bootStore(config: SchedulerConfig) {
    const store = new StateStore(config.k8s.statePath);
    store.load();
    const latch = new RestoreLatch({ persistence: store, onPersist: () => store.persist() });
    const audit = new AuditLog('');
    return { store, latch, audit };
  }

  it('调度器重启后粘滞返回，工作区代次/归档状态/归属用户不丢', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const first = bootStore(config);
    const pool1 = new PoolService({ config, k8s: mock, store: first.store, audit: first.audit, latch: first.latch });
    await seedPool(pool1, mock, [makePod('warmpool-a-11111')]);
    first.latch.markRestored('sid-1', 'generation-7');
    const r1 = await pool1.allocate('sid-1', undefined, 'u1');
    expect(r1.workspaceGeneration).toBe('generation-7');
    first.store.persist();

    // 模拟调度器冷启动：全新 store/latch/pool 从状态文件重建
    const second = bootStore(config);
    const pool2 = new PoolService({ config, k8s: mock, store: second.store, audit: second.audit, latch: second.latch });
    await pool2.reconcile();

    const r2 = await pool2.allocate('sid-1');
    expect(r2.created).toBe(false);
    expect(r2.pod).toBe(r1.pod);
    expect(r2.workspaceGeneration).toBe('generation-7');
    const sess = second.store.getSession('sid-1');
    expect(sess?.userId).toBe('u1');
    expect(sess?.archiveStatus).toBe('ok');
  });

  it('旧实例 draining/不可用后迁移到新实例，工作区代次/归档状态/用户随会话记录保留', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const first = bootStore(config);
    const pool1 = new PoolService({ config, k8s: mock, store: first.store, audit: first.audit, latch: first.latch });
    await seedPool(pool1, mock, [makePod('warmpool-a-11111'), makePod('warmpool-b-22222')]);
    first.latch.markRestored('sid-1', 'generation-3');
    await pool1.allocate('sid-1', undefined, 'u1');
    first.store.persist();

    // 冷启动：旧实例 A 已标 draining（旧模板/摘除），会话记录仍在调度器状态盘上
    mock.pods = [
      makePod('warmpool-a-11111', { 'dsh/scheduler-draining': 'true' }),
      makePod('warmpool-b-22222'),
    ];
    const second = bootStore(config);
    const pool2 = new PoolService({ config, k8s: mock, store: second.store, audit: second.audit, latch: second.latch });
    await pool2.reconcile();

    const r2 = await pool2.allocate('sid-1');
    expect(r2.pod).toBe('warmpool-b-22222');
    expect(r2.created).toBe(true);
    expect(r2.workspaceGeneration).toBe('generation-3');
    const sess = second.store.getSession('sid-1');
    expect(sess?.archiveStatus).toBe('ok');
    expect(sess?.userId).toBe('u1');
  });

  it('pending 门闩跨重启仍阻塞 allocate：恢复未完成不放行到空工作区', async () => {
    const mock = new MockK8s();
    const config = makeConfig();
    const first = bootStore(config);
    first.latch.markRestoring('sid-pending');
    first.store.persist();

    const second = bootStore(config);
    const pool2 = new PoolService({ config, k8s: mock, store: second.store, audit: second.audit, latch: second.latch });
    await seedPool(pool2, mock, [makePod('warmpool-a-11111')]);

    await expect(pool2.allocate('sid-pending')).rejects.toBeInstanceOf(RestorePendingError);
    expect(second.latch.isPending('sid-pending')).toBe(true);
  });
});

describe('驱逐残留不进视图/不探活', () => {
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
