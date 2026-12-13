/**
 * B37-I06 · 四库上下文合并视图端点：`GET /v1/fourlib/context`。
 *
 * ## 为什么有这个端点
 *
 * `@dsh/dsh-plugin-fourlib-context`（B37-I03b）每轮 `agent/pre-step` 调 `GET <baseUrl>/v1/fourlib/context`
 * 取「按组织过滤的四库合并视图」注入系统提示词。插件在此之前**已合入但未生效**：平台侧根本没有这个
 * 端点（`fourlib/` 下只有 `/v1/orgs/:orgId/fourlib/resource` 面），插件只能走降级（注入空、不阻断）。
 * 本条补上端点，让注入真正生效。
 *
 * ## 判据 0 结论：走 A（降级），orgId 从令牌 claims 取，user 层不注入
 *
 * 引擎 `agent/pre-step` 的 ctx 形状是 `{agent, messages, turn, step, signal}`（`docs/dsh-plugin-runtime-facts.md:176-177`，
 * 源码锚 `dsh-agent/lib/types/runtime-types.d.ts:304-310`），**没有** userId / orgId / sessionId / scope；
 * 身份也不进 env / 命令行（H1）。业务 scope 由上游会话服务 / 四库网关解析后经 `scope.json` 载体透传
 * （`docs/agent-memory-plugin.md:1028` C1、§8.1:712-730），不在 pre-step ctx 里。所以插件拿不到身份头，
 * 只能走 A：服务端从**平台令牌 claims 的 `org`** 取 orgId。
 *
 * **A 是降级**：user 层（个人偏好 / 个人规则 / user 级记忆）在该通路下不可用，仅 platform 层恒可注入；
 * 补齐路径见 `B37-debt-05`（待引擎侧提供 userId 后补齐）。本端点**绝不回退默认组织**：无 org claim ⇒ `400 ORG_REQUIRED`。
 *
 * ## 鉴权（平台令牌，claims → orgId）
 *
 * 复刻 `butler/mcp.controller.ts` 的 header 口径：`Authorization: Bearer <token>`（优先）或
 * `X-Dsh-Service-Token: <token>`，两者都是**同一枚平台令牌**（ES256 JWT，`act ∈ user|service|agent`，
 * `org` claim 即 orgId，签发侧见 `identity/token.service.ts:314-369` / `identity/service-auth.controller.ts`）。
 * 校验复用平台验签器（`TokenService.verify` + epoch），**fail-closed**：
 *   - 令牌验签器未配置（identity 休眠 / 无 ES256 私钥）⇒ `401 TOKEN_MISCONFIGURED`（不是"免鉴权"）；
 *   - 缺令牌 / 令牌错 / 过期 / 验签失败 ⇒ `401 UNAUTHORIZED`；
 *   - 两种 header 写法都能过。
 * 这一层是**端口**（`FourLibContextAuthPort`）：生产由 `mount.runtime.ts` 用真 `TokenService` 接线，测试注入桩。
 *
 * ## 响应契约（真相源是插件 `parseView` 的实测行为，不是文档）
 *
 * 逐块对齐 `packages/dsh-plugin-fourlib-context/src/source.ts` 的 `parseView`：
 * ```json
 * { "memory":[{"key","value"}],
 *   "knowledge":[{"key","value","status":"unique|conflict","scopes":[]}],
 *   "rules":[{"key","value","status","scopes":[]}],
 *   "params":[{"key","value"}],
 *   "conflicts":[{"key","scopes":[]}] }
 * ```
 *   - `{}` 是合法的"本轮无上下文"（插件按空视图处理，不记降级）；
 *   - 有内容但块名不认识 ⇒ 插件判 `shape_invalid`，所以只要有任何条目就必须带上五个已知块名；
 *   - 额外 `truncated: true`（有内容且被截断时）是被 `parseView` 忽略的未知键，不破坏解析。
 * 块内**按 key 码位序（非 localeCompare）+ 同 key 去重（保留首条）**，与插件 `render.ts` 的 `normalizeEntries` 同口径，
 * 避免服务端一套序、插件再排一次。
 *
 * ## 租户 / 审计 / 上限
 *
 *   - 租户过滤：`merge` / `resolveParams` 的 ctx 恒带非空 `orgId`，谓词由 provider 落到 `org_id` 上（B36 规矩，不许全表扫）；
 *   - 审计：落 1 条 `fourlib.context.serve`（顶层 `orgId` + 各块条数），`payload` **不含 value 正文**；审计失败只 warn、不阻断响应；
 *   - 上限：条数（每块）+ 字节（总量）双闸，超限截断并置 `truncated: true`，不抛错、不无界返回。
 *
 * ## scope **分级放行**（有则必含 `org:read`，无则放行并审计 `scope_absent`）
 *
 * 口径（项目负责人最终裁定）：
 *   - **令牌带 `scope` claim（非空）** ⇒ 必须含 `org:read`（或 `*`），否则 `403 TOKEN_SCOPE_MISMATCH`
 *     （`details: { required: 'org:read', have: [...] }`）——声明了能力边界就必须判，不判等于声明无效；
 *   - **令牌没有 `scope` claim（空）** ⇒ 放行，但审计标 `scope_absent: true` ——
 *     "没声明" ≠ "没权限"（`/v1/auth/token` 既定口径：请求不带 scope → 载荷不写 scope、响应回 `scope: []`，
 *     `service-auth.controller.ts:14-15`）；当"权限为空"会直接把 I03b 通路打死（插件 403 → 注入空）。
 *
 * 判据 0（A）下，签发侧**不能证明** IM 插件令牌会带 `org:read`：
 *   1. **仓内没有 `act=agent` 档令牌的签发调用点**——`tokens.issue({...})` 只有
 *      `identity/auth.controller.ts:301`（user）与 `identity/service-auth.controller.ts:252`（service）；
 *      `b29-api-v1.md:139` 亦写"agent 令牌仅在 I16 注册 + I47 演示时使用"。
 *   2. service 档 `scope` 是**可选 claim**（`token.service.ts:15-17,112-116`；`service-auth.controller.ts:14-15,250-259`），
 *      实际值来自部署级 `DSH__IDENTITY__CLIENTSCOPES`（`identity.module.ts:368`），仓内无该配置。
 *   3. `DSH__FOURLIB_CONTEXT_TOKEN` **仓内未被任何代码物化**（仅插件 `source.ts:188-189` 读 env）。
 *   ⇒ 判定为**未确定**：分级两支都实现、都有用例；"确定插件令牌签发是否带 `org:read`"记待办（签发侧配置）。
 *
 * 等价防护（在 scope 之外叠加）：
 *   - **只读**：只接受 `GET`/`HEAD`，无写入能力（写仍走 B36 `org:write` 面）；
 *   - **组织只从 claims 取**：无默认组织回退（缺 org ⇒ `400 ORG_REQUIRED`），头冲突 ⇒ `403 ORG_MISMATCH`，不能选别的组织；
 *   - **仅接受 `act ∈ user|service|agent`** 的有效未过期平台 JWT（其它 `act` / 验签器未配置 ⇒ `401`）；
 *   - **每次服务落审计** `fourlib.context.serve`（`orgId` + 各块计数 + `scope_absent`/`scope`，无 value 正文）；
 *   - 返回不扩大可见面（platform/assistant/project 层按令牌主体解析，跨组织一条不出）。
 *
 * 本文件是**框架无关**的 `handleHttp(纯入参 → 纯出参)`（与 `fourlib.controller.ts` 同款）：DI / HTTP 挂载在 `mount/**`。
 *
 * ## B37-I08 · §25.3 轮换义务的落点（本条只做②，①③在别处）
 *
 *   ① **到期前 7 天告警**：本文件只定阈值 `FOURLIB_CONTEXT_EXPIRING_THRESHOLD_SECONDS`（7 天）
 *      与告警串 `FOURLIB_CONTEXT_EXPIRING_ALERT = 'fourlib-context-token-expiring'`；
 *      **实际 cron 巡检归 I07（`deploy/**`）**，本条不实现（`deploy/**` 禁碰）。
 *   ② **401 打 WARN + 审计 `fourlib.context.unauthorized`**：本文件实现（见 `recordUnauthorized`）。
 *   ③ **轮换 checklist**：`docs/reviews/B37-批末材料.md`（不在本文件）。
 *
 * 为什么②必须在本文件：四库注入的失败模式是「401 累积而插件静默降级注入空」，不给 401 留审计
 * 就等于把「令牌过期」伪装成「本轮本来就没有上下文」。
 */

