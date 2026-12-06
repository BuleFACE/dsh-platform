/**
 * B29-I41 · 预设 `mcp[]` → `SignedFragment` → `/bind` 合成（v2 §3.4 / 契约 §7.2）。
 *
 * 为什么要有这条：I27 的合成器只产出 `{systemPrompt, model, mcp[]}`，其中 `mcp[]` 是「授权意图」
 * （server + 允许工具 + lazy/timeout + tokenRef 句柄），**不是 `/bind` 能接受的东西**。`/bind` 要的是
 * `{pluginId, fragment: SignedFragment, token, requestedTools?}`，且片段必须带 nonce/时效/主体并验签通过、
 * 令牌必须与会话/主体/插件/server 四元对齐。两者之间缺一段「把意图翻译成凭据」的装配，就是本条。
 *
 * 三条硬口径（评审 D-1 / BL-2）：
 *   1. **patch/bind 通道只承载 MCP 片段**：本文件产物是 `/bind` 请求体（`BindRequestEntry[]`），
 *      不是 `agentPreset`。注意 B29 旧口径「agentPreset 通道是 stub 模型、永远不承载管家」已作废：
 *      自 B30-I45b 起管家会话走 `metadata.agentPreset` 绑定专属 agent + 预设（见 butler-session.adapter）；
 *      本合成器仍只负责把预设里的 MCP 授权意图翻译成 `/bind` 凭据，两条通道互不替代。
 *   2. **明文令牌只出一次、只在 `entry.token` 里**：`token` 是本次 `/bind` 的校验凭据，校验通过后
 *      `BindService` 只落 `tokenId` 与 `tokenRef`。本文件的返回值里**除了 `entries[].token` 没有任何位置**
 *      出现明文（`meta`/`skipped` 都不带），避免有人把整个结果打进日志。
 *   3. **每次合成都换 nonce**：`McpFragmentService` 的 nonce 是一次性消费，同一片段 `bind` 第二次必 403。
 *      合成结果因此**不可缓存、不可复用**——要重新绑定就重新合成（I44 每轮唤醒各自合成）。
 *
 * 边界：本条**不调 BindService**（`bindComposed` 只是把请求递过去的一层薄封装，供 I44 用），
 * 也不建流、不读库、不拼 prompt：`preset` 由 I27 合成好传入，`verifier`/`derived`/`nonce` 由 I46 装配时注入。
 */

import { createHash, randomBytes } from 'node:crypto';
import type { FragmentVerifier, McpFragment, SignedFragment } from '../mcp/fragment.js';
import type { DerivedTokenService, IssuedToken } from '../mcp/tokens.js';
import type { BindRequestEntry } from '../mcp/bind.js';
import type { ComposedMcp, ComposedPreset } from '../org/preset-composer.js';

/** 片段有效期：一次 `/bind` 的往返窗口，5 分钟足够，且不让片段变成长期凭据。 */
export const BIND_COMPOSER_DEFAULT_FRAGMENT_TTL_MS = 5 * 60 * 1000;
/** 派生令牌有效期：跟会话的一个工作段（1h）；到期由 I44 重新合成+重新绑定。 */
export const BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;
/** `tokenRef` 缺省命名空间：与 `FragmentPolicy.tokenRefNamespaceWhitelist` 的预置值对齐（`mcp:hub:`）。 */
export const BIND_COMPOSER_DEFAULT_TOKEN_REF_NAMESPACE = 'mcp:hub:';

export type BindComposeErrorCode =
  | 'missing-context'
  | 'bad-preset'
  | 'bad-mcp'
  | 'requested-not-declared'
  | 'duplicate-server';

export class BindComposeError extends Error {
  constructor(
    readonly code: BindComposeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BindComposeError';
  }
}

