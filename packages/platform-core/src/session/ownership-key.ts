/**
 * B29-I06 · 会话归属键（`shardKey`）唯一构造点。
 *
 * 为什么要有这一个文件：会话归属在 B29 之前只是「`session_binding` 表里有 `org_id`+`user_id`」，
 * 谁想判"这条会话属于谁"就自己拼字符串——`c7/authorizer`、`session.service`、`session-projector`、
 * `butler/mcp.controller` 各拼一遍，拼法还不一样（有的带 `executor`，有的不带；有的用 `type:id`，
 * 有的用裸 id）。**同一份归属在四处得到四个键**，跨执行器/跨主体类型时就对不上。
 *
 * 本文件只做一件事：把 (`principalType`, `principalId`, `executorId`) 归一成**一个**不透明键串。
 * 纯函数、零 I/O、零时钟——相同的三元组永远得到相同的键，这是它能当路由/分片键的前提。
 *
 * 形状：
 *
 * ```
 *   user:u-1234@local
 *   agent:agt_01J9Z6Q0R7X2M4T8V1B3N5C9KD@pod:3f2a1c
 *   service:svc-portal@butler:org-a
 * ```
 *
 * 三段与 `session_binding` 的四列一一对应：`principal_type` / `principal_id` / `executor_id`
 * （`home_id` **不进键**——工作区是"会话的挂载点"，不是"归属是谁"，把 home 拼进来会导致
 * 换工作区就换了归属，跨重启重建时判成别人的会话）。
 *
 * ⚠️ **它不是 NATS subject**：键里允许 `.`（`pod:1.2.3` 这类 device id 有），直接当 subject 会被
 * NATS 按 `.` 切段。将来真要发到 subject，得在外层做一次编码，别在本文件里改形状。
 */

import {
  DEFAULT_EXECUTOR_ID,
  EXECUTOR_ID_RE,
  PRINCIPAL_TYPES,
  isExecutorId,
  isPrincipalType,
} from './session-binding.js';
import type { PrincipalType } from '@dsh/shared';

/** 三个字段之间的分隔符（选 `@`：id 里不会出现，NATS/PG 也都不用）。 */
const FIELD_SEPARATOR = '@';
const TYPE_SEPARATOR = ':';

/** `principalId` 的字符集：不出现分隔符、空白、斜杠；其余（字母数字 `._:+-`）放行。 */
const PRINCIPAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;

export interface OwnershipTriple {
  principalType: PrincipalType;
  principalId: string;
  /** 缺省/空串 = `local`（与 `session_binding.executor_id` 的缺省口径一致）。 */
  executorId?: string | null;
}

export class OwnershipKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnershipKeyError';
  }
}

/**
 * 归属键：`<principalType>:<principalId>@<executorId>`。
 *
 * 归一规则（**全部落在这一处**，别在调用点各自 trim/补默认）：
 *   - `principalId` 两端空白会被 `trim`；**中间**的空白、`@`、`/` 直接判非法（拒绝而不是清洗：
 *     清洗会让 `"u 1"` 与 `"u1"` 撞成同一个键，等于把两个主体合成一个）。
 *   - `executorId` 缺省/null/空串 → `local`；非空则必须过 `EXECUTOR_ID_RE`。
 *   - `principalType` 必须在 `PRINCIPAL_TYPES` 内（与 DB 的 `chk_session_binding_principal_type` 同源）。
 */
export function shardKey(principalType: PrincipalType, principalId: string, executorId?: string | null): string {
  const triple = normalizeTriple({ principalType, principalId, executorId });
  return `${triple.principalType}${TYPE_SEPARATOR}${triple.principalId}${FIELD_SEPARATOR}${triple.executorId}`;
}

/** `shardKey` 的对象入参形态（仓储行、审计主体都能直接喂进来）。 */
export function bindingShardKey(principal: OwnershipTriple): string {
  return shardKey(principal.principalType, principal.principalId, principal.executorId ?? undefined);
}

/** 归一后的三元组（校验 + 补默认）；`shardKey` 与 `parseShardKey` 共用这一份规则。 */
export function normalizeTriple(input: OwnershipTriple): Required<OwnershipTriple> {
  if (!isPrincipalType(input.principalType)) {
    throw new OwnershipKeyError(
      `principalType 非法：${String(input.principalType)}（允许 ${PRINCIPAL_TYPES.join(' | ')}）`,
    );
  }
  if (typeof input.principalId !== 'string') {
    throw new OwnershipKeyError('principalId 必须是字符串');
  }
  const principalId = input.principalId.trim();
  if (principalId === '') throw new OwnershipKeyError('principalId 不能为空');
  if (!PRINCIPAL_ID_RE.test(principalId)) {
    throw new OwnershipKeyError(`principalId 含非法字符：${principalId}`);
  }
  const rawExecutor = input.executorId;
  const executorId = rawExecutor === undefined || rawExecutor === null || rawExecutor === '' ? DEFAULT_EXECUTOR_ID : rawExecutor;
  if (!isExecutorId(executorId)) {
    throw new OwnershipKeyError(`executorId 非法：${executorId}（必须匹配 ${EXECUTOR_ID_RE.source}）`);
  }
  return { principalType: input.principalType, principalId, executorId };
}

/**
 * 反解归属键。**只认 `normalizeTriple` 产出的形状**：反解后再拼回去必须逐字相等，
 * 否则返回 `null`（不做"尽量解析"——半个键比没有键更危险）。
 */
export function parseShardKey(key: string): Required<OwnershipTriple> | null {
  if (typeof key !== 'string') return null;
  const at = key.lastIndexOf(FIELD_SEPARATOR);
  if (at <= 0 || at === key.length - 1) return null;
  const head = key.slice(0, at);
  const executorId = key.slice(at + 1);
  const colon = head.indexOf(TYPE_SEPARATOR);
  if (colon <= 0) return null;
  const principalType = head.slice(0, colon);
  const principalId = head.slice(colon + 1);
  if (!isPrincipalType(principalType)) return null;
  try {
    const triple = normalizeTriple({ principalType, principalId, executorId });
    return shardKey(triple.principalType, triple.principalId, triple.executorId) === key ? triple : null;
  } catch {
    return null;
  }
}

/** 两个三元组是否同一归属（比较的是**键**，不是字段逐个比——避免"少个默认值就判不等"）。 */
export function sameOwner(a: OwnershipTriple, b: OwnershipTriple): boolean {
  return bindingShardKey(a) === bindingShardKey(b);
}

/** 键 → 分片序号：FNV-1a 32 位，纯函数、跨进程稳定（不用 `crypto`，免得同键不同盐）。 */
export function shardIndex(key: string, buckets: number): number {
  if (!Number.isInteger(buckets) || buckets <= 0) {
    throw new OwnershipKeyError(`buckets 必须是正整数：${String(buckets)}`);
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    // FNV prime 16777619，用 Math.imul 保证 32 位溢出语义
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % buckets;
}
