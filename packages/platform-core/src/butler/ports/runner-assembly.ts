/**
 * B30-I28a · 管家 runner 装配收口（B30-I49 起只剩 session 一面）。
 *
 * 一句话：把 `session` 端口的生产 adapter 与既有 `wake_log` 端口喂给 `createWakeRunner`，产出
 * `WakeRunner`；缺料返回 `null`，由 `butler.module.ts` 走既有「未装配」守卫（不挂空 runner、
 * 不静默起第二个 `org-wake` 消费者）。
 *
 * 装配口径：
 *   - 显式注入的 `sessionPort` 优先（单测替身 / 后续覆盖）；未注入才按配置造 HTTP adapter。
 *   - 内部令牌（session 面）为空，或管家绑 agent 服务缺省 → 不造 session adapter → 整体 `null`。
 *   - **B30-I49 删掉 facade 面**：唤醒只在会话里跑一轮、结论取 `stream.done.text`，不再二次调用
 *     facade（构建 #16 的 `MISSING_INPUT` 根因）。`facadeServiceToken` / `facadeBasePath` 从此不由
 *     runner 消费；字段暂留（部署 env 兼容），随 B31 装配收口一并清。
 *   - 不在这里签发令牌、不验签；令牌签发口径归 identity 模块。
 */

import { SessionBindingRepository, type PgPoolLike } from '../../session/session-binding.js';
import type { ButlerAgentService } from '../../identity/butler-agent.service.js';
import type { WakeRunner } from '../wake-loop.js';
import { createWakeRunner, type WakeLogPort, type WakeSessionPort } from '../wake-runner.js';
import { ButlerSessionAdapter } from './butler-session.adapter.js';
import type { FetchLike } from './http.js';

/** 装配所需的端口侧配置（由 `parseButlerConfig` 从 env 归一）。 */
export interface ButlerRunnerConfig {
  platformUrl: string;
  facadeBasePath: string;
  internalToken: string;
  facadeServiceToken: string;
  facadeModel: string;
  portTimeoutMs: number;
}

export interface ButlerRunnerAssemblyDeps {
  config: ButlerRunnerConfig;
  wakeLog: WakeLogPort;
  /** PG 池：给 session 面绑定仓储查/续接用；缺省则 session adapter 跳过续接直接新开。 */
  pool?: PgPoolLike;
  /** 测试替身 / 覆盖端口；给了就不造 HTTP adapter。 */
  sessionPort?: WakeSessionPort;
  fetcher?: FetchLike;
  /** I45b：管家绑 agent 服务；session 面接线但缺它时 fail-closed（不造无预设会话）。 */
  butlerAgentService?: ButlerAgentService;
}

export interface ButlerRunnerAssembly {
  session: WakeSessionPort;
  runner: WakeRunner;
}

/**
 * 装配 runner；缺料返回 `null`。调用方必须把 `null` 当「未装配」处理，不许自己补空实现。
 */
export function assembleButlerRunner(deps: ButlerRunnerAssemblyDeps): ButlerRunnerAssembly | null {
  const { config, wakeLog } = deps;

  const sessionWired = (config.internalToken ?? '').trim() !== '';

  const session: WakeSessionPort | undefined =
    deps.sessionPort ??
    (!sessionWired || deps.butlerAgentService === undefined
      ? undefined
      : new ButlerSessionAdapter({
          platformUrl: config.platformUrl,
          internalToken: config.internalToken,
          ...(deps.pool === undefined ? {} : { bindings: new SessionBindingRepository(deps.pool) }),
          timeoutMs: config.portTimeoutMs,
          ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
          ...(deps.butlerAgentService === undefined ? {} : { butlerAgentService: deps.butlerAgentService }),
        }));

  if (session === undefined) return null;

  const runner = createWakeRunner({ session, wakeLog });
  return { session, runner };
}
