import type { SchedulerConfig } from '../config/types.js';
import type { K8sClient, PodInfo, DeploymentInfo } from '../k8s/client.js';
import { WARMPOOL_SELECTOR, podServiceName, podSuffix, isOwnResourceName } from '../k8s/client.js';
import type { ArchiveStatus, InstanceRecord, SessionRecord, StateStore } from '../store/state-store.js';
import type { AuditLog } from '../audit/audit-log.js';
import { RestoreLatch, type LatchState } from '../archive/restore-latch.js';
import { PoolAutoscaler, type AutoscalerDecision } from './autoscaler.js';

export class SchedulerError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'SchedulerError';
  }
}

export class PoolExhaustedError extends SchedulerError {
  constructor() {
    super(503, 'warm pool exhausted: no free instance available', 'POOL_EXHAUSTED');
  }
}

export class PoolQueueFullError extends SchedulerError {
  constructor(public readonly retryAfterSeconds: number) {
    super(429, 'pool queue full: retry later', 'POOL_QUEUE_FULL');
  }
}

/** 会话工作区恢复未完成：allocate 返回等待/重试语义，不给出 engineUrl。 */
export class RestorePendingError extends SchedulerError {
  constructor(public readonly retryAfterSeconds: number) {
    super(429, 'session workspace restore pending: retry after restore completes', 'SESSION_RESTORE_PENDING');
  }
}

export interface AllocResult {
  sessionId: string;
  pod: string;
  engineUrl: string;
  created: boolean;
  /** 会话工作区代次；未恢复/新会话为 null。 */
  workspaceGeneration: string | null;
}

export interface PoolStatusSession {
  sessionId: string;
  pod: string;
  lastUsedAt: string;
  busy: boolean;
  userId: string;
  workspaceGeneration: string | null;
  archiveStatus: ArchiveStatus;
}

export interface PoolStatusInstance {
  pod: string;
  archiveStatus: ArchiveStatus;
}

export interface PoolStatus {
  pool: {
    min: number;
    max: number;
    ready: number;
    /** 全局活跃会话数（跨会话 Pod 总并发，持久化口径）。 */
    active: number;
    /** 持忙锁的在途 turn 数。 */
    busy: number;
    /** 当前排队会话数。 */
    queued: number;
    /** 全局并发硬上限（globalMaxSessions）。 */
    globalMax: number;
    /** 扩缩容决策引擎期望副本数。 */
    desiredReplicas: number;
    autoscaler: {
      enabled: boolean;
      action: AutoscalerDecision['action'] | 'unknown';
      reason: string;
      upStreak: number;
      downStreak: number;
    };
  };
  sessions: PoolStatusSession[];
  instances: PoolStatusInstance[];
  queue: Array<{ sessionId: string; userId: string; queuedAt: string }>;
}

interface ProbeDeps {
  config: SchedulerConfig;
  k8s: K8sClient;
  store: StateStore;
  audit: AuditLog;
  latch?: RestoreLatch;
  clock?: () => number;
  probe?: (url: string, timeoutMs: number) => Promise<boolean>;
  /** 注入扩缩容引擎（单测可替换）；缺省按配置与状态段构建。 */
  autoscaler?: PoolAutoscaler;
}

