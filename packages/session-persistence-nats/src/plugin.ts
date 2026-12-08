/**
 * B32-I08b-2a · cordis 插件入口。
 *
 * 导出干净插件面：`name` / `Config` / `apply`，可被 `ctx.plugin(module)` 挂载。
 * 注册范式对照内置 jsonl 后端：`apply` 内 `ctx.plugin({ name, apply(serviceCtx) {
 * new NatsSessionPersistence(serviceCtx, transport, config) } })`，Service 子类
 * 实例化即注册 `sessionPersistence` 服务。
 *
 * 连接惰性建立：apply 只构造传输适配对象，首次发布/读操作才连 NATS，挂载阶段
 * 不阻塞。不引入 schemastery/zod，配置只做最小手写校验。
 */
import type { Context, Fiber } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import { NatsSessionPersistence, type NatsSessionPersistenceConfig } from './persistence.js';
import { createNatsTransport } from './transport.js';

/** 插件标签（cordis 插件名）。 */
export const name = 'session-persistence-nats';

/** 插件配置；全部可选，缺省走下方默认值。 */
export interface Config {
  /** NATS 服务地址，如 `nats://nats:4222`。 */
  readonly natsUrl?: string;
  /** 主题前缀，拼接为 `<prefix>.<sid>.event`。 */
  readonly subjectPrefix?: string;
  /** 本实例标识（写归属登记用）。 */
  readonly instanceId?: string;
  /** 租约有效期 ms。 */
  readonly leaseTtlMs?: number;
}

/** 解析后的完整配置（含内部固定默认值）。 */
export interface ResolvedConfig extends NatsSessionPersistenceConfig {
  readonly natsUrl: string;
  readonly stream: string;
  readonly kvBucket: string;
}

const DEFAULTS = {
  natsUrl: 'nats://127.0.0.1:4222',
  subjectPrefix: 'dsh.session',
  leaseTtlMs: 60_000,
  stream: 'DSH_SESSIONS',
  kvBucket: 'dsh_session_headers',
} as const;

function defaultInstanceId(): string {
  return process.env.HOSTNAME || process.env.COMPUTERNAME || randomUUID();
}

function requireNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`session-persistence-nats: ${label} must be a non-empty string`);
  }
}

function resolveConfig(config: Config | undefined): ResolvedConfig {
  const source = config ?? {};
  const natsUrl = source.natsUrl ?? DEFAULTS.natsUrl;
  const subjectPrefix = source.subjectPrefix ?? DEFAULTS.subjectPrefix;
  const instanceId = source.instanceId ?? defaultInstanceId();
  const leaseTtlMs = source.leaseTtlMs ?? DEFAULTS.leaseTtlMs;

  requireNonEmptyString(natsUrl, 'natsUrl');
  requireNonEmptyString(subjectPrefix, 'subjectPrefix');
  requireNonEmptyString(instanceId, 'instanceId');
  if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0) {
    throw new TypeError('session-persistence-nats: leaseTtlMs must be a positive safe integer');
  }

  return {
    natsUrl,
    subjectPrefix,
    instanceId,
    leaseTtlMs,
    stream: DEFAULTS.stream,
    kvBucket: DEFAULTS.kvBucket,
  };
}

/**
 * 挂载 NATS 持久化后端。
 * @param ctx 所属插件上下文。
 * @param config 后端连接与租约配置（全部可选）。
 * @returns 服务就绪后 resolve。
 */
export async function apply(ctx: Context, config?: Config): Promise<void> {
  const resolved = resolveConfig(config);
  let service!: Fiber;

  ctx.effect(
    function* () {
      const transport = createNatsTransport({
        url: resolved.natsUrl,
        stream: resolved.stream,
        kvBucket: resolved.kvBucket,
        subjectPrefix: resolved.subjectPrefix,
        clientName: `dsh-session-persistence-nats-${resolved.instanceId}`,
      });
      service = ctx.plugin({
        name: 'session-persistence-nats-service',
        apply(serviceCtx) {
          new NatsSessionPersistence(serviceCtx, transport, resolved);
        },
      });
      yield service.dispose;
    },
    'session-persistence-nats resources',
  );

  await service.await();
}