/** 注入面（I46 装配时给真实现；单测给可控时钟/nonce）。 */
export interface BindComposeDeps {
  /** 片段签名器（`HmacFragmentVerifier`）。 */
  verifier: FragmentVerifier;
  /** 派生令牌服务；只用到 `issue`。 */
  derived: Pick<DerivedTokenService, 'issue'>;
  /** 时钟注入；默认 `Date.now`。 */
  now?: () => number;
  /** nonce 生成器；默认 16 字节随机 hex。 */
  nonce?: () => string;
  /** `tokenRef` 派生（预设没给 `tokenRef` 时用）；默认 `mcp:hub:<handle>`。 */
  tokenRefFor?: (server: string, meta: ComposedPreset['meta']) => string;
  /** `pluginId` 派生；默认 `preset:<presetId>@v<version>:<handle>`。 */
  pluginIdFor?: (server: string, meta: ComposedPreset['meta']) => string;
}

/** 合成入参：一次 `/bind` 所需的会话/主体/主令牌上下文。 */
export interface BindComposeOptions {
  sessionId: string;
  /** 已认证主体（= 门户 userId），片段 `principal` 与派生令牌 `userId` 都用它。 */
  principal: string;
  /** 主令牌标识（派生令牌 `mainTokenId`；`DerivedTokenService` 会反查它是否吊销）。 */
  mainTokenId: string;
  /** 可选：按 server 指定的工具子集（必须 ⊆ 预设声明，否则提前拒，不留给 `/bind` 回 403）。 */
  requestedTools?: Record<string, string[]>;
  fragmentTtlMs?: number;
  tokenTtlMs?: number;
}

/** 一条可直接投给 `/bind` 的条目。`token` 是明文，只在本次请求内有效。 */
export type ComposedBindEntry = BindRequestEntry;

/** 被跳过的授权项（原因可解释，不是静默丢弃）。 */
export interface SkippedMcp {
  server: string;
  reason: 'no-tools';
  detail: string;
}

export interface ComposedBindRequest {
  sessionId: string;
  principal: string;
  entries: ComposedBindEntry[];
  skipped: SkippedMcp[];
  meta: {
    presetId: string;
    presetVersion: number;
    orgId: string;
    /** I27 的内容摘要，用于「本次 bind 对应哪份预设内容」的审计比对。 */
    digest: string;
    composedAt: string;
    /** 片段统一到期时刻（epoch ms）；过这个点整批 entries 都作废。 */
    fragmentExpiresAt: number;
    /**
     * 派生令牌的 TTL（毫秒）。**不在这里报到期时刻**：令牌的真实到期时间由 `DerivedTokenService`
     * 按它自己的时钟写进令牌记录，本文件再算一遍只会制造两个可能不一致的「权威」。
     */
    tokenTtlMs: number;
  };
}

/** `/bind` 服务的最小面（`BindService` 天然满足）；I44 用它把请求投出去。 */
export interface BindServiceLike<TRecord = unknown> {
  bind(sessionId: string, principal: string, entries: BindRequestEntry[]): TRecord;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BindComposeError('missing-context', `bind 合成缺少 ${field}`);
  }
  return value.trim();
}

function requireTtl(value: number | undefined, fallback: number, field: string): number {
  const ttl = value ?? fallback;
  if (!Number.isInteger(ttl) || ttl < 1) {
    throw new BindComposeError('missing-context', `${field} 必须是正整数（实际 ${String(value)}）`);
  }
  return ttl;
}

/** 句柄段白名单：与 `mcp/fragment.ts` 的 `HANDLE_SEGMENT_RE` 同一字符集（`mcp:hub:` 之后只允许这些）。 */
const HANDLE_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 由 server URL 派生稳定句柄：`<host-去点>-<url sha256 前 12>`。
 *
 * 为什么不直接用 URL 当句柄：`tokenRef` 会进绑定记录、patch 与审计，塞整个 URL 既超长又把内网地址
 * 复制到每一处；`sha256` 前 12 位在「几十个 server」量级无碰撞，且同一 URL 永远同一句柄（可复算比对）。
 * 校验：句柄必须落在 `HANDLE_RE` 内（`mcp:hub:../x` 式穿越在这里就进不来）。
 */
