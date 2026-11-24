import { BadGatewayException, Inject, Injectable, Logger } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { SessionService } from '../session/session.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ENGINE_ADAPTER } from '../engine/engine.module.js';
import type { EngineAdapter, SessionHandle } from '@dsh/shared';

/** 调度器 `/v1/status` 响应（仿真与 VM 同构；只取管理页需要的字段）。 */
export interface SchedulerPoolStatus {
  min?: number;
  max?: number;
  ready?: number;
  active?: number;
  busy?: number;
  queued?: number;
  globalMax?: number;
  desiredReplicas?: number;
  autoscaler?: {
    enabled?: boolean;
    action?: string;
    reason?: string;
    upStreak?: number;
    downStreak?: number;
  };
}

export interface SchedulerInstance {
  pod: string;
  archiveStatus?: string;
}

export interface SchedulerAuditEntry {
  ts: string;
  type: string;
  message?: string;
  sessionId?: string;
  pod?: string;
  detail?: Record<string, unknown>;
}

export interface SchedulerSession {
  sessionId: string;
  pod?: string;
  busy?: boolean;
  userId?: string;
  detail?: Record<string, unknown>;
}

interface SchedulerStatusPayload {
  pool?: SchedulerPoolStatus;
  sessions?: SchedulerSession[];
  instances?: SchedulerInstance[];
  queue?: unknown[];
  audit?: SchedulerAuditEntry[];
}

export interface SchedulerView {
  configured: boolean;
  reachable: boolean;
  degradedReason?: string;
  error?: string;
  pool?: SchedulerPoolStatus;
  sessions?: SchedulerSession[];
  instances?: SchedulerInstance[];
  queue?: unknown[];
  audit?: SchedulerAuditEntry[];
}

export interface LocalHandleView {
  sessionId: string;
  userId: string;
  projectId?: string;
  status: SessionHandle['status'];
  createdAt: string;
  engineRef: string;
}

/**
 * 强制回收三态（CR-021）：
 * - `released`：调度器确认释放（含 404 幂等已回收；static 解析无调度器槽位）；
 * - `local-only`：本地登记已摘除、适配器条目已清，调度器不可达 / 5xx 未确认释放，需人工核对；
 * - `failed`：调度器可达但明确拒绝释放（4xx），不得按成功呈现。
 */
export type ReleaseOutcome = 'released' | 'local-only' | 'failed';

export interface ForceReleaseResult {
  sessionId: string;
  outcome: ReleaseOutcome;
  /** 兼容字段：仅 `released` 为 true；前端/旧消费方不得把 false 当成功 */
  released: boolean;
  reason?: string;
  localDropped: boolean;
  adapterDropped: boolean;
  scheduler: { configured: boolean; status: string; error?: string };
}

/** 调度器返回状态 → 回收三态归类。 */
function classifyOutcome(schedulerStatus: string): ReleaseOutcome {
  switch (schedulerStatus) {
    case 'released':
    case 'already-released':
    case 'static-no-scheduler':
      return 'released';
    case 'release-rejected':
      return 'failed';
    case 'unreachable':
    default:
      return 'local-only';
  }
}

/**
 * 运行时管理服务（只读台账 + 受控强制回收）。
 * - 调度器状态按配置直连 `{engine.schedulerUrl}/v1/status`，鉴权头 `X-Scheduler-Token`；
 *   static 解析或未配置地址时降级明示，不伪造池数据；
 * - 强制回收经调度器 `POST /v1/release` 释放槽位，摘除本地登记句柄，并 best-effort
 *   摘除适配器内部 registry 条目（不主动 kill 引擎进程）；
 * - 全部动作落审计，供按 sessionId 回溯。
 */
@Injectable()
export class RuntimeAdminService {
  private readonly logger = new Logger('RuntimeAdminService');

