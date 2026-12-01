import { assertSecureBridgeConfig, loadConfig } from './config.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { BridgeArchivist } from './archive/bridge-archivist.js';
import { createArchiveHook } from './archive/http-archive-hook.js';
import { createBridgeMcpRuntime } from './mcp/mcp-runtime.js';
import { createEventStore } from './events/factory.js';

async function main(): Promise<void> {
  const config = loadConfig();
  // 控制面安全校验先于任何外部连接：无令牌时拒绝启动，避免裸奔暴露业务路由。
  assertSecureBridgeConfig(config);
  // 事件存储先于 HTTP 服务初始化：NATS 连接/stream/KV 失败直接启动失败，不静默回落 memory。
  const eventStore = await createEventStore(config.eventStore);
  // 归档钩子按配置选择：已接线走 HTTP 实现；未启用/缺地址缺令牌回落 NOOP。
  const archivist = new BridgeArchivist(createArchiveHook(config), config.archive);
  const runner = new EngineRunner(config, archivist, undefined, eventStore.store);
  if (config.mcp) {
    runner.attachMcpRuntime(
      createBridgeMcpRuntime(config.mcp, {
        has: (sid) => runner.getSession(sid) !== undefined,
        isBusy: (sid) => runner.hasActiveTurn(sid),
      }),
    );
  }
  try {
    await runner.init();
  } catch (error) {
    await eventStore.close().catch(() => undefined);
    throw error;
  }

  const server = createServer(runner, config);
  const host = config.host ?? '127.0.0.1';
  server.listen(config.port, host, () => {
    console.log(
      `[bridge] engine-bridge listening on ${host}:${config.port} dsh=${runner.version} eventStore=${eventStore.kind} auth=${
        (config.internalToken ?? '') === '' ? 'insecure-local' : 'token'
      }`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`[bridge] 收到 ${signal}，停止接收新请求并关闭会话...`);
    server.close(() => {
      void eventStore.close().finally(() => {
        console.log('[bridge] 已退出');
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  console.error('[bridge] 启动失败:', err);
  process.exit(1);
});
