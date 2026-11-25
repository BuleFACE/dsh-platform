/**
 * 主体（principal）归一与匹配，门面派生、内部端点查询、会话映射归属共用同一套口径。
 *
 * 稳定主体形式：
 * - `user:<id>`：门面请求体带 `user`（LibreChat userId）时派生，优先于 key 哈希；
 * - `key:<sha256-12>`：未带 `user` 时按 facade apiKey 哈希回落；
 * - `anonymous`：本地空 key。
 *
 * 内部端点头 `X-DSH-Principal` 允许裸 `<id>` 或 `user:<id>` 两种写法：匹配时统一去掉
 * `user:` 前缀比较裸标识；裸标识为空或不相等一律不命中，避免串号。
 */

export const USER_PRINCIPAL_PREFIX = 'user:';

/** 由用户标识构造稳定主体：`user:<id>`（id 去空白）。 */
export function userPrincipal(id: string): string {
  return `${USER_PRINCIPAL_PREFIX}${id.trim()}`;
}

/** 去掉 `user:` 前缀并去空白，返回裸标识。 */
function barePrincipal(id: string): string {
  const v = id.trim();
  return v.startsWith(USER_PRINCIPAL_PREFIX) ? v.slice(USER_PRINCIPAL_PREFIX.length).trim() : v;
}

/**
 * 主体匹配：存储主体与请求主体归一后比较；两者任一为空都不命中。
 * 兼容存储/请求侧分别为裸 id 或 `user:<id>` 的写法。
 */
export function principalsMatch(stored: string | undefined, provided: string): boolean {
  if (!stored || !provided) return false;
  const storedBare = barePrincipal(stored);
  const providedBare = barePrincipal(provided);
  return storedBare !== '' && storedBare === providedBare;
}