import type { AuditEventInput } from '../audit/audit.types.js';
import type {
  MergedEntry,
  MergedResult,
  ResolvedParam,
  ResourceType,
  ScopeContext,
} from './fourlib.types.js';

/* ───────────────────────────── 常量 ───────────────────────────── */

/** 端点路径（挂载侧与控制器共用，段名只有一份真相）。 */
export const FOURLIB_CONTEXT_PATH = '/v1/fourlib/context';

/** 服务令牌请求头（两选一，`Authorization` 优先）。与 butler `/mcp` 同款。 */
export const FOURLIB_CONTEXT_TOKEN_HEADER = 'x-dsh-service-token';
/** 组织头（A 下可选；给了且与 claims 不一致 ⇒ `403 ORG_MISMATCH`，为将来走 B 预留）。 */
export const FOURLIB_CONTEXT_ORG_HEADER = 'x-dsh-org-id';
/** 用户头（A 下**忽略**：user 层不注入；出现只为记录错误码口径，不参与鉴权）。 */
export const FOURLIB_CONTEXT_USER_HEADER = 'x-dsh-user-id';

/** 审计动作名（判据 5 钉死）。 */
export const FOURLIB_CONTEXT_AUDIT_ACTION = 'fourlib.context.serve';

/**
 * B37-I08 · §25.3② 401 审计动作名（本条实现，批负责人钉死）。
 *
 * 为什么单独一条：service 档曾只有 1800s，令牌一过期就是「401 累积 + 插件静默降级注入空」，
 * 而 `serve` 审计只在成功时落，出事时审计里**一条都不留**。这条让「谁在拿过期/错令牌打这个端点」
 * 可查——payload 只有错误码，**不含令牌、不含请求头、不含正文**。
 */
