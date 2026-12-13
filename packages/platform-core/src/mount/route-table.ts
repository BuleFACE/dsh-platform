/**
 * B29-`I18-挂载` · 挂载路由表：URL → 哪一组 controller + 该请求需要哪个平台 scope。
 *
 * 为什么单独一张表：挂载点是**唯一**知道"哪个路径归谁"的地方。散在中间件里写 if 链，等 I48/I49
 * 再加端点时就会出现"两份真相"。表里三个字段：`route`（归属）、`requiredScope`（8 词定稿）、
 * `selfAuth`（该面自己做鉴权，挂载侧不预判）。
 */

import { BOOTSTRAP_PATH } from '../bootstrap/bootstrap.controller.js';
import { FOURLIB_CONTEXT_PATH } from '../fourlib/fourlib-context.controller.js';
import {
  FOURLIB_RESOURCE_SEGMENT,
  FOURLIB_SEGMENT,
  matchFourLibPath,
} from '../fourlib/fourlib.controller.js';
import { AGENTS_PATH } from '../identity/agents.controller.js';
import { matchMembersPath } from '../org/members.controller.js';
import { ORG_CONFIG_PATH_PREFIX } from '../org/org-config.controller.js';
import { PRESETS_PATH } from '../org/preset.controller.js';
import { TASKS_PATH } from '../org/task.controller.js';

export const AUTH_EXCHANGE_PATH = '/v1/auth/exchange';
export const AUTH_TOKEN_PATH = '/v1/auth/token';

/**
 * 成员面路径（B35-I14）。
 *
 * `members.controller.ts` 只导出路径片段 `MEMBERS_SEGMENT = 'members'`（它和 I21 共用 `/v1/orgs` 前缀，
 * 但没把整条前缀做成常量），所以完整前缀在**本表**拼一次——路径归属是这张表的职责，控制器不必为此改文件。
 * 形状与 `org-config.controller.ts` 的 `ORG_CONFIG_PATH_PREFIX` 同款（`:orgId` 只是展示用占位）。
 */
export const MEMBERS_PATH_PREFIX = `${ORG_CONFIG_PATH_PREFIX}/:orgId/members`;

/**
 * 四库面路径（B36-I02）。
 *
 * 形状与 `MEMBERS_PATH_PREFIX` 同款：段名**不在这里重写**，直接复用 `fourlib.controller.ts` 导出的
 * `FOURLIB_SEGMENT` / `FOURLIB_RESOURCE_SEGMENT`——段名只有一份真相，装配侧多写一个字面量就会在
 * 段名改动的当天静默失配。`:orgId` 只是展示用占位。
 */
export const FOURLIB_PATH_PREFIX = `${ORG_CONFIG_PATH_PREFIX}/:orgId/${FOURLIB_SEGMENT}/${FOURLIB_RESOURCE_SEGMENT}`;

/** 挂载路径（ticker 与 /mcp 由 I46 的中间件自己接，不在这张表里）。 */
export const MOUNT_PATHS = [
  ORG_CONFIG_PATH_PREFIX,
  // B35-I14 · 成员面挂在 `/v1/orgs/:orgId/members` 之下，单独列一条（`status().routes` 直接读这份）
  MEMBERS_PATH_PREFIX,
  // B36-I02 · 四库面挂在 `/v1/orgs/:orgId/fourlib/resource` 之下，同样单列一条（第 9 条）
  FOURLIB_PATH_PREFIX,
  // B37-I06 · 四库上下文合并视图（引擎内插件回连）：`GET /v1/fourlib/context`（第 10 条）
  FOURLIB_CONTEXT_PATH,
  PRESETS_PATH,
  TASKS_PATH,
  AGENTS_PATH,
  AUTH_EXCHANGE_PATH,
  AUTH_TOKEN_PATH,
  BOOTSTRAP_PATH,
] as const;

export type MountRoute =
  | 'orgs'
  | 'members'
  | 'fourlib'
  | 'fourlib-context'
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
  // B37-I06：四库上下文端点由控制器自己做**服务令牌**校验（`Authorization: Bearer` / `X-Dsh-Service-Token`，
  // 平台令牌 claims → orgId），不走挂载侧的平台令牌 scope 预判（`selfAuth: true`）。精确匹配，避免近似段串台。
  if (clean === FOURLIB_CONTEXT_PATH) return { route: 'fourlib-context', requiredScope: null, selfAuth: true };

  // B35-I14 · 成员面必须先于 `/v1/orgs` 的**前缀**判定，否则会被 `orgs` 抢走（`/v1/orgs/org-a/members`
  // 也 under `/v1/orgs`）。判定直接复用控制器自己导出的 `matchMembersPath`：路径解析只有一份真相，
  // 顺带把 `/v1/orgs/org-a/membersX` 这类近似段排掉（它按「整段等于 members」判）。
  //
  // scope 取**读级别**：GET 只判 `org:read`（写失败不冤枉读），`invite`/`changeRole`/`remove` 的
  // `org:write` 由 `MembersController` 内部 `hasScope('org:write')` 判（#397 判据 8）。若照 `orgs` 那样
  // 在 route 层也判 `org:write`，只会把"只有 org:write 没有 org:read"的令牌在 POST 上多拦一次，
  // 与控制器结论一致、没有额外收益，故这里统一给读级别。
  if (matchMembersPath(clean) !== null) {
    return { route: 'members', requiredScope: 'org:read', selfAuth: false };
  }
  // B36-I02 · 四库面与成员面同款：**必须**先于 `/v1/orgs` 的前缀判定（`/v1/orgs/org-a/fourlib/resource`
  // 也 under `/v1/orgs`）。判定直接复用 `fourlib.controller.ts` 导出的 `matchFourLibPath`（**整段**判定，
  // 段数/段名不符一律不命中），所以 `/v1/orgs/a/fourlibX`、`/v1/orgs/a/fourlib/resourceX` 仍归 `orgs`，
  // 装配侧不另写一份前缀判断。
  //
  // scope 取**读级别** `org:read`（判据 3）：写操作要用 `org:write`，但那一步由控制器侧判，
  // 挂载层若也判 `org:write` 只会把"只有 org:write 没有 org:read"的令牌在 POST 上多拦一次，
  // 与控制器结论一致、没有额外收益 —— 与 members 分支同一条推理。
  if (matchFourLibPath(clean) !== null) {
    return { route: 'fourlib', requiredScope: 'org:read', selfAuth: false };
  }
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
