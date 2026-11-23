import { EngineError } from '@dsh/shared';

/**
 * 引擎解析器（phase1-interfaces.md §3）：
 * - static：直接使用配置 engine.baseUrl（单实例 / 本机 mock / 联调）；
 * - scheduler：POST {scheduler.url}/v1/allocate 取 engineUrl，close 时 POST /v1/release，
 *   鉴权头 X-Scheduler-Token，token 来自配置/环境变量，不写死。
 *
 * resolver 与 adapter 正交：mock 适配器不需要 resolver；dsh-bridge 必需一个可用 engineUrl。
 */

export interface AllocateRequest {
  sessionId: string;
  userId?: string;
  /** 调度亲和标签（暖池 / session-pod 等），透传给调度器 */
  affinity?: string;
}

export interface ResolvedEngine {
  engineUrl: string;
  pod?: string;
  created?: boolean;
  /** 调度器 allocate 响应的工作区归档代次；保留到可观测处，不要求写审计。 */
  workspaceGeneration?: number;
}

export interface EngineResolver {
  readonly kind: string;
  resolve(request: AllocateRequest): Promise<ResolvedEngine>;
  release(sessionId: string): Promise<void>;
  /** 忙锁：turn 开始置 busy=true、结束置 busy=false；调度器不支持时实现方降级为空操作 */
  markBusy(sessionId: string, busy: boolean, ttlSeconds?: number): Promise<void>;
}

export class StaticResolver implements EngineResolver {
  readonly kind = 'static';

  constructor(private readonly baseUrl: string) {
    if (!baseUrl) throw new EngineError('ENGINE_UNAVAILABLE', 'static 解析需要 engine.baseUrl', false);
  }

  async resolve(_request: AllocateRequest): Promise<ResolvedEngine> {
    return { engineUrl: this.baseUrl };
  }

  async release(_sessionId: string): Promise<void> {
    // static 单实例无实例可回收
  }

  async markBusy(_sessionId: string, _busy: boolean, _ttlSeconds?: number): Promise<void> {
    // static 单实例无调度忙锁概念，空操作
  }
}

interface SchedulerResolverOptions {
  url: string;
  token: string;
  timeoutMs: number;
  /** 恢复未完成（429 SESSION_RESTORE_PENDING）重试间隔毫秒；默认 500 */
  restoreRetryIntervalMs?: number;
  /** 恢复未完成时 allocate 最大尝试次数（含首次）；默认 20 */
  restoreMaxAttempts?: number;
  /** 睡眠注入（测试可控）；缺省用 setTimeout */
  sleep?: (ms: number) => Promise<void>;
}

