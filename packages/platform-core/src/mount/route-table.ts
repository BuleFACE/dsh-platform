/**
 * B29-`I18-挂载` · 挂载路由表：URL → 哪一组 controller + 该请求需要哪个平台 scope。
 *
 * 为什么单独一张表：挂载点是**唯一**知道"哪个路径归谁"的地方。散在中间件里写 if 链，等 I48/I49
 * 再加端点时就会出现"两份真相"。表里三个字段：`route`（归属）、`requiredScope`（8 词定稿）、
 * `selfAuth`（该面自己做鉴权，挂载侧不预判）。
 */

import { BOOTSTRAP_PATH } from '../bootstrap/bootstrap.controller.js';
import { AGENTS_PATH } from '../identity/agents.controller.js';
import { ORG_CONFIG_PATH_PREFIX } from '../org/org-config.controller.js';
import { PRESETS_PATH } from '../org/preset.controller.js';
import { TASKS_PATH } from '../org/task.controller.js';

export const AUTH_EXCHANGE_PATH = '/v1/auth/exchange';
export const AUTH_TOKEN_PATH = '/v1/auth/token';

/** 挂载路径（ticker 与 /mcp 由 I46 的中间件自己接，不在这张表里）。 */
export const MOUNT_PATHS = [
  ORG_CONFIG_PATH_PREFIX,
  PRESETS_PATH,
  TASKS_PATH,
  AGENTS_PATH,
  AUTH_EXCHANGE_PATH,
  AUTH_TOKEN_PATH,
  BOOTSTRAP_PATH,
] as const;

export type MountRoute =
  | 'orgs'
  | 'presets'
  | 'tasks'
  | 'agents'
  | 'auth-exchange'
  | 'auth-token'
  | 'bootstrap';

export interface RouteMatch {
  route: MountRoute;
  /** 需要 8 词里的哪一个；`null` = 挂载侧不预判（`selfAuth` 面）。 */
  requiredScope: string | null;
  /** true = 控制器自己做鉴权（`/v1/auth/*` 本来就是发凭据的地方）。 */
  selfAuth: boolean;
}

/** 前缀匹配但要求目录边界：`/v1/orgs` 与 `/v1/orgs/xxx` 命中，`/v1/orgsfoo` 不命中。 */
function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function readLike(method: string): boolean {
  const m = method.toUpperCase();
  return m === 'GET' || m === 'HEAD';
}

/**
 * 解析请求归属。`path` 只传路径部分（不含 query）。不匹配返回 `null` —— 中间件据此 `next()`，
 * **绝不吞掉别人的请求**（`/mcp`、`/v1/ticker/fire`、facade、healthz 都靠这条让出去）。
 */
export function matchMountRoute(method: string, path: string): RouteMatch | null {
  const clean = path.length > 1 ? path.replace(/\/+$/, '') : path;

  if (clean === AUTH_EXCHANGE_PATH) return { route: 'auth-exchange', requiredScope: null, selfAuth: true };
  if (clean === AUTH_TOKEN_PATH) return { route: 'auth-token', requiredScope: null, selfAuth: true };
  // B32-I09：引导面自己校验部署侧引导令牌，不走平台令牌 scope 预判。
  if (clean === BOOTSTRAP_PATH) return { route: 'bootstrap', requiredScope: null, selfAuth: true };

  if (underPrefix(clean, ORG_CONFIG_PATH_PREFIX)) {
    // 组织配置：读要 org:read，写要 org:write（8 词里这两个是原子词，不是 rw）
    return { route: 'orgs', requiredScope: readLike(method) ? 'org:read' : 'org:write', selfAuth: false };
  }
  if (underPrefix(clean, PRESETS_PATH)) return { route: 'presets', requiredScope: 'preset:rw', selfAuth: false };
  if (underPrefix(clean, TASKS_PATH)) return { route: 'tasks', requiredScope: 'task:rw', selfAuth: false };
  if (underPrefix(clean, AGENTS_PATH)) return { route: 'agents', requiredScope: 'agent:rw', selfAuth: false };
  return null;
}

/** 契约 §2.2 的 `act` → 三个控制器认的 `Subject.typ`（**一行映射，只活在装配侧**）。 */
export function actToSubjectType(act: string): 'user' | 'service' | 'agent' | null {
  switch (act) {
    case 'user':
      return 'user';
    case 'service':
      return 'service';
    case 'agent':
      return 'agent';
    default:
      return null;
  }
}

/**
 * 令牌 scope（8 词定稿）→ 控制器认的旧词。
 *
 * 为什么要有这一层：I21/I23/I25/I16 内部判的是 `preset:read`/`preset:write`/`task:read`/`task:write`/
 * `agent:read`/`agent:write`（8 词定稿之前的口径）。按派单纪律「**不动已合入代码**」，翻译放在装配侧：
 *
 *   preset:rw → preset:read + preset:write
 *   task:rw   → task:read   + task:write
 *   agent:rw  → agent:rw（I16fix 之后 I16 内部已按 8 词判定，原样透传）
 *
 * `*` 通配直通（控制器 `hasScope` 认 `*`）。其余词原样透传。
 */
export function toControllerScopes(scope: readonly string[]): string[] {
  if (scope.includes('*')) return ['*'];
  const out: string[] = [];
  const pairs: Array<[string, string, string]> = [
    ['preset:rw', 'preset:read', 'preset:write'],
    ['task:rw', 'task:read', 'task:write'],
  ];
  for (const word of scope) {
    // `rw` 是超集，控制器不认这个词：展开成 read + write，原词丢掉（免得第 9 个词被记进主体）
    if (pairs.some(([rw]) => rw === word)) continue;
    out.push(word);
  }
  for (const [word, read, write] of pairs) {
    if (!scope.includes(word)) continue;
    out.push(read);
    out.push(write);
  }
  return [...new Set(out)];
}