export const FOURLIB_CONTEXT_UNAUTHORIZED_AUDIT_ACTION = 'fourlib.context.unauthorized';

/**
 * B37-I08 · §25.3① 到期前告警阈值（秒）：**7 天**。
 *
 * 本条只定阈值与告警串；**实际 cron 巡检归 I07（`deploy/**`，本条禁碰）**。
 */
export const FOURLIB_CONTEXT_EXPIRING_THRESHOLD_SECONDS = 7 * 24 * 60 * 60;

/** 告警串（I07 的巡检任务按这个名字告警，改名等于让告警静默消失）。 */
export const FOURLIB_CONTEXT_EXPIRING_ALERT = 'fourlib-context-token-expiring';

/** 缺省上限：每块最多 200 条、整包最多 64KB（够正常量级，又不会无界）。 */
export const DEFAULT_FOURLIB_CONTEXT_MAX_ITEMS = 200;
export const DEFAULT_FOURLIB_CONTEXT_MAX_BYTES = 64 * 1024;

/** 五个块名的固定输出顺序（memory → knowledge → rules → params → conflicts，与插件块序一致）。 */
const BLOCK_ORDER = ['memory', 'knowledge', 'rules', 'params', 'conflicts'] as const;
type BlockName = (typeof BLOCK_ORDER)[number];

/* ───────────────────────────── 形状 ───────────────────────────── */

export type FourLibContextHeaders = Record<string, string | undefined>;

export interface FourLibContextRequest {
  method: string;
  path: string;
  headers: FourLibContextHeaders;
}

export interface FourLibContextResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 令牌 claims → 作用域上下文（A：只有 org 必填，其余据主体类型尽力填充，绝不臆造归属）。 */
export interface FourLibContextClaims {
  /** 令牌 `org` claim（非空；空则控制器回 `400 ORG_REQUIRED`）。 */
  orgId: string;
  actorType: 'user' | 'service' | 'agent';
  /** 令牌 `sub`（user 档 = userId；agent 档 = agentId；service 档 = clientId）。审计 actor 用它。 */
  subject: string;
  /** 已解析出的 user 层主体（仅 `act=user` 时由 `sub` 直译；service/agent 档不下放 user 层）。 */
  userId?: string;
  /** 已解析出的 assistant 层主体（保留位；当前 A 不通路，恒缺省）。 */
  assistantId?: string;
  /**
   * 令牌的 `scope` claim。**空数组 / 缺省 = 载荷里没有 scope**（`TokenService.verify` 的 `readClaimList` 口径）。
   * 分级放行用它判定："有 scope 必须含 org:read；无 scope 放行并审计 scope_absent"。
   */
  scope?: readonly string[];
}