export function serverHandle(server: string): string {
  const digest = createHash('sha256').update(server, 'utf8').digest('hex').slice(0, 12);
  let host = '';
  try {
    const url = new URL(server);
    host = url.port === '' ? url.hostname : `${url.hostname}-${url.port}`;
  } catch {
    host = '';
  }
  const safeHost = host.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const handle = safeHost === '' ? `srv-${digest}` : `${safeHost}-${digest}`;
  if (!HANDLE_RE.test(handle)) {
    // 兜底：正常路径不可能到这里（字符集已收窄）；到了说明 URL 解析出了意外字符
    return `srv-${digest}`;
  }
  return handle;
}

export function defaultTokenRefFor(server: string): string {
  return `${BIND_COMPOSER_DEFAULT_TOKEN_REF_NAMESPACE}${serverHandle(server)}`;
}

export function defaultPluginIdFor(server: string, meta: ComposedPreset['meta']): string {
  return `preset:${meta.presetId}@v${meta.presetVersion}:${serverHandle(server)}`;
}

function readMeta(preset: ComposedPreset): ComposedPreset['meta'] {
  const meta = (preset as { meta?: unknown } | null)?.meta;
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new BindComposeError('bad-preset', '预设缺少 meta（presetId/presetVersion/orgId/digest）');
  }
  const record = meta as Record<string, unknown>;
  if (typeof record.presetId !== 'string' || record.presetId.trim() === '') {
    throw new BindComposeError('bad-preset', '预设 meta.presetId 为空');
  }
  if (!Number.isInteger(record.presetVersion)) {
    throw new BindComposeError('bad-preset', '预设 meta.presetVersion 非整数');
  }
  if (typeof record.orgId !== 'string' || record.orgId.trim() === '') {
    throw new BindComposeError('bad-preset', '预设 meta.orgId 为空');
  }
  if (typeof record.digest !== 'string' || record.digest.trim() === '') {
    throw new BindComposeError('bad-preset', '预设 meta.digest 为空');
  }
  return meta as ComposedPreset['meta'];
}

function readMcpList(preset: ComposedPreset): ComposedMcp[] {
  const list = (preset as { mcp?: unknown } | null)?.mcp;
  if (!Array.isArray(list)) {
    throw new BindComposeError('bad-preset', '预设 mcp 不是数组（I27 合成结果应已归一）');
  }
  return list as ComposedMcp[];
}

function normalizeRequested(
  requested: Record<string, string[]> | undefined,
  entry: ComposedMcp,
): string[] | undefined {
  if (requested === undefined) return undefined;
  const want = requested[entry.server];
  if (want === undefined) return undefined;
  if (!Array.isArray(want) || want.some((t) => typeof t !== 'string' || t.trim() === '')) {
    throw new BindComposeError('bad-mcp', `requestedTools[${entry.server}] 必须是非空字符串数组`);
  }
  const names = [...new Set(want.map((t) => t.trim()))].sort();
  const notDeclared = names.filter((t) => !entry.tools.includes(t));
  if (notDeclared.length > 0) {
    throw new BindComposeError(
      'requested-not-declared',
      `请求的工具不在预设声明内：${notDeclared.join(', ')}（server=${entry.server}）`,
    );
  }
  return names;
}

/**
 * 合成 `/bind` 请求体。
 *
 * 逐条 `ComposedMcp` → ① 组装未签名片段（endpoint/tokenRef/allowedTools/lazy/timeout/nonce/expiresAt/principal）
 * → ② 验签器签出 `SignedFragment` → ③ 签派生令牌（scope 与会话/主体/插件/server 四元对齐）
 * → ④ 产出 `BindRequestEntry`。
 *
 * **`tools` 为空的授权项直接跳过并登记 `skipped`**：预设里写了一个 server 却没给任何工具，等于
 * 「不授权任何工具」（I27 的 fail-closed 口径）。若把它塞进 `/bind`，`BindService` 会因三级交集为空
 * 整条 403，把「这条没授权」升级成「一个插件都绑不上」——那是错的失败放大。
 */