/** 单次 allocate 的处置结果：成功 / 等待恢复 / 直接上抛 */
type AllocateOutcome =
  | { kind: 'ok'; engine: ResolvedEngine }
  | { kind: 'pending'; message: string }
  | { kind: 'error'; error: EngineError };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class SchedulerResolver implements EngineResolver {
  readonly kind = 'scheduler';

  constructor(private readonly options: SchedulerResolverOptions) {
    if (!options.url) throw new EngineError('ENGINE_UNAVAILABLE', 'scheduler 解析需要 engine.schedulerUrl', false);
  }

  private async call(method: string, path: string, body: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      return await fetch(new URL(path, this.options.url).toString(), {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(this.options.token ? { 'x-scheduler-token': this.options.token } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new EngineError('ENGINE_UNAVAILABLE', `调度器不可达：${String(error)}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async resolve(request: AllocateRequest): Promise<ResolvedEngine> {
    const maxAttempts = this.options.restoreMaxAttempts ?? 20;
    const interval = this.options.restoreRetryIntervalMs ?? 500;
    const sleep = this.options.sleep ?? defaultSleep;
    let pendingMessage: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await this.allocateOnce(request);
      if (outcome.kind === 'ok') return outcome.engine;
      if (outcome.kind === 'error') throw outcome.error;
      // SESSION_RESTORE_PENDING：归档恢复未完成，有界轮询重发 allocate，恢复完成拿到 engineUrl 再 open
      pendingMessage = outcome.message;
      if (attempt < maxAttempts) await sleep(interval);
    }

    throw new EngineError(
      'ENGINE_UNAVAILABLE',
      `会话恢复未完成：已尝试 ${maxAttempts} 次仍 SESSION_RESTORE_PENDING${pendingMessage ? `（${pendingMessage}）` : ''}`,
      false,
    );
  }

  private async allocateOnce(request: AllocateRequest): Promise<AllocateOutcome> {
    const res = await this.call('POST', '/v1/allocate', {
      sessionId: request.sessionId,
      ...(request.userId ? { userId: request.userId } : {}),
      ...(request.affinity ? { affinity: request.affinity } : {}),
    });

    if (res.status === 429) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string; retryAfterSeconds?: number };
      };
      const code = body.error?.code;
      if (code === 'SESSION_RESTORE_PENDING') {
        return { kind: 'pending', message: body.error?.message ?? '会话归档恢复中' };
      }
      const retryAfter = Number(body.error?.retryAfterSeconds ?? 0);
      if (code === 'POOL_QUEUE_FULL') {
        // 仅调度器明确报排队满额才归 POOL_QUEUE_FULL；解析 retryAfterSeconds，可读错误
        const waitText = retryAfter > 0 ? `，请约 ${retryAfter} 秒后重试` : '，请稍后重试';
        return {
          kind: 'error',
          error: new EngineError(
            'POOL_QUEUE_FULL',
            `引擎实例排队已满${waitText}`,
            true,
            retryAfter > 0 ? retryAfter : undefined,
          ),
        };
      }
      // 其他 429 码（限流/慢启动/未知）不归排队满额，按引擎不可达/可重试归因
      return {
        kind: 'error',
        error: new EngineError(
          'ENGINE_UNAVAILABLE',
          `调度器限流（HTTP 429${code ? ` ${code}` : ''}）：${body.error?.message ?? '请稍后重试'}`,
          true,
          retryAfter > 0 ? retryAfter : undefined,
        ),
      };
    }
    if (!res.ok) {
      return {
        kind: 'error',
        error: new EngineError('ENGINE_UNAVAILABLE', `调度器分配失败：HTTP ${res.status}`, res.status >= 500),
      };
    }
    const body = (await res.json()) as {
      engineUrl?: string;
      pod?: string;
      created?: boolean;
      workspaceGeneration?: number;
    };
    if (!body.engineUrl) {
      return { kind: 'error', error: new EngineError('PROTOCOL_ERROR', '调度器 allocate 响应缺少 engineUrl', false) };
    }
    const workspaceGeneration =
      typeof body.workspaceGeneration === 'number' && Number.isInteger(body.workspaceGeneration) && body.workspaceGeneration > 0
        ? body.workspaceGeneration
        : undefined;
    return {
      kind: 'ok',
      engine: {
        engineUrl: body.engineUrl,
        pod: body.pod,
        created: body.created,
        workspaceGeneration,
      },
    };
  }

  async markBusy(sessionId: string, busy: boolean, ttlSeconds?: number): Promise<void> {
    const res = await this.call('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/busy`, {
      busy,
      ...(typeof ttlSeconds === 'number' && ttlSeconds > 0 ? { ttlSeconds } : {}),
    });
    if (res.status === 404) return; // 旧版调度器无忙锁端点，视为降级支持
    if (!res.ok) {
      throw new EngineError('ENGINE_UNAVAILABLE', `调度器忙锁回调失败：HTTP ${res.status}`, res.status >= 500);
    }
  }

  async release(sessionId: string): Promise<void> {
    let res: Response;
    try {
      res = await this.call('POST', '/v1/release', { sessionId });
    } catch (error) {
      // release 失败不阻断会话关闭主流程，但上抛供上层记录审计/日志
      throw error instanceof EngineError ? error : new EngineError('ENGINE_UNAVAILABLE', String(error), true);
    }
    if (res.status === 404) return; // 幂等：实例已回收
    if (!res.ok) {
      throw new EngineError('ENGINE_UNAVAILABLE', `调度器释放失败：HTTP ${res.status}`, res.status >= 500);
    }
  }
}

export function createResolver(config: {
  resolver: 'static' | 'scheduler';
  baseUrl: string;
  schedulerUrl: string;
  schedulerToken: string;
  timeoutMs: number;
  /** 恢复未完成有界重试参数（取自 config.archive）；static 解析器忽略 */
  restoreRetryIntervalMs?: number;
  restoreMaxAttempts?: number;
}): EngineResolver {
  if (config.resolver === 'scheduler') {
    return new SchedulerResolver({
      url: config.schedulerUrl,
      token: config.schedulerToken,
      timeoutMs: config.timeoutMs,
      restoreRetryIntervalMs: config.restoreRetryIntervalMs,
      restoreMaxAttempts: config.restoreMaxAttempts,
    });
  }
  return new StaticResolver(config.baseUrl);
}