export type FourLibContextAuthOutcome =
  | { ok: true; claims: FourLibContextClaims }
  | { ok: false; status: number; code: string; message: string };

/** 鉴权端口：生产是真平台令牌验签器；测试注入桩。允许同步或异步实现。 */
export interface FourLibContextAuthPort {
  authorize(headers: FourLibContextHeaders): Promise<FourLibContextAuthOutcome> | FourLibContextAuthOutcome;
}

/** 服务端口：结构上即 `FourLibService` 的读子集（`merge` + `resolveParams`），不 import provider。 */
export interface FourLibContextServicePort {
  merge(resourceType: ResourceType, context: ScopeContext): Promise<MergedResult>;
  resolveParams(context: ScopeContext): Promise<Map<string, ResolvedParam>>;
}

/** 审计端口：与 `AuditService.record` 同签名（结构兼容，不依赖 Nest）。 */
export type FourLibContextAuditPort = (input: AuditEventInput) => Promise<void>;

export interface FourLibContextLimits {
  /** 每块最多条数（缺省 200）。 */
  maxItemsPerBlock: number;
  /** 整包最多字节（缺省 64KB）。 */
  maxBytes: number;
}

export interface FourLibContextControllerOptions {
  auth: FourLibContextAuthPort;
  service: FourLibContextServicePort;
  /** 审计端口；不注入 = 不写审计（不造假实现）。 */
  audit?: FourLibContextAuditPort;
  /** 审计写失败时的观测口（响应不因此失败）。 */
  onAuditError?: (error: Error, input: AuditEventInput) => void;
  /** 上限；缺省 `DEFAULT_FOURLIB_CONTEXT_MAX_ITEMS` / `DEFAULT_FOURLIB_CONTEXT_MAX_BYTES`。 */
  limits?: Partial<FourLibContextLimits>;
  /**
   * B37-I08 · §25.3② 的 WARN 出口（401 时调用）。缺省 → `console.warn`（Nest 侧可注入 `Logger.warn`；
   * 装配在 `mount/**`，本条白名单不含，故留可选口 + 控制台兜底，绝不"静默只审计"）。
   */
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  /** 401 审计写失败时的观测口（与 `onAuditError` 同款旁路）。 */
  onUnauthorizedAuditError?: (error: Error, input: AuditEventInput) => void;
  onError?: (error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }) => void;
}

/** 单块条目：memory / params 是 `{key,value}`；knowledge / rules 是 `{key,value,status,scopes}`；conflicts 是 `{key,scopes}`。 */
type ScalarBlock = Array<{ key: string; value: string }>;
type MergedBlock = Array<{ key: string; value: string; status: 'unique' | 'conflict'; scopes: string[] }>;
type ConflictBlock = Array<{ key: string; scopes: string[] }>;

/* ───────────────────────────── 小工具 ───────────────────────────── */

function jsonResponse(status: number, payload: unknown): FourLibContextResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  };
}

