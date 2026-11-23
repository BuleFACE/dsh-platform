import { loadConfig } from './config.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const runner = new EngineRunner(config);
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
