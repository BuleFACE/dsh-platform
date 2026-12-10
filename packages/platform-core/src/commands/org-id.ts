/**
 * B33-F1 · 门面命令面 orgId 入口校验（本 issue 独占模块）。
 *
 * 口径：
 * - 字符集与消费侧二道防线（agentd `parseCommandSubject`）同形：`^[a-z0-9-]{2,32}$`；
 *   平台分配，调用方不得自定义（契约 §一（3））。
 * - 校验位置：控制器 `handleTurns` 内、鉴权之后、`busActive()` 之前；
 *   非法直接 400，不拼命令主题、不发布、不回 202。
 * - 消费侧 `packages/agentd/**` 原样保留，本模块不复用、不反向依赖 agentd。
 */

/** orgId 字符集：小写字母 / 数字 / 连字符，长度 2–32（与消费侧正则逐字对齐）。 */
export const ORG_ID_PATTERN = /^[a-z0-9-]{2,32}$/;

/** orgId 形态判定；空串、缺失（调用侧已归一为空串）、长度越界或含非法字符均为 false。 */
export function isValidOrgId(orgId: string): boolean {
  return ORG_ID_PATTERN.test(orgId);
}
