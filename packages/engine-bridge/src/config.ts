import type { BridgeConfig } from './types.js';

const DEFAULT_BRIDGE_PORT = 8100;
const DEFAULT_PATCH_PATH = '/opt/dsh/patch.yml';
const DEFAULT_WORKSPACE_ROOT = '/workspace';
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

function readPort(raw: string | undefined): number {
  const parsed = Number(raw ?? DEFAULT_BRIDGE_PORT);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`DSH_BRIDGE_PORT 非法: ${raw}`);
  }
  return parsed;
}

function readNonNegativeInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`环境变量值非法: ${raw}`);
  }
  return parsed;
}

/**
 * 从进程环境加载桥配置。凭据（DOUBAO_API_KEY）不在此解析——子进程直接继承
 * 进程环境，桥本身不读取、不记录、不转发 key 明文。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const patchPathRaw = env.DSH_PATCH_PATH ?? DEFAULT_PATCH_PATH;
  const patchPath = patchPathRaw.trim() === '' ? null : patchPathRaw;

  const dshBin = env.DSH_BIN?.trim() || 'dsh';
  const workspaceRoot = (env.DSH_WORKSPACE_ROOT ?? DEFAULT_WORKSPACE_ROOT).trim() || DEFAULT_WORKSPACE_ROOT;

  return {
    port: readPort(env.DSH_BRIDGE_PORT),
    patchPath,
    dshCommand: [dshBin],
    workspaceRoot,
    idleTimeoutMs: readNonNegativeInt(env.BRIDGE_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS),
    maxBodyBytes: readNonNegativeInt(env.BRIDGE_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    internalToken: (env.DSH_INTERNAL_TOKEN ?? '').trim(),
  };
}