  constructor(
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(ENGINE_ADAPTER) private readonly adapter: EngineAdapter,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  /** 运行时快照：调度器池/会话/实例/审计尾 + 本地登记句柄。 */
  async snapshot(): Promise<{ resolver: string; scheduler: SchedulerView; localHandles: LocalHandleView[] }> {
    const localHandles: LocalHandleView[] = this.sessions.listHandles().map((handle) => ({
      sessionId: handle.sessionId,
      userId: handle.userId,
      ...(handle.projectId ? { projectId: handle.projectId } : {}),
      status: handle.status,
      createdAt: handle.createdAt,
      engineRef: handle.engineRef,
    }));

    return {
      resolver: this.config.engine.resolver,
      scheduler: await this.probeScheduler(),
      localHandles,
    };
  }

  /**
   * 受控强制回收：摘除本地登记句柄 + 适配器 registry 条目，并经调度器 `POST /v1/release` 释放槽位。
   * 结果三态：`released` / `local-only` / `failed`（见 `ReleaseOutcome`）；调度器不可达或拒绝时
   * 不得回传 `released: true`。幂等：调度器 404 视为已回收。
   */
  async forceRelease(
    sessionId: string,
    reason?: string,
  ): Promise<ForceReleaseResult> {
    const cleanId = sessionId.trim();
    if (!cleanId) {
      throw new BadGatewayException('sessionId 不能为空');
    }

    // 摘除前先取本地句柄：供适配器侧摘除 registry 条目（CR-004 途径②）。
    const handle = this.sessions.getHandle(cleanId);
    const localDropped = this.sessions.dropHandle(cleanId);

    // CR-004：强制回收同步摘除适配器内部 registry 条目，避免陈旧条目指向已释放/漂移 Pod。
    // best-effort：适配器关闭链路抛错不阻断主流程；registry 条目在适配器 finally 段摘除，
    // 适配器错误不覆盖调度器回收结论。
    let adapterDropped = false;
    if (handle) {
      try {
        await this.adapter.closeSession(handle, 'admin-force-release');
        adapterDropped = true;
      } catch (adapterError) {
        const detail = adapterError instanceof Error ? adapterError.name : 'UNKNOWN';
        this.logger.warn(`强制回收：适配器摘除会话 ${cleanId} 失败（registry 仍由其 finally 清理）：${detail}`);
      }
    }

    const scheduler = await this.releaseOnScheduler(cleanId);
    const outcome = classifyOutcome(scheduler.status);

    await this.audit.record({
      actor: 'platform-admin',
      scope: 'platform',
      action: 'admin.runtime.force-release',
      resourceType: 'session',
      resourceId: cleanId,
      sessionId: cleanId,
      status: outcome === 'released' ? 'success' : 'failure',
      payload: {
        reason: reason?.trim() || undefined,
        localDropped,
        adapterDropped,
        outcome,
        schedulerStatus: scheduler.status,
      },
    });

    return {
      sessionId: cleanId,
      outcome,
      released: outcome === 'released',
      reason: reason?.trim() || undefined,
      localDropped,
      adapterDropped,
      scheduler,
    };
  }

  private async probeScheduler(): Promise<SchedulerView> {
    const { resolver, schedulerUrl, schedulerToken, timeoutMs } = this.config.engine;
    if (resolver !== 'scheduler' || !schedulerUrl.trim()) {
      return {
        configured: false,
        reachable: false,
        degradedReason: resolver === 'static' ? 'static 解析未配置调度器' : '未配置 engine.schedulerUrl',
      };
    }

    let payload: SchedulerStatusPayload;
    try {
      payload = await this.fetchJson<SchedulerStatusPayload>('/v1/status', 'GET', undefined, schedulerUrl, schedulerToken, timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`调度器状态拉取失败：${message}`);
      return { configured: true, reachable: false, error: message };
    }

    return {
      configured: true,
      reachable: true,
      ...(payload.pool ? { pool: payload.pool } : {}),
      ...(Array.isArray(payload.sessions) ? { sessions: payload.sessions } : {}),
      ...(Array.isArray(payload.instances) ? { instances: payload.instances } : {}),
      ...(Array.isArray(payload.queue) ? { queue: payload.queue } : {}),
      ...(Array.isArray(payload.audit) ? { audit: payload.audit } : {}),
    };
  }

  private async releaseOnScheduler(
    sessionId: string,
  ): Promise<{ configured: boolean; status: string; error?: string }> {
    const { resolver, schedulerUrl, schedulerToken, timeoutMs } = this.config.engine;
    if (resolver !== 'scheduler' || !schedulerUrl.trim()) {
      return { configured: false, status: 'static-no-scheduler' };
    }

    let status: number;
    try {
      const res = await this.fetchRaw('/v1/release', 'POST', { sessionId }, schedulerUrl, schedulerToken, timeoutMs);
      status = res.status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.audit.record({
        actor: 'platform-admin',
        scope: 'platform',
        action: 'admin.runtime.force-release',
        resourceType: 'session',
        resourceId: sessionId,
        sessionId,
        status: 'failure',
        payload: { phase: 'scheduler-release', error: message },
      });
      return { configured: true, status: 'unreachable', error: message };
    }

    if (status === 404) return { configured: true, status: 'already-released' };
    if (!status || status >= 500) {
      return { configured: true, status: 'unreachable', error: `调度器释放失败：HTTP ${status}` };
    }
    if (status >= 400) {
      return { configured: true, status: 'release-rejected', error: `调度器拒绝释放：HTTP ${status}` };
    }
    return { configured: true, status: 'released' };
  }

  private async fetchRaw(
    path: string,
    method: 'GET' | 'POST',
    body: unknown,
    baseUrl: string,
    token: string,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(new URL(path, baseUrl).toString(), {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(token ? { 'x-scheduler-token': token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchJson<T>(
    path: string,
    method: 'GET' | 'POST',
    body: unknown,
    baseUrl: string,
    token: string,
    timeoutMs: number,
  ): Promise<T> {
    const res = await this.fetchRaw(path, method, body, baseUrl, token, timeoutMs);
    if (!res.ok) throw new Error(`调度器 HTTP ${res.status}`);
    return (await res.json()) as T;
  }
}
