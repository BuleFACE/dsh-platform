/**
 * B39-I02 · MCP 连接凭据键约定（issue #452）。
 *
 * 定位：`.credentials.yaml` 的 `refs` 里「哪一条属于哪个 MCP 连接」的**唯一**命名约定。
 * 桥侧物化（`engine-bridge/src/credentials-materialize.ts`）与平台侧接线（B39-debt-01）
 * 共用本函数，键形状不在两处各写一遍，避免两端口径分叉。
 *
 * 口径（闭包对齐，不自创格式）：
 * - 键必须过 `^[A-Za-z_][A-Za-z0-9_]*$`（`dsh-credentials-local` `parseRefs` /
 *   `dsh-mcp-client/src/templates.ts:18` 同形）；键非法 ⇒ 凭据文件整份被 fail-closed 拒读，
 *   所以**生成键之前**就必须把非法 connectionId 挡掉。
 * - 形状 `MCP_<connectionId 规范化>`：前缀 `MCP_` 保证首字符为字母（该正则的首字符约束
 *   对任意 connectionId 都自动满足）。
 * - **规范化 = ASCII 大写化**（不做有损清洗）：`connectionId` 词表收紧为 `[A-Za-z0-9_]`（1~64 字符），
 *   空白 / 连字符 / 点号 / 冒号等一律抛错，**不静默替换**——有损清洗会把两个不同的连接
 *   映射到同一个键（`a-b` 与 `a_b`），进而互相覆盖凭据，这是比报错更坏的失败。
 * - 大写化只合并「同一个 id 的大小写写法」（ULID 规范字形即大写，uuid 小写作废），
 *   使 `credentialKeyFor('01j…')` 与 `credentialKeyFor('01J…')` 落到同一个键，避免同一连接
 *   因上游大小写差异写出两条键。
 * - 非法 connectionId ⇒ 抛 `CredentialKeyError`，**调用方不得落盘**（先校验全量再写）。
 */

/** `refs` 键规则（与凭据文件解析器同一正则，改这里等于改凭据文件的可读性）。 */
export const CREDENTIAL_REF_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** MCP 连接凭据键前缀。 */
export const MCP_CREDENTIAL_KEY_PREFIX = 'MCP_';

/** connectionId 词表：ASCII 字母 / 数字 / 下划线，1~64 字符（ULID 26 位是其代表形态）。 */
export const MCP_CONNECTION_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

/** 键约定错误码（闭集，调用方按码分流，不匹配错误文案）。 */
export const CREDENTIAL_KEY_INVALID = 'CREDENTIAL_KEY_INVALID';

export type CredentialKeyErrorCode = typeof CREDENTIAL_KEY_INVALID;

export class CredentialKeyError extends Error {
  readonly code: CredentialKeyErrorCode = CREDENTIAL_KEY_INVALID;

  constructor(readonly reason: string) {
    // 错误串只描述**规则违反**，不回显完整 connectionId 之外的任何内容；connectionId 本身不是秘密。
    super(`credential key：${reason}`);
    this.name = 'CredentialKeyError';
  }
}

/**
 * `connectionId` → `.credentials.yaml` 的 `refs` 键。
 *
 * 纯函数、无 IO、无环境依赖：同一输入永远同一输出（除大小写合并外不做任何改写）。
 *
 * @throws {CredentialKeyError} connectionId 为空 / 含首尾空白 / 含非法字符 / 超长。
 */
export function credentialKeyFor(connectionId: string): string {
  if (typeof connectionId !== 'string') {
    throw new CredentialKeyError('connectionId 必须是字符串');
  }
  if (connectionId === '') {
    throw new CredentialKeyError('connectionId 为空');
  }
  if (connectionId.trim() !== connectionId) {
    throw new CredentialKeyError('connectionId 含首尾空白（拒绝静默改写，避免键碰撞）');
  }
  if (!MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
    throw new CredentialKeyError(
      'connectionId 含非法字符或超长（仅允许 [A-Za-z0-9_]，长度 1~64）',
    );
  }
  const key = `${MCP_CREDENTIAL_KEY_PREFIX}${connectionId.toUpperCase()}`;
  if (!CREDENTIAL_REF_KEY_PATTERN.test(key)) {
    // 理论上不可达（前缀 M 恒定合法、词表已收紧）；留作约定变更时的兜底闸门。
    throw new CredentialKeyError('生成的键不符合 POSIX 标识符规则');
  }
  return key;
}
