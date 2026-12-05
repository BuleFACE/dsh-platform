/**
 * B30-I24 · 进程组键（pool key）派生。
 *
 * 口径：一常驻进程只服务一个（profile × 模型路由 × 预设）组合；预设不同就不能复用进程，
 * 否则后到的会话会跑在别的预设上。本模块把"算组键 / 判同组 / 出可读描述"收成纯函数，
 * 供进程选择入口复用；编码与 `SdkHost` 私有 `keyOf` / `describeKey` 逐字同口径。
 *
 * 注意：预设 id 只承担**进程分组事实**，不进子进程 argv（闭包 CLI 没有 `--preset` 开关，
 * 预设由桥侧渲染成 patch 经 `--patch` 下传，见 sdk-host.ts 注释）。
 */

import type { PoolKey } from './sdk-host.js';

/** 池键段分隔符（与 `SdkHost.keyOf` 一致；调整必须两侧同步）。 */
const KEY_SEPARATOR = '\u0000';

/** 归一预设段：去首尾空白；空值 → 空串（分组时不挂预设）。 */
export function normalizePoolPreset(preset?: string): string {
  return (preset ?? '').trim();
}

/**
 * 进程组稳定键：`profile \0 modelRoute \0 preset`。
 * 与 `SdkHost.keyOf` 同一编码；两个会话算出同一键才复用同一常驻进程。
 */
export function poolGroupKey(key: PoolKey): string {
  return `${key.profile}${KEY_SEPARATOR}${key.modelRoute}${KEY_SEPARATOR}${normalizePoolPreset(key.preset)}`;
}

/**
 * 观测 / 日志可读描述：`<profile>[+<preset>]@<modelRoute>`。
 * 与 `SdkHost.describeKey` 同一口径；池快照 / 启动日志据此看出两组进程的预设段差异。
 */
export function describePoolGroup(key: PoolKey): string {
  const preset = normalizePoolPreset(key.preset);
  return `${key.profile}${preset === '' ? '' : `+${preset}`}@${key.modelRoute}`;
}

/** 两个启动规格是否落在同一进程组（同 profile / 路由 / 预设）。 */
export function samePoolGroup(a: PoolKey, b: PoolKey): boolean {
  return poolGroupKey(a) === poolGroupKey(b);
}
