import { extractAdapter, isCoreReady, type HealthzResult } from './health.js';
import type { CoreSource, ShellPhase, ShellStatus } from './shared.js';

/**
 * 状态视图判定（纯逻辑，可单测）：把健康探测结果、归属来源、是否超时映射为
 * 等待页四态之一与中文文案；停止许可只对本壳自管实例开放。
 */

export interface ViewInput {
  health: HealthzResult;
  source: CoreSource;
  timedOut: boolean;
  autoStartCore: boolean;
  ownedPids: number[];
  elapsedMs: number;
}

export interface ViewDecision {
  phase: ShellPhase;
  message: string;
  stopAllowed: boolean;
}

export function decideView(input: ViewInput): ViewDecision {
  const ready = isCoreReady(input.health);
  const stopAllowed = input.source === 'owned';

  if (ready) {
    if (input.source === 'external') {
      return {
        phase: 'external',
        message: '检测到外部运行中的服务，状态就绪，即将进入门户。该服务由外部启动，本壳不会停止它。',
        stopAllowed: false,
      };
    }
    return {
      phase: 'ready',
      message: '本地服务已就绪，正在进入门户…',
      stopAllowed,
    };
  }

  if (!input.health.reachable) {
    if (input.timedOut) {
      return {
        phase: 'error',
        message: input.autoStartCore
          ? '本地服务启动超时，尚未就绪。请查看本地服务日志后点击重试。'
          : '未检测到本地服务，且未配置自动启动命令。请确认服务地址，或配置启动命令后点击重试。',
        stopAllowed,
      };
    }
    if (input.source === 'owned') {
      return { phase: 'waiting', message: '本壳已拉起本地服务，正在等待就绪…', stopAllowed };
    }
    if (input.source === 'external') {
      return { phase: 'waiting', message: '检测到外部实例，正在等待其就绪…', stopAllowed: false };
    }
    return {
      phase: 'waiting',
      message: input.autoStartCore
        ? '正在启动本地服务，请稍候…'
        : '未检测到本地服务；可点击重试重新探测。',
      stopAllowed: false,
    };
  }

  // 可达但未就绪：HTTP 异常或顶层 ok 不为 true
  if (input.timedOut) {
    const reason = input.health.error ?? '响应内容不符合就绪口径';
    return {
      phase: 'error',
      message: `服务已响应但未就绪（${reason}），请检查后点击重试。`,
      stopAllowed,
    };
  }
  return { phase: 'waiting', message: '服务已响应，等待进入就绪状态…', stopAllowed };
}

/** 汇总为渲染进程状态报文。 */
export function buildStatus(
  input: ViewInput,
  portalUrl: string,
  coreUrl: string,
): ShellStatus {
  const view = decideView(input);
  return {
    phase: view.phase,
    source: input.source,
    coreUrl,
    portalUrl,
    message: view.message,
    healthzRaw: input.health.rawBody,
    adapter: extractAdapter(input.health.json),
    ownedPids: input.ownedPids,
    stopAllowed: view.stopAllowed,
    elapsedMs: input.elapsedMs,
  };
}