async function defaultProbe(url: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class PoolService {
  private readonly config: SchedulerConfig;
  private readonly k8s: K8sClient;
  private readonly store: StateStore;
  private readonly audit: AuditLog;
  private readonly latch: RestoreLatch;
  private readonly clock: () => number;
  private readonly probe: (url: string, timeoutMs: number) => Promise<boolean>;
  private readonly autoscaler: PoolAutoscaler;
  /** 最近一轮对账的扩缩容决策（status 复核用）。 */
  private lastDecision: AutoscalerDecision | null = null;
  /** 最近一次对账的存活 Pod 集合（allocate 粘滞/迁移判定依据）。 */
  private readonly livePods = new Set<string>();

  constructor(deps: ProbeDeps) {
    this.config = deps.config;
    this.k8s = deps.k8s;
    this.store = deps.store;
    this.audit = deps.audit;
    this.latch = deps.latch ?? new RestoreLatch();
    this.clock = deps.clock ?? (() => Date.now());
    this.probe = deps.probe ?? defaultProbe;
    this.autoscaler =
      deps.autoscaler ??
      new PoolAutoscaler({
        config: this.config.autoscaler,
        warmPool: this.config.warmPool,
        persistence: this.store,
        clock: this.clock,
      });
  }

  private isoNow(): string {
    return new Date(this.clock()).toISOString();
  }

  // ---------------------------------------------------------------- allocate

  async allocate(sessionId: string, _affinity?: string, userId = ''): Promise<AllocResult> {
    if (!sessionId) throw new SchedulerError(400, 'sessionId 必填');

    // 恢复门闩：工作区恢复未完成前不返回 engineUrl，按等待/重试语义抛 429。
    if (this.latch.isPending(sessionId)) {
      this.audit.record('restore-pending', '会话工作区恢复中，allocate 等待重试', { sessionId });
      throw new RestorePendingError(this.config.sessionPod.queueRetryAfterSeconds);
    }

    const existing = this.store.getSession(sessionId);

    // 冷唤醒迁移保留段：旧实例摘除前先留存工作区代次/归档状态/归属用户，
    // Pod 回收或调度器重启后重新分配时不丢会话状态（门闩 ready 回填的新代次优先）。
    const carried = {
      workspaceGeneration: existing?.workspaceGeneration ?? null,
      archiveStatus: existing?.archiveStatus ?? 'idle' as ArchiveStatus,
      userId: existing?.userId ?? '',
    };

    if (existing) {
      const inst = this.store.getInstance(existing.pod);
      // 忙会话豁免 draining 抢占：实例虽 draining，但会话持忙锁时不迁移。
      const sticky = inst && this.livePods.has(inst.pod) && inst.healthy && (!inst.draining || existing.busy);
      if (sticky) {
        existing.lastUsedAt = this.isoNow();
        if (userId) existing.userId = userId;
        inst.lastUsedAt = this.isoNow();
        this.audit.record('sticky', '同 sessionId 粘滞返回既有实例', { sessionId, pod: inst.pod });
        this.store.persist();
        return {
          sessionId,
          pod: inst.pod,
          engineUrl: inst.engineUrl,
          created: false,
          workspaceGeneration: existing.workspaceGeneration,
        };
      }
      this.audit.record('migrate', '既有实例不可用，会话迁移到新实例（保留工作区代次/归档状态）', {
        sessionId,
        pod: existing.pod,
        detail: { workspaceGeneration: carried.workspaceGeneration, archiveStatus: carried.archiveStatus },
      });
      this.detach(existing);
      this.store.removeSession(sessionId);
    }

    // 有空闲实例时优先服务 FIFO 队列中的排队会话。
    this.promoteQueue();

    const candidates = this.freeCandidates();
    const active = this.store.listSessions();
    const overGlobal = this.globalCapReached(active);
    const overUser =
      Boolean(userId) &&
      active.filter((s) => s.userId && s.userId === userId).length >= this.config.sessionPod.maxSessionsPerUser;

    if (candidates.length === 0 || overGlobal || overUser) {
      this.enqueue(sessionId, userId);
    }

    // LRU：最久未活动的空闲实例优先分配
    candidates.sort((a, b) => (a.lastUsedAt < b.lastUsedAt ? -1 : 1));
    const inst = candidates[0];
    if (!inst) throw new PoolExhaustedError();
    this.bindInstance(inst, sessionId);

    const record: SessionRecord = {
      sessionId,
      pod: inst.pod,
      engineUrl: inst.engineUrl,
      createdAt: this.isoNow(),
      lastUsedAt: this.isoNow(),
      userId: userId || carried.userId,
      busy: false,
      busyUntil: null,
      workspaceGeneration: this.latch.generation(sessionId) ?? carried.workspaceGeneration,
      archiveStatus: this.resolveArchiveStatus(sessionId, carried.archiveStatus),
    };
    this.store.upsertSession(record);
    this.audit.record('allocate', '分配暖池实例', {
      sessionId,
      pod: inst.pod,
      detail: { engineUrl: inst.engineUrl, userId: record.userId, workspaceGeneration: record.workspaceGeneration },
    });
    this.store.persist();
    return { sessionId, pod: inst.pod, engineUrl: inst.engineUrl, created: true, workspaceGeneration: record.workspaceGeneration };
  }

  /** 全局并发硬上限判定：跨会话 Pod 的总活跃会话数（持久化口径，不依赖进程内单飞）。 */
  private globalCapReached(active: SessionRecord[]): boolean {
    return active.length >= this.config.sessionPod.globalMaxSessions;
  }

  /** 门闩状态优先；门闩无记录时回落到冷唤醒保留的归档状态。 */
  private resolveArchiveStatus(sessionId: string, carried: ArchiveStatus): ArchiveStatus {
    const state = this.latch.state(sessionId);
    if (state === 'ready') return 'ok';
    if (state === 'failed') return 'failing';
    return carried;
  }

  /** 空闲且可分配的实例（单活跃会话不变量：实例上不得挂会话）。 */
  private freeCandidates(): InstanceRecord[] {
    return this.store.listInstances().filter(
      (i) =>
        this.livePods.has(i.pod) && i.healthy && !i.draining && i.nodePort !== null && i.sessions.length === 0,
    );
  }

  private bindInstance(inst: InstanceRecord, sessionId: string): void {
    inst.phase = 'bound';
    // 单活跃会话：实例上只允许挂一个会话，覆盖而非追加。
    inst.sessions = [sessionId];
    inst.lastUsedAt = this.isoNow();
  }

  /** 进入 FIFO 排队；队列满或排队中均抛 429 POOL_QUEUE_FULL。 */
  private enqueue(sessionId: string, userId: string): never {
    const queued = this.store.getQueued(sessionId);
    if (!queued && this.store.listQueue().length >= this.config.sessionPod.queueMax) {
      throw new PoolQueueFullError(this.config.sessionPod.queueRetryAfterSeconds);
    }
    if (!queued) {
      this.store.upsertQueue({ sessionId, userId, queuedAt: this.isoNow() });
      this.audit.record('queue', '会话进入排队队列', { sessionId, detail: { userId } });
      this.store.persist();
    }
    throw new PoolQueueFullError(this.config.sessionPod.queueRetryAfterSeconds);
  }

  /** 空闲实例优先出队：FIFO 顺序分配；受全局/用户上限约束。 */
  private promoteQueue(): void {
    for (const q of this.store.listQueue()) {
      // 出队前复核门闩：恢复未完成的排队会话不绑定实例（与 allocate 入口同一守卫口径）。
      if (this.latch.isPending(q.sessionId)) continue;
      const candidates = this.freeCandidates();
      if (candidates.length === 0) break;
      const active = this.store.listSessions();
      if (this.globalCapReached(active)) break;
      if (
        q.userId &&
        active.filter((s) => s.userId && s.userId === q.userId).length >=
          this.config.sessionPod.maxSessionsPerUser
      ) {
        continue;
      }
      candidates.sort((a, b) => (a.lastUsedAt < b.lastUsedAt ? -1 : 1));
      const inst = candidates[0];
      if (!inst) break;
      this.store.removeQueued(q.sessionId);
      this.bindInstance(inst, q.sessionId);
      const record: SessionRecord = {
        sessionId: q.sessionId,
        pod: inst.pod,
        engineUrl: inst.engineUrl,
        createdAt: this.isoNow(),
        lastUsedAt: this.isoNow(),
        userId: q.userId,
        busy: false,
        busyUntil: null,
        workspaceGeneration: this.latch.generation(q.sessionId),
        archiveStatus: this.archiveStatusFromLatch(q.sessionId),
      };
      this.store.upsertSession(record);
      this.audit.record('dequeue', '排队会话出队分配实例', { sessionId: q.sessionId, pod: inst.pod });
      this.store.persist();
    }
  }

  // -------------------------------------------------------------------- busy

  /** 忙锁：适配器在 turn 开始/自迭代期间加锁，结束解锁；豁免 TTL 回收与 draining 抢占。 */
  setBusy(sessionId: string, busy: boolean, ttlSeconds?: number): void {
    const sess = this.store.getSession(sessionId);
    if (!sess) throw new SchedulerError(404, 'session not found', 'SESSION_NOT_FOUND');
    const ttl = ttlSeconds && ttlSeconds > 0 ? ttlSeconds : this.config.sessionPod.busyLockTimeoutSeconds;
    sess.busy = busy;
    sess.busyUntil = busy ? new Date(this.clock() + ttl * 1000).toISOString() : null;
    this.audit.record('busy', busy ? '会话加忙锁' : '会话解忙锁', {
      sessionId,
      detail: { busy, busyUntil: sess.busyUntil },
    });
    this.store.persist();
  }

  // ----------------------------------------------------------------- release

  release(sessionId: string): void {
    const existing = this.store.getSession(sessionId);
    if (!existing) return;
    const inst = this.store.getInstance(existing.pod);
    if (inst) {
      inst.sessions = inst.sessions.filter((s) => s !== sessionId);
      inst.lastUsedAt = this.isoNow();
      inst.phase = inst.draining ? 'draining' : 'free';
    }
    this.store.removeSession(sessionId);
    this.audit.record('release', '会话释放，实例回到暖池', { sessionId, pod: existing.pod });
    this.store.persist();
    // 释放出的空闲实例优先服务排队会话。
    this.promoteQueue();
  }

  // ----------------------------------------------------------------- status

  status(): PoolStatus {
    const ready = this.store.listInstances().filter((i) => i.healthy && !i.draining).length;
    const sessions = this.store.listSessions();
    const queued = this.store.listQueue();
    const decision = this.lastDecision;
    return {
      pool: {
        min: this.config.warmPool.min,
        max: this.config.warmPool.max,
        ready,
        active: sessions.length,
        busy: sessions.filter((s) => s.busy).length,
        queued: queued.length,
        globalMax: this.config.sessionPod.globalMaxSessions,
        desiredReplicas: this.autoscaler.desiredReplicas(),
        autoscaler: {
          enabled: this.config.autoscaler.enabled,
          action: decision?.action ?? 'unknown',
          reason: decision?.reason ?? '尚未观测（首轮对账前）',
          upStreak: decision?.upStreak ?? 0,
          downStreak: decision?.downStreak ?? 0,
        },
      },
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        pod: s.pod,
        lastUsedAt: s.lastUsedAt,
        busy: s.busy,
        userId: s.userId,
        workspaceGeneration: s.workspaceGeneration,
        archiveStatus: s.archiveStatus,
      })),
      instances: this.store.listInstances().map((i) => ({ pod: i.pod, archiveStatus: i.archiveStatus })),
      queue: this.store.listQueue(),
    };
  }

  /** 门闩状态 → 会话归档状态：ready=ok，failed=failing，其余 idle。 */
  private archiveStatusFromLatch(sessionId: string): ArchiveStatus {
    const state = this.latch.state(sessionId);
    if (state === 'ready') return 'ok';
    if (state === 'failed') return 'failing';
    return 'idle';
  }

  // ------------------------------------------------------- archive / latch

  /**
   * 恢复门闩状态回写（内部端点调用）：
   * pending → 阻塞 allocate；ready → 放行并回填代次；failed → 解除阻塞，状态置 failing。
   */
  markRestoreState(sessionId: string, state: LatchState, generation?: string | null): void {
    const sess = this.store.getSession(sessionId);
    if (state === 'pending') {
      this.latch.markRestoring(sessionId, this.clock);
      if (sess) sess.archiveStatus = 'failing';
    } else if (state === 'ready') {
      const gen = generation ?? this.latch.generation(sessionId);
      this.latch.markRestored(sessionId, gen, this.clock);
      if (sess) {
        sess.workspaceGeneration = gen;
        sess.archiveStatus = 'ok';
      }
    } else {
      this.latch.markFailed(sessionId, this.clock);
      if (sess) sess.archiveStatus = 'failing';
    }
    this.audit.record('restore-state', `恢复门闩 → ${state}`, {
      sessionId,
      detail: { generation: this.latch.generation(sessionId) },
    });
    this.store.persist();
  }

  /** 实例级归档状态回写（归档/恢复动作观测上报）。 */
  setInstanceArchiveStatus(pod: string, status: ArchiveStatus): void {
    const inst = this.store.getInstance(pod);
    if (!inst) throw new SchedulerError(404, 'instance not found', 'INSTANCE_NOT_FOUND');
    inst.archiveStatus = status;
    this.audit.record('archive-status', `实例归档状态 → ${status}`, { pod });
    this.store.persist();
  }

  // --------------------------------------------------------------- reconcile

  /** 对账：同步存活 Pod/Service/Deployment，标记 draining，回收空 draining 实例。 */
  async reconcile(): Promise<void> {
    const { namespace, enginePort, externalHost, deploymentName } = this.config.k8s;
    const allPods = await this.k8s.listPods(namespace, WARMPOOL_SELECTOR);
    // 归属收敛：标签选择器之外再按 Deployment 前缀过滤，外名 Pod 一律不纳入暖池视图；
    // 只纳入 Running Pod，Pending/Failed/Evicted/Succeeded 残留不进实例视图，避免驱逐风暴撑大状态表。
    const pods = allPods.filter((p) => isOwnResourceName(deploymentName, p.name) && p.phase === 'Running');
    this.livePods.clear();
    for (const pod of pods) this.livePods.add(pod.name);

    for (const pod of pods) {
      const nodePort = await this.k8s.ensurePodService(namespace, pod.name, pod.podIP, enginePort);
      const engineUrl = externalHost ? `http://${externalHost}:${nodePort}` : '';
      const inst = this.store.getInstance(pod.name) ?? this.newInstance(pod, nodePort, engineUrl);
      inst.nodePort = nodePort;
      inst.engineUrl = engineUrl;
      inst.ready = pod.ready;
      inst.revision = pod.annotations['dsh/revision'] ?? '';
      inst.draining =
        pod.annotations['dsh/scheduler-draining'] === 'true' ||
        inst.revision !== this.config.k8s.revision;
      inst.phase = this.derivePhase(inst);
      this.store.upsertInstance(inst);
    }

    // 清理已消失 Pod 的实例与残留会话
    for (const inst of this.store.listInstances()) {
      if (!isOwnResourceName(deploymentName, inst.pod)) continue;
      if (!this.livePods.has(inst.pod)) {
        this.audit.record('pod-gone', '实例 Pod 从集群消失', {
          pod: inst.pod,
          detail: { sessions: inst.sessions },
        });
        for (const sid of inst.sessions) this.store.removeSession(sid);
        this.store.removeInstance(inst.pod);
      }
    }

    // 清理无对应存活 Pod 的孤儿 Service（Pod churn/驱逐后的残留）；
    // 只清扫本 Deployment 前缀的自有 Service，外名 Service 即使标签重叠也不动。
    const services = await this.k8s.listServices(namespace, WARMPOOL_SELECTOR);
    const liveServiceNames = new Set([...this.livePods].map((p) => podServiceName(p)));
    for (const svc of services) {
      if (!isOwnResourceName(deploymentName, svc.name)) continue;
      if (!liveServiceNames.has(svc.name)) {
        this.audit.record('service-gone', '删除无对应存活 Pod 的残留 Service', {
          detail: { service: svc.name },
        });
        await this.k8s.deleteService(namespace, svc.name);
      }
    }

    // 水位观测 → 自动扩缩容决策（项9）：快照来自分配表/实例表/队列的持久化口径，
    // 决策结果（期望副本数）交给 ensureDeployment 落地；冷却/防抖计数随状态段持久化。
    const deploy = await this.k8s.getDeployment(namespace, deploymentName);
    const ownInstances = this.store.listInstances().filter((i) => isOwnResourceName(deploymentName, i.pod));
    const snapshot = {
      replicas: deploy?.replicas ?? ownInstances.length,
      active: this.store.listSessions().length,
      queued: this.store.listQueue().length,
      free: this.freeCandidates().length,
    };
    const decision = this.autoscaler.observe(snapshot);
    this.lastDecision = decision;
    if (decision.action !== 'hold') {
      this.audit.record(
        decision.action === 'scale-up' ? 'autoscaler-scale-up' : 'autoscaler-scale-down',
        decision.reason,
        { detail: { desiredReplicas: decision.desiredReplicas, upStreak: decision.upStreak, downStreak: decision.downStreak } },
      );
    }

    await this.ensureDeployment(deploy, decision.desiredReplicas);

    // draining 且无存量会话（忙会话豁免，不抢占）→ 回收（删 Pod + Service，控制器重建当前修订实例）
    for (const inst of this.store.listInstances()) {
      if (!isOwnResourceName(deploymentName, inst.pod)) continue;
      const busySession = inst.sessions.map((sid) => this.store.getSession(sid)).find((s) => s?.busy);
      if (inst.draining && inst.sessions.length === 0 && !busySession && this.livePods.has(inst.pod)) {
        this.audit.record('drain-recycle', 'draining 实例无存量会话，回收并等待重建', {
          pod: inst.pod,
        });
        await this.k8s.deletePod(namespace, inst.pod);
        await this.k8s.deleteService(namespace, podServiceName(inst.pod));
        this.store.removeInstance(inst.pod);
      }
    }

    // 对账兜底出队：扩容出新实例/旧实例排空后，空闲容量无需等待下一个新请求，
    // 本轮对账即按 FIFO 服务排队会话（出队前仍复核门闩/全局上限/用户上限）。
    this.promoteQueue();

    this.store.persist();
  }

  private newInstance(pod: PodInfo, nodePort: number, engineUrl: string): InstanceRecord {
    return {
      pod: pod.name,
      suffix: podSuffix(pod.name),
      nodePort,
      engineUrl,
      phase: 'warming',
      sessions: [],
      ready: pod.ready,
      healthy: false,
      failureCount: 0,
      lastUsedAt: this.isoNow(),
      createdAt: this.isoNow(),
      draining: false,
      revision: pod.annotations['dsh/revision'] ?? '',
      note: '',
      archiveStatus: 'idle',
    };
  }

  private derivePhase(inst: InstanceRecord): InstanceRecord['phase'] {
    if (inst.sessions.length > 0) return 'bound';
    if (inst.draining) return 'draining';
    if (!inst.ready) return 'warming';
    return 'free';
  }

  private async ensureDeployment(deploy: DeploymentInfo | null, desiredReplicas: number): Promise<void> {
    const { namespace, deploymentName, image, revision, enginePort, cpuRequest, memoryRequest, cpuLimit, memoryLimit, secretName, archivePlatformUrl } =
      this.config.k8s;
    const spec = {
      replicas: desiredReplicas,
      image,
      revision,
      enginePort,
      cpuRequest,
      memoryRequest,
      cpuLimit,
      memoryLimit,
      secretName,
      archivePlatformUrl,
    };
    if (deploy === null) {
      await this.k8s.applyDeployment(namespace, spec);
      this.audit.record('deploy-create', '创建暖池 Deployment', { detail: spec });
      return;
    }
    const specDiff =
      deploy.image !== image ||
      deploy.revision !== revision ||
      deploy.cpuRequest !== spec.cpuRequest ||
      deploy.memoryRequest !== spec.memoryRequest ||
      deploy.cpuLimit !== spec.cpuLimit ||
      deploy.memoryLimit !== spec.memoryLimit;
    if (specDiff) {
      await this.k8s.applyDeployment(namespace, spec);
      this.audit.record('deploy-upgrade', '暖池 Deployment 滚动升级（镜像/修订/资源变更）', {
        detail: {
          from: {
            image: deploy.image,
            revision: deploy.revision,
            cpuRequest: deploy.cpuRequest,
            memoryRequest: deploy.memoryRequest,
            cpuLimit: deploy.cpuLimit,
            memoryLimit: deploy.memoryLimit,
          },
          to: {
            image,
            revision,
            cpuRequest: spec.cpuRequest,
            memoryRequest: spec.memoryRequest,
            cpuLimit: spec.cpuLimit,
            memoryLimit: spec.memoryLimit,
          },
        },
      });
      // 回读比对：apply 后再读 Deployment，limits/requests/镜像仍漂移则记审计，避免全量替换被静默吞掉。
      const after = await this.k8s.getDeployment(namespace, deploymentName);
      if (after) {
        const drift =
          after.image !== spec.image ||
          after.revision !== spec.revision ||
          after.cpuRequest !== spec.cpuRequest ||
          after.memoryRequest !== spec.memoryRequest ||
          after.cpuLimit !== spec.cpuLimit ||
          after.memoryLimit !== spec.memoryLimit;
        if (drift) {
          this.audit.record('deploy-apply-drift', 'apply 回读发现规格仍漂移', {
            detail: { expected: spec, actual: after },
          });
        }
      }
      return;
    }
    if (deploy.replicas !== spec.replicas) {
      await this.k8s.scaleDeployment(namespace, deploymentName, spec.replicas);
    }
  }

  // ------------------------------------------------------------------ probe

  /** 巡检所有实例 /healthz；并发度由 k8s.probeConcurrency 配置（默认 1，保持串行）。 */
  async probeAll(): Promise<void> {
    const eligible = this.store.listInstances().filter((inst) => this.shouldProbe(inst));
    const concurrency = Math.max(1, Math.floor(this.config.k8s.probeConcurrency));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < eligible.length) {
        const inst = eligible[cursor++];
        if (!inst) return;
        await this.probeInstance(inst);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, eligible.length) }, worker));
    this.store.persist();
  }

  /** 是否纳入本轮探活：归属自有 + 存活集合 + 已有 engineUrl。 */
  private shouldProbe(inst: InstanceRecord): boolean {
    const { deploymentName } = this.config.k8s;
    if (!isOwnResourceName(deploymentName, inst.pod)) return false;
    // 已不在存活 Pod 集合中的残留实例不探活（reconcile 会摘除），避免探活打在失效 NodePort 上。
    if (!this.livePods.has(inst.pod)) return false;
    return Boolean(inst.engineUrl);
  }

  /** 单个实例探活；连续失败达阈值即删 Pod 重建。忙会话实例豁免强删（IMP-23）。 */
  private async probeInstance(inst: InstanceRecord): Promise<void> {
    const ok = await this.probe(`${inst.engineUrl}/healthz`, this.config.k8s.probeTimeoutMs);
    if (ok) {
      if (!inst.healthy || inst.failureCount > 0) {
        this.audit.record('probe-recovered', '实例探活恢复', { pod: inst.pod });
      }
      inst.healthy = true;
      inst.failureCount = 0;
      inst.note = '';
      return;
    }

    // 忙会话豁免：在途 turn 所在实例不因探针失败被强杀；只标 unhealthy、保留失败计数，
    // 待忙锁释放后的下一轮巡检再按阈值判定。节点抖动 / NetworkPolicy / 回环不可达不杀在途会话。
    const busySession = inst.sessions
      .map((sid) => this.store.getSession(sid))
      .find((s) => s?.busy);
    if (busySession) {
      inst.healthy = false;
      inst.note = 'probe-busy-protected';
      this.audit.record('probe-busy-skip', '实例存在忙会话，探活失败不强删，待忙锁释放后再巡检', {
        pod: inst.pod,
        detail: { session: busySession.sessionId },
      });
      return;
    }

    inst.failureCount += 1;
    inst.healthy = false;
    if (inst.failureCount >= this.config.k8s.probeFailureThreshold) {
      this.audit.record('probe-rebuild', `探活连续失败 ${inst.failureCount} 次，删 Pod 重建`, {
        pod: inst.pod,
        detail: { failures: inst.failureCount },
      });
      await this.k8s.deletePod(this.config.k8s.namespace, inst.pod);
      inst.note = 'probe-rebuild-scheduled';
    }
  }

  // ------------------------------------------------------------------- TTL

  /** 空闲 TTL 回收：先看忙锁（超时兜底解锁），忙会话豁免；到期会话 release，实例回到暖池。 */
  reapIdle(): void {
    const ttlMs = this.config.sessionPod.idleTtlSeconds * 1000;
    for (const sess of [...this.store.listSessions()]) {
      // 忙锁兜底：busyUntil 已过则强制清忙，再参与 TTL 判定。
      if (sess.busy && sess.busyUntil && Date.parse(sess.busyUntil) <= this.clock()) {
        sess.busy = false;
        sess.busyUntil = null;
        this.audit.record('busy-expire', '忙锁超时兜底自动解锁', { sessionId: sess.sessionId });
      }
      if (sess.busy) continue; // 忙会话豁免 TTL 回收
      const age = this.clock() - Date.parse(sess.lastUsedAt);
      if (age > ttlMs) {
        this.audit.record('idle-ttl-reclaim', `空闲 ${Math.round(age / 1000)}s 超过 TTL，回收会话`, {
          sessionId: sess.sessionId,
          pod: sess.pod,
        });
        this.release(sess.sessionId);
      }
    }
  }

  // --------------------------------------------------------------- internal

  private detach(existing: SessionRecord): void {
    const inst = this.store.getInstance(existing.pod);
    if (inst) {
      inst.sessions = inst.sessions.filter((s) => s !== existing.sessionId);
      inst.phase = inst.draining ? 'draining' : 'free';
    }
  }
}
