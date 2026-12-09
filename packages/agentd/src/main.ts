/**
 * B33-I07 · agentd worker 进程入口。
 *
 * env：
 * - `NATS_URL`               NATS 地址（默认 `nats://127.0.0.1:4222`）
 * - `AGENTD_MAX_INFLIGHT`     并发上限（默认 16）
 * - `AGENTD_STREAM`           命令流名（默认 `DSH_COMMANDS`；worker 不建流）
 * - `AGENTD_DURABLE`         持久消费者名（默认 `agentd-worker`）
 * - `AGENTD_STATE_KV`        结果状态桶名（默认 `dsh_command_state`）
 *
 * 边界：本入口不写 REST 路由（归 I08）、不含 IM 代码。幂等 KV 由 worker 默认接线。
 */
import { AgentdWorker } from './worker.js';
import { DEFAULT_STATE_KV_NAME } from './idempotency.js';
import type { CommandEnvelope, CommandHandler, CommandOutcome } from './types.js';

/**
 * 占位处理器 seam（**I11 接桥**）：骨架阶段只记录命令标识并返回 succeeded；
 * 真正调 engine-bridge、写结果引用的接线归 I11。处理器不写会话事件（会话事件由桥单写手写入）。
 */
function createPlaceholderHandler(): CommandHandler {
  return async (envelope: CommandEnvelope): Promise<CommandOutcome> => {
    // TODO(I11): 接 engine-bridge 进程池调用；按契约 §6 回填 resultRef.lastSequence。
    console.log(`[agentd] 命令占位处置: commandId=${envelope.commandId} sessionId=${envelope.sessionId} verb=${envelope.verb}`);
    return { status: 'succeeded', retryable: false };
  };
}

function readConfigEnv(env: NodeJS.ProcessEnv): {
  natsUrl: string;
  maxInflight: number;
  streamName: string;
  durableName: string;
} {
  const natsUrl = env.NATS_URL || 'nats://127.0.0.1:4222';
  const maxInflight = Number(env.AGENTD_MAX_INFLIGHT ?? '16');
  if (!Number.isSafeInteger(maxInflight) || maxInflight <= 0) {
    throw new Error(`非法 env AGENTD_MAX_INFLIGHT: ${String(env.AGENTD_MAX_INFLIGHT)}（须为正整数）`);
  }
  return {
    natsUrl,
    maxInflight,
    streamName: env.AGENTD_STREAM || 'DSH_COMMANDS',
    durableName: env.AGENTD_DURABLE || 'agentd-worker',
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
  const worker = new AgentdWorker({
    natsUrl: config.natsUrl,
    streamName: config.streamName,
    durableName: config.durableName,
    maxInflight: config.maxInflight,
    stateKvName: process.env.AGENTD_STATE_KV || DEFAULT_STATE_KV_NAME,
    handler: createPlaceholderHandler(),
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
  console.log(
    `[agentd] worker 已启动 stream=${config.streamName} durable=${config.durableName} ` +
      `maxInflight=${config.maxInflight}`,
  );
}

bootstrap().catch((error) => {
  console.error('[fatal] agentd 启动失败:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
