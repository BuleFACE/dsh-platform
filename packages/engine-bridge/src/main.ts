import { loadConfig } from './config.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { BridgeArchivist } from './archive/bridge-archivist.js';
import { NOOP_ARCHIVE_HOOK } from './archive/port.js';
import { createBridgeMcpRuntime } from './mcp/mcp-runtime.js';

async function main(): Promise<void> {
  const config = loadConfig();
  // 段 1：归档钩子注入 no-op 实现；段 2 接平台内部端点/MinIO 时替换为真实实现。
  const archivist = new BridgeArchivist(NOOP_ARCHIVE_HOOK);
  const runner = new EngineRunner(config, archivist);
  if (config.mcp) {
    runner.attachMcpRuntime(
      createBridgeMcpRuntime(config.mcp, {
        has: (sid) => runner.getSession(sid) !== undefined,
        isBusy: (sid) => runner.hasActiveTurn(sid),
      }),
    );
  }
  await runner.init();

  const server = createServer(runner, config);
  server.listen(config.port, '0.0.0.0', () => {
    console.log(`[bridge] engine-bridge listening on 0.0.0.0:${config.port} dsh=${runner.version}`);
  });

  const shutdown = (signal: string) => {
    console.log(`[bridge] 收到 ${signal}，停止接收新请求并关闭会话...`);
    server.close(() => {
      console.log('[bridge] 已退出');
      process.exit(0);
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