function errorResponse(status: number, code: string, message: string, details?: Record<string, unknown>): FourLibContextResponse {
  return jsonResponse(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function header(headers: FourLibContextHeaders, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** 码位序比较（稳定、跨平台一致；不用 `localeCompare`，与插件 `render.ts` 同口径）。 */
function byKey<T extends { key: string }>(a: T, b: T): number {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

/** 排序 + 同 key 去重（保留首条），不改入参。 */
function normalizeEntries<T extends { key: string }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of [...entries].sort(byKey)) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

function toMergedBlock(entries: MergedEntry[]): MergedBlock {
  return normalizeEntries(
    entries.map((entry) => ({
      key: entry.key,
      value: entry.active.value,
      status: entry.status,
      scopes: entry.layers.map((layer) => layer.scope),
    })),
  );
}

function toScalarBlock(entries: MergedEntry[]): ScalarBlock {
  return normalizeEntries(entries.map((entry) => ({ key: entry.key, value: entry.active.value })));
}

function toConflictBlock(entries: MergedEntry[]): ConflictBlock {
  return normalizeEntries(entries.map((entry) => ({ key: entry.key, scopes: entry.layers.map((layer) => layer.scope) })));
}

function byteLen(input: unknown): number {
  return Buffer.byteLength(JSON.stringify(input), 'utf8');
}

/* ───────────────────────────── 视图装配 ───────────────────────────── */

interface AssembledView {
  body: Record<string, unknown>;
  counts: Record<BlockName, number>;
  truncated: boolean;
  total: number;
}

/**
 * 把四块原始条目装成「受上限约束的响应体」：
 *   1. 每块先按条数上限截断；
 *   2. 再按固定块序做字节预算（确定性），超预算即停并置 `truncated`；
 *   3. 全空 ⇒ `{}`（插件当空视图）；有任何条目 ⇒ 五个块名齐全。
 */
export function assembleView(input: {
  memory: ScalarBlock;
  knowledge: MergedBlock;
  rules: MergedBlock;
  params: ScalarBlock;
  conflicts: ConflictBlock;
  limits: FourLibContextLimits;
}): AssembledView {
  const source: Record<BlockName, Array<{ key: string }>> = {
    memory: input.memory,
    knowledge: input.knowledge,
    rules: input.rules,
    params: input.params,
    conflicts: input.conflicts,
  };

  let truncated = false;
  let budget = input.limits.maxBytes;
  let included = 0;
  const out: Record<BlockName, Array<{ key: string }>> = {
    memory: [],
    knowledge: [],
    rules: [],
    params: [],
    conflicts: [],
  };
  const counts: Record<BlockName, number> = { memory: 0, knowledge: 0, rules: 0, params: 0, conflicts: 0 };

  for (const block of BLOCK_ORDER) {
    let capped = source[block];
    if (capped.length > input.limits.maxItemsPerBlock) {
      capped = capped.slice(0, input.limits.maxItemsPerBlock);
      truncated = true;
    }
    for (const item of capped) {
      // +1 近似逗号；不足以吃掉整包上限，但能保证"截断且不超上限"的方向正确。
      const cost = byteLen(item) + 1;
      const fits = cost <= budget;
      if (!fits && included > 0) {
        truncated = true;
        break;
      }
      // 整包一条都还没收时，即便单条超字节也收下（否则会返回 `{}`——把"有数据但太长"伪装成"本轮无上下文"）。
      if (!fits) truncated = true;
      budget -= cost;
      out[block].push(item);
      counts[block] += 1;
      included += 1;
    }
  }

  const total = counts.memory + counts.knowledge + counts.rules + counts.params + counts.conflicts;
  if (total === 0) {
    return { body: {}, counts, truncated, total };
  }

  const body: Record<string, unknown> = {
    memory: out.memory,
    knowledge: out.knowledge,
    rules: out.rules,
    params: out.params,
    conflicts: out.conflicts,
  };
  // 有内容且被截断才标注；空视图不夹带任何元信息（否则会变成"有内容但无已知块"的非法形状）。
  if (truncated) body.truncated = true;
  return { body, counts, truncated, total };
}

/** 从 claims 造 ScopeContext（A：orgId 必有；user 层仅 `act=user` 才下放）。 */
export function scopeContextOf(claims: FourLibContextClaims): ScopeContext {
  const ctx: ScopeContext = { orgId: claims.orgId };
  if (claims.userId !== undefined && claims.userId !== '') ctx.userId = claims.userId;
  if (claims.assistantId !== undefined && claims.assistantId !== '') ctx.assistantId = claims.assistantId;
  return ctx;
}

/* ───────────────────────────── 控制器 ───────────────────────────── */

export class FourLibContextController {
  private readonly limits: FourLibContextLimits;

  constructor(private readonly options: FourLibContextControllerOptions) {
    this.limits = {
      maxItemsPerBlock: options.limits?.maxItemsPerBlock ?? DEFAULT_FOURLIB_CONTEXT_MAX_ITEMS,
      maxBytes: options.limits?.maxBytes ?? DEFAULT_FOURLIB_CONTEXT_MAX_BYTES,
    };
  }

  async handleHttp(request: FourLibContextRequest): Promise<FourLibContextResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const path = (request.path.split('?')[0] ?? '').replace(/\/+$/, '');
    if (path !== FOURLIB_CONTEXT_PATH) return errorResponse(404, 'NOT_FOUND', '路由不存在');
    if (method !== 'GET' && method !== 'HEAD') return errorResponse(404, 'NOT_FOUND', '路由或方法不支持');
    const head = method === 'HEAD';

    // ① 鉴权（平台令牌；fail-closed）
    let auth: FourLibContextAuthOutcome;
    try {
      auth = await this.options.auth.authorize(request.headers);
    } catch (error) {
      this.notify(asError(error), { phase: 'auth' });
      await this.recordUnauthorized('UNAUTHORIZED', '鉴权不可用');
      return errorResponse(401, 'UNAUTHORIZED', '鉴权不可用');
    }
    if (!auth.ok) {
      this.notify(new Error(`fourlib-context 鉴权失败：${auth.code}`), { phase: 'auth' });
      if (auth.status === 401) await this.recordUnauthorized(auth.code, auth.message);
      return errorResponse(auth.status, auth.code, auth.message);
    }

    // ② 组织解析：只认 claims，缺 org ⇒ 400；绝不回退默认组织（H1）。
    const orgId = auth.claims.orgId.trim();
    if (orgId === '') {
      return errorResponse(400, 'ORG_REQUIRED', '令牌缺少组织（org claim），拒绝服务');
    }
    // 头与 claims 冲突 ⇒ 403（A 下组织头可选；给了就必须与 claims 一致，为走 B 预留同一道闸）。
    const orgHeader = header(request.headers, FOURLIB_CONTEXT_ORG_HEADER)?.trim();
    if (orgHeader !== undefined && orgHeader !== '' && orgHeader !== orgId) {
      return errorResponse(403, 'ORG_MISMATCH', '请求头组织与令牌 claims 不一致', { orgId });
    }
    // `X-Dsh-User-Id` 在 A 下**不消费**（user 层不注入）；故意不读，避免给出"user 层已生效"的假象。

    // ②' scope **分级放行**：有 scope claim ⇒ 必须含 org:read（或 *）；无 scope claim ⇒ 放行并审计 scope_absent。
    const tokenScope = [...(auth.claims.scope ?? [])];
    const scopeAbsent = tokenScope.length === 0;
    if (!scopeAbsent && !tokenScope.includes('org:read') && !tokenScope.includes('*')) {
      this.notify(new Error('fourlib-context 鉴权失败：TOKEN_SCOPE_MISMATCH'), { phase: 'auth', orgId });
      return errorResponse(403, 'TOKEN_SCOPE_MISMATCH', '令牌 scope 不含 org:read', {
        required: 'org:read',
        have: tokenScope,
      });
    }

    // ③ 取数（全部带 orgId 谓词；任一失败 ⇒ 503，不返回半包脏视图）
    const ctx = scopeContextOf({ ...auth.claims, orgId });
    const startedAt = Date.now();
    let memory: ScalarBlock;
    let knowledge: MergedBlock;
    let rules: MergedBlock;
    let params: ScalarBlock;
    let conflicts: ConflictBlock;
    try {
      const [memoryMerged, knowledgeMerged, rulesMerged, paramsMap] = await Promise.all([
        this.options.service.merge('memory', ctx),
        this.options.service.merge('knowledge', ctx),
        this.options.service.merge('rule', ctx),
        this.options.service.resolveParams(ctx),
      ]);
      memory = toScalarBlock(memoryMerged.entries);
      knowledge = toMergedBlock(knowledgeMerged.entries);
      rules = toMergedBlock(rulesMerged.entries);
      params = normalizeEntries([...paramsMap.values()].map((p) => ({ key: p.key, value: p.value })));
      conflicts = toConflictBlock([...knowledgeMerged.conflicts, ...rulesMerged.conflicts]);
    } catch (error) {
      this.notify(asError(error), { phase: 'read', orgId });
      return errorResponse(503, 'UPSTREAM_UNAVAILABLE', '四库读取不可用，稍后重试');
    }

    // ④ 组装 + 截断
    const view = assembleView({ memory, knowledge, rules, params, conflicts, limits: this.limits });

    // ⑤ 审计（旁路：失败只 warn，不改响应）
    await this.recordServe(auth.claims, orgId, view, Date.now() - startedAt, { scopeAbsent, scope: tokenScope });

    const response = jsonResponse(200, view.body);
    // HEAD 不回 body（与 HTTP 语义一致；状态与头部照常）。
    return head ? { ...response, body: '' } : response;
  }

  private async recordServe(
    claims: FourLibContextClaims,
    orgId: string,
    view: AssembledView,
    latencyMs: number,
    scopeInfo: { scopeAbsent: boolean; scope: string[] },
  ): Promise<void> {
    const audit = this.options.audit;
    if (audit === undefined) return;
    const event: AuditEventInput = {
      actor: `${claims.actorType}:${claims.subject === '' ? 'unknown' : claims.subject}`,
      scope: 'platform',
      action: FOURLIB_CONTEXT_AUDIT_ACTION,
      orgId,
      status: 'success',
      latencyMs,
      // payload 只放计数 + 截断 + scope 判定，**不含任何 value 正文**（B36 口径）。
      payload: {
        counts: { ...view.counts },
        total: view.total,
        truncated: view.truncated,
        scope_absent: scopeInfo.scopeAbsent,
        scope: [...scopeInfo.scope],
      },
    };
    try {
      await audit(event);
    } catch (error) {
      this.notifyAuditError(asError(error), event);
    }
  }

  /**
   * B37-I08 · §25.3②：401 一律**打 WARN + 审计** `fourlib.context.unauthorized`。
   *
   * 三条硬边界：
   *   1. **payload 不含令牌 / 请求头 / 正文**——401 的请求往往带着过期令牌，把令牌写进审计
   *      等于把它永久留在库里（`fingerprint` 也不写：这里连令牌都没解析成功，拿不到可信指纹）。
   *   2. **不臆造主体与组织**：未通过鉴权的请求没有可信 `actor` / `orgId`，故 `actor:'unknown'`、
   *      `orgId` 缺省（落 NULL）；宁缺勿假（`audit.types.ts:94-101` 同一口径）。
   *   3. **旁路**：WARN 与审计自己炸了都不改响应——401 必须先于观测返回。
   *
   * 为什么 WARN 里带 `message`：挂载侧的 auth 适配器把所有失败**塌成 `UNAUTHORIZED`**
   * （`mount/mount.runtime.ts:519-521`），`EPOCH_STALE` / 过期 / 缺令牌的区别只剩 message。
   * 审计为了"只有错误码"仍只写 `code`，排障靠日志里的 message。
   */
  private async recordUnauthorized(code: string, message: string): Promise<void> {
    this.warnUnauthorized(code, message);
    const audit = this.options.audit;
    if (audit === undefined) return;
    const event: AuditEventInput = {
      actor: 'unknown',
      scope: 'platform',
      action: FOURLIB_CONTEXT_UNAUTHORIZED_AUDIT_ACTION,
      status: 'failure',
      payload: { code },
    };
    try {
      await audit(event);
    } catch (error) {
      try {
        this.options.onUnauthorizedAuditError?.(asError(error), event);
      } catch {
        // 观测自己炸了不能拖垮响应
      }
    }
  }

  /** 401 的 WARN：注入了 `warn` 就用它（Nest 侧 `Logger.warn`），否则控制台兜底。 */
  private warnUnauthorized(code: string, message: string): void {
    const line = `fourlib-context 401：${code}（已审计 ${FOURLIB_CONTEXT_UNAUTHORIZED_AUDIT_ACTION}）`;
    const meta = { code, message, action: FOURLIB_CONTEXT_UNAUTHORIZED_AUDIT_ACTION };
    if (this.options.warn !== undefined) {
      try {
        this.options.warn(line, meta);
        return;
      } catch {
        // 注入的 logger 炸了 → 退到控制台，不吞掉这条 WARN
      }
    }
    console.warn(`[WARN] ${line}`, meta);
  }

  private notify(error: Error, context: { phase: 'auth' | 'read' | 'write'; orgId?: string }): void {

    try {
      this.options.onError?.(error, context);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }

  private notifyAuditError(error: Error, input: AuditEventInput): void {
    try {
      this.options.onAuditError?.(error, input);
    } catch {
      // 观测自己炸了不能拖垮响应
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