export function composeBindRequest(
  preset: ComposedPreset,
  options: BindComposeOptions,
  deps: BindComposeDeps,
): ComposedBindRequest {
  const sessionId = requireNonEmpty(options.sessionId, 'sessionId');
  const principal = requireNonEmpty(options.principal, 'principal');
  const mainTokenId = requireNonEmpty(options.mainTokenId, 'mainTokenId');
  const fragmentTtlMs = requireTtl(options.fragmentTtlMs, BIND_COMPOSER_DEFAULT_FRAGMENT_TTL_MS, 'fragmentTtlMs');
  const tokenTtlMs = requireTtl(options.tokenTtlMs, BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS, 'tokenTtlMs');
  const now = deps.now ?? Date.now;
  const nonceOf = deps.nonce ?? (() => randomBytes(16).toString('hex'));
  const tokenRefOf = deps.tokenRefFor ?? ((server: string) => defaultTokenRefFor(server));
  const pluginIdOf =
    deps.pluginIdFor ?? ((server: string, meta: ComposedPreset['meta']) => defaultPluginIdFor(server, meta));

  const meta = readMeta(preset);
  const mcp = readMcpList(preset);

  const seen = new Set<string>();
  const entries: ComposedBindEntry[] = [];
  const skipped: SkippedMcp[] = [];

  for (const item of mcp) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new BindComposeError('bad-mcp', 'mcp 元素不是对象');
    }
    const server = typeof item.server === 'string' ? item.server.trim() : '';
    if (server === '') throw new BindComposeError('bad-mcp', 'mcp.server 不能为空');
    if (seen.has(server)) {
      throw new BindComposeError('duplicate-server', `同一预设重复声明 server：${server}`);
    }
    seen.add(server);

    if (!Array.isArray(item.tools) || item.tools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new BindComposeError('bad-mcp', `mcp[${server}].tools 必须是非空字符串数组`);
    }
    const tools = [...new Set(item.tools.map((t) => t.trim()))].sort();
    if (tools.length === 0) {
      skipped.push({
        server,
        reason: 'no-tools',
        detail: '预设未为该 server 授权任何工具（fail-closed），不进入 /bind',
      });
      continue;
    }

    const requestedTools = normalizeRequested(options.requestedTools, { ...item, server, tools });

    const tokenRef =
      typeof item.tokenRef === 'string' && item.tokenRef.trim() !== ''
        ? item.tokenRef.trim()
        : tokenRefOf(server, meta);
    const pluginId = pluginIdOf(server, meta);

    const fragment: McpFragment = {
      endpoint: server,
      tokenRef,
      allowedTools: [...tools],
      lazy: item.lazy,
      timeout: item.timeoutMs,
      nonce: nonceOf(),
      expiresAt: now() + fragmentTtlMs,
      principal,
    };
    const signed: SignedFragment = {
      pluginId,
      fragment,
      signature: deps.verifier.sign(pluginId, fragment),
    };

    let issued: IssuedToken;
    try {
      issued = deps.derived.issue({
        mainTokenId,
        userId: principal,
        pluginId,
        sessionId,
        server,
        allowedTools: [...tools],
        ttlMs: tokenTtlMs,
      });
    } catch (error) {
      // 令牌服务只会因上下文/参数非法抛（mainTokenId 吊销时需要在签发期就失败，不能带病绑定）
      throw new BindComposeError(
        'missing-context',
        `派生令牌签发失败（${server}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    entries.push({
      pluginId,
      fragment: signed,
      token: issued.plaintext,
      ...(requestedTools === undefined ? {} : { requestedTools }),
    });
  }

  return {
    sessionId,
    principal,
    entries,
    skipped,
    meta: {
      presetId: meta.presetId,
      presetVersion: meta.presetVersion,
      orgId: meta.orgId,
      digest: meta.digest,
      composedAt: new Date(now()).toISOString(),
      fragmentExpiresAt: now() + fragmentTtlMs,
      tokenTtlMs,
    },
  };
}

/**
 * 把合成结果投给 `/bind`（I44 用）。
 *
 * 空请求**不调用**服务：`BindService.bind` 对空 `entries` 回 400，而「这个预设有 0 个可绑插件」是
 * 合法状态（纯 prompt 管家），不该变成一次失败的绑定。
 */
export function bindComposed<TRecord>(service: BindServiceLike<TRecord>, request: ComposedBindRequest): TRecord | null {
  if (request.entries.length === 0) return null;
  return service.bind(request.sessionId, request.principal, request.entries);
}
