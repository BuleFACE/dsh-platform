/**
 * B30-I28a · 管家 runner 装配收口。
 *
 * 一句话：把 `session` / `facade` 两个端口的生产 adapter 与既有 `wake_log` 端口喂给
 * `createWakeRunner`，产出 `WakeRunner`；缺料返回 `null`，由 `butler.module.ts` 走既有
 * 「未装配」守卫（不挂空 runner、不静默起第二个 `org-wake` 消费者）。
 *
 * 装配口径：
 *   - 显式注入的 `sessionPort` / `facadePort` 优先（单测替身 / 后续覆盖）；未注入才按配置造 HTTP adapter。
 *   - 内部令牌（session 面）或 facade 服务令牌任一为空 → 不造对应 adapter → 整体 `null`。
 *   - 不在这里签发令牌、不验签；令牌签发口径归 identity 模块。
 */

import { SessionBindingRepository, type PgPoolLike } from '../../session/session-binding.js';
import type { ButlerAgentService } from '../../identity/butler-agent.service.js';
import type { WakeRunner } from '../wake-loop.js';
import {
  createWakeRunner,
  type FacadeChatPort,
  type WakeLogPort,
  type WakeSessionPort,
} from '../wake-runner.js';
import { ButlerSessionAdapter } from './butler-session.adapter.js';
import { FacadeChatAdapter } from './facade-chat.adapter.js';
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
  facadePort?: FacadeChatPort;
  fetcher?: FetchLike;
  /** I45b：管家绑 agent 服务；session 面接线但缺它时 fail-closed（不造无预设会话）。 */
  butlerAgentService?: ButlerAgentService;
}

export interface ButlerRunnerAssembly {
  session: WakeSessionPort;
  facade: FacadeChatPort;
  runner: WakeRunner;
}

/**
 * 装配 runner；缺料返回 `null`。调用方必须把 `null` 当「未装配」处理，不许自己补空实现。
 */
export function assembleButlerRunner(deps: ButlerRunnerAssemblyDeps): ButlerRunnerAssembly | null {
  const { config, wakeLog } = deps;

  const sessionWired = (config.internalToken ?? '').trim() !== '';
  const facadeWired = (config.facadeServiceToken ?? '').trim() !== '';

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

  const facade: FacadeChatPort | undefined =
    deps.facadePort ??
    (!facadeWired
      ? undefined
      : new FacadeChatAdapter({
          platformUrl: config.platformUrl,
          serviceToken: config.facadeServiceToken,
          basePath: config.facadeBasePath,
          ...(config.facadeModel === '' ? {} : { model: config.facadeModel }),
          timeoutMs: config.portTimeoutMs,
          ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
        }));

  if (session === undefined || facade === undefined) return null;

  const runner = createWakeRunner({ session, facade, wakeLog });
  return { session, facade, runner };
}
