/**
 * B29-I-timefix · 数据库时间列 → ISO 字符串的**唯一**出口。
 *
 * 为什么要有这个文件：`pg` 把 `TIMESTAMPTZ` 解成 JS `Date`，各仓储原先写 `String(row.created_at)`，
 * 而 `Date.prototype.toString()` 的形态是 `Thu Dec 04 2026 07:26:42 GMT+0000 (...)`——**没有毫秒、
 * 也不是 ISO**。后果在真机上被抓到三次（I21 的 `updatedAt`、I25 的 `dueAt`、I16 的 `createdAt`）：
 * 同一秒内两次写入拿到同一个版本号（`If-Match` 分不出"同秒丢更新"）、ticker 到期比较退化成秒粒度、
 * 发出 `…44.369Z` 读回 `…44.000Z`。
 *
 * 口径（契约 §7.1）：对外一律 `YYYY-MM-DDTHH:mm:ss.sssZ`（UTC，毫秒三位）。
 * 非法值**抛错**而不是静默回落到"现在"——时间读错就会让版本号/到期判断悄悄错，宁可 5xx。
 */

/** 接受 `pg` 返回的 `Date`，也接受已经是字符串的行（测试假行、JSON 中转）。 */
export type TimeValue = Date | string | null | undefined;

/** 宽松可解析判据：Date 或非空字符串。 */
function isTimeValue(value: unknown): value is Date | string {
  return value instanceof Date || (typeof value === 'string' && value.trim() !== '');
}

/**
 * 转成毫秒 ISO。空值 / 不可解析一律抛错（带字段名，便于定位是哪张表哪一列）。
 */
export function toIso(value: unknown, field: string): string {
  if (!isTimeValue(value)) {
    throw new Error(`${field} 为空，无法归一成 ISO 时刻`);
  }
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`${field} 不是合法时刻（${String(value)}）`);
  }
  return new Date(ms).toISOString();
}

/** 可空列（如 `task.due_at`、`agent_credential.expires_at`）：`null`/`undefined` 原样回 `null`。 */
export function toIsoOrNull(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value, field);
}
