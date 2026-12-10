/**
 * B33-I11-r2 · agentd worker 进程入口。
 *
 * env：
 * - `NATS_URL`                  NATS 地址（默认 `nats://127.0.0.1:4222`）
 * - `AGENTD_MAX_INFLIGHT`       并发上限（默认 16）
 * - `AGENTD_STREAM`             命令流名（默认 `DSH_COMMANDS`；worker 不建流）
 * - `AGENTD_DURABLE`            持久消费者名（默认 `agentd-worker`）
 * - `AGENTD_STATE_KV`          结果状态桶名（默认 `dsh_command_state`）
 * - `AGENTD_SESSION_HEADERS_KV` 会话头部桶名（默认 `dsh_session_headers`；`lastSequence` 回填来源）
 * - `AGENTD_ENGINE_BASEURL`     engine-bridge 基址（默认 `http://engine-bridge:8100`）
 * - `AGENTD_INTERNAL_TOKEN`      内部令牌（**必填，缺则启动 fail-closed**；`X-Internal-Token`，不回显日志）
 * - `AGENTD_ENGINE_TIMEOUT_MS`  单次桥调用兜底超时（ms，可选，默认 120_000）
 *
 * 边界：本入口不写 REST 路由（归 I08）、不含 IM 代码；幂等 KV 由 worker 默认接线。
 */
import { AgentdWorker } from './worker.js';
import { DEFAULT_STATE_KV_NAME } from './idempotency.js';
import {
  DEFAULT_SESSION_HEADERS_KV_NAME,
  type SessionHeaderQuery,
} from './bridge/session-header-store.js';
import { EngineBridgeClient } from './bridge/engine-bridge-client.js';
import { createEngineBridgeHandler } from './bridge/handler.js';
import type { CommandHandler } from './types.js';

/** 桥调用兜底超时缺省（ms）。 */
const DEFAULT_ENGINE_TIMEOUT_MS = 120_000;

interface AgentdConfig {
  natsUrl: string;
  maxInflight: number;
  streamName: string;
  durableName: string;
  stateKvName: string;
  headerKvName: string;
  engineBaseUrl: string;
  internalToken: string;
  engineTimeoutMs: number;
}

function readPositiveInt(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`非法 env ${label}: ${String(raw)}（须为正整数）`);
  }
  return n;
}

function readConfigEnv(env: NodeJS.ProcessEnv): AgentdConfig {
  const internalToken = (env.AGENTD_INTERNAL_TOKEN ?? '').trim();
  if (internalToken === '') {
    // fail-closed：缺令牌不启动，不在日志 / 错误里回显任何凭据。
    throw new Error('AGENTD_INTERNAL_TOKEN 未配置（fail-closed）');
  }
  const engineBaseUrl = (env.AGENTD_ENGINE_BASEURL || 'http://engine-bridge:8100').trim();
  if (engineBaseUrl === '') {
    throw new Error('AGENTD_ENGINE_BASEURL 未配置（fail-closed）');
  }
  return {
    natsUrl: env.NATS_URL || 'nats://127.0.0.1:4222',
    maxInflight: readPositiveInt(env.AGENTD_MAX_INFLIGHT, 16, 'AGENTD_MAX_INFLIGHT'),
    streamName: env.AGENTD_STREAM || 'DSH_COMMANDS',
    durableName: env.AGENTD_DURABLE || 'agentd-worker',
    stateKvName: env.AGENTD_STATE_KV || DEFAULT_STATE_KV_NAME,
    headerKvName: env.AGENTD_SESSION_HEADERS_KV || DEFAULT_SESSION_HEADERS_KV_NAME,
    engineBaseUrl,
    internalToken,
    engineTimeoutMs: readPositiveInt(env.AGENTD_ENGINE_TIMEOUT_MS, DEFAULT_ENGINE_TIMEOUT_MS, 'AGENTD_ENGINE_TIMEOUT_MS'),
  };
}

async function bootstrap(): Promise<void> {
  process.on('uncaughtException', (err) => {
    console.error('[fatal] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[fatal] unhandledRejection:', reason);
  });

  const config = readConfigEnv(process.env);

  const client = new EngineBridgeClient({
    baseUrl: config.engineBaseUrl,
    internalToken: config.internalToken,
    timeoutMs: config.engineTimeoutMs,
  });

  // 头部桶在 worker.start() 建连后打开；处理器在途调度时才解引用，避免构造期循环依赖。
  const headerHolder: { headerQuery: SessionHeaderQuery | null } = { headerQuery: null };
  const headerQuery: SessionHeaderQuery = {
    getLastSequence: (sessionId) => {
      if (headerHolder.headerQuery === null) throw new Error('会话头部桶尚未初始化');
      return headerHolder.headerQuery.getLastSequence(sessionId);
    },
  };
  const handler: CommandHandler = createEngineBridgeHandler({
    client,
    headerQuery,
    defaultDeadlineMs: DEFAULT_ENGINE_TIMEOUT_MS,
  });

  const worker = new AgentdWorker({
    natsUrl: config.natsUrl,
    streamName: config.streamName,
    durableName: config.durableName,
    maxInflight: config.maxInflight,
    stateKvName: config.stateKvName,
    headerKvName: config.headerKvName,
    handler,
  });

  const shutdown = (signal: string): void => {
    console.log(`[agentd] 收到 ${signal}，停止拉取并 drain 在途命令…`);
    void worker
      .stop()
      .then(() => {
        console.log('[agentd] drain 完成，退出');
        process.exit(0);
      })
      .catch((err) => {
        console.error('[agentd] 停机异常:', err);
        process.exit(1);
      });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await worker.start();
  headerHolder.headerQuery = worker.getHeaderStore();
  console.log(
    `[agentd] worker 已启动 stream=${config.streamName} durable=${config.durableName} ` +
      `maxInflight=${config.maxInflight}`,
  );
}

bootstrap().catch((error) => {
  console.error('[fatal] agentd 启动失败:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
