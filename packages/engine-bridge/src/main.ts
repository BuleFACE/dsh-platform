import { assertSecureBridgeConfig, evaluateLegacyHeadlessGuard, loadConfig, parseEngineChannel } from './config.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { BridgeArchivist } from './archive/bridge-archivist.js';
import { createArchiveHook } from './archive/http-archive-hook.js';
import { createBridgeMcpRuntime } from './mcp/mcp-runtime.js';
import { createEventStore } from './events/factory.js';
import { createPresetResolver } from './preset-resolver-http.js';
import { SdkHost } from './sdk-host.js';
import { materializeEchoCredential, materializeMcpCredentials } from './credentials-materialize.js';

async function main(): Promise<void> {
  const config = loadConfig();
  // B33-I10（C05）：legacy headless 通道守卫。当前 warn 级别——命中时先打印迁移指引，再继续启动；
  // 未设置 DSH_LEGACY_HEADLESS 时本守卫不产生任何输出，既有装配顺序与行为逐字不变。
  const legacyGuard = evaluateLegacyHeadlessGuard(process.env);
  if (legacyGuard.active) {
    console.warn(`[bridge] 警告：检测到 legacy headless 通道开关 DSH_LEGACY_HEADLESS=1。\n${legacyGuard.guidance}`);
    if (legacyGuard.level === 'fail-fast') {
      throw new Error(`legacy headless 通道已被硬守卫拒绝启动：\n${legacyGuard.guidance}`);
    }
  }
  // 控制面安全校验先于任何外部连接：无令牌时拒绝启动，避免裸奔暴露业务路由。
  assertSecureBridgeConfig(config);
  // B31-I10（#216）：启动前把唯一 echo 凭据物化到引擎子进程真正读取的 home（config.preset.home）；
  // Pod 重建（dsh-home emptyDir）后凭据可重放。env 未配置则跳过不阻断；fail-closed 口径见模块。
  materializeEchoCredential({ presetHome: config.preset?.home ?? '' });
  // B39-I02（#452）：MCP 连接凭据多键合并（env DSH_MCP_CREDENTIALS，JSON 数组），一次 read-modify-write
  // 落地全部 MCP_<connectionId> 键；进程内 Promise 互斥链 + 跨进程 lockfile 兜底丢更新。未配置则跳过。
  const mcpCredentials = await materializeMcpCredentials({ presetHome: config.preset?.home ?? '' });
  if (mcpCredentials.status !== 'skipped') {
    // 只记键名，不记值：键名不含凭据内容。
    console.log(
      `[bridge] MCP 凭据已物化（${mcpCredentials.status}）：${mcpCredentials.refs.join(', ')}`,
    );
  }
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
  // B30-I22：预设源 resolver 按配置接线；未接线返回 null 且不阻断启动（对齐归档 NOOP 范式），
  // 带预设会话在首个 turn 由 runner 以 PRESET_NOT_FOUND fail-loud 收尾。
  const presetResolver = createPresetResolver(config.presetSource);
  // I13/I14：SDK 常驻进程池。主通道由 parseEngineChannel 解析——默认 sdk-host 装配常驻宿主；
  // DSH_LEGACY_HEADLESS=1 显式回退时不装配，turn 走 legacy one-shot 通道
  //（runner.startTurn 在 sdkHost===null 时按 presetChannel 决策分叉，见 runner.ts:1278）。
  // stdout 行与状态变化回注 runner 做协议解析/事件归键。
  if (parseEngineChannel(process.env).mode === 'sdk-host') {
    const sdkHost = new SdkHost({
      dshCommand: config.dshCommand,
      onStdoutLine: (entry, line) => runner.feedSdkLine(entry, line),
      onStateChange: (entry, from, to) => runner.feedSdkStateChange(entry, from, to),
    });
    runner.attachSdkHost(sdkHost, presetResolver ? { presetResolver } : {});
    sdkHost.start();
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
      void runner
        .shutdownSdkHost()
        .catch(() => undefined)
        .finally(() => {
          void eventStore.close().finally(() => {
            console.log('[bridge] 已退出');
            process.exit(0);
          });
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
