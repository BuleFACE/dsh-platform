/**
 * B33-I08 · 命令面门面配置（flag + orgId/sessionId 白名单 + NATS 回落链）。
 *
 * 口径（2026-12-09 用户裁决，契约 §7.1）：
 * - flag 名 `DSH_COMMAND_BUS`，取值仅 `off | on`，**默认 `off`**；非法值**拒绝启动**
 *   （fail-closed，不静默降级成 off/on；配置错必须启动即炸）；
 * - 灰度按 `orgId` + `sessionId` **白名单**（环境变量列表，不引入配置中心）：
 *   名单为空时 `on` 全开、`off` 全拒；名单非空时无论 flag 取值，仅名单内的
 *   (orgId, sessionId) 走新路由（名单即边界，B33-F5 收紧口径）；
 * - legacy 只新增、不替换：`POST /internal/sessions` 等既有通道一行不动，下线/守卫归 I10。
 *
 * 本模块只做 env → 配置的纯函数解析，不碰 NATS、不碰仓储；运行时装配见 `commands.module.ts`。
 */

export const COMMAND_BUS_FLAG_ENV = 'DSH_COMMAND_BUS';
export const COMMAND_BUS_ALLOWLIST_ENV = 'DSH_COMMAND_BUS_ALLOWLIST';
export const COMMAND_BUS_NATS_URL_ENV = 'DSH__COMMANDS__NATS__URL';

/** flag 闭集（契约 §7.1：仅 off|on）。 */
export type CommandBusFlag = 'off' | 'on';

/** 白名单条目：`*` 为该位置通配。 */
export interface CommandBusWhitelistEntry {
  orgId: string;
  sessionId: string;
}

export interface CommandBusConfig {
  flag: CommandBusFlag;
  whitelist: readonly CommandBusWhitelistEntry[];
  /** NATS 连接串（回落链见 `COMMAND_BUS_NATS_FALLBACKS`）。 */
  natsUrl: string;
  /** 结果状态桶名（契约 §2.1 `dsh_command_state`）。 */
  stateKvName: string;
  /** 命令流名（契约 §2.1 `DSH_COMMANDS`）；门面只 publish，不建流（建流归 I11）。 */
  streamName: string;
  /** 命令缺省超时上限（毫秒）；契约 §4 信封 `deadlineMs` 可选，缺省取此值。 */
  defaultDeadlineMs: number;
}

export const DEFAULT_STATE_KV_NAME = 'dsh_command_state';
export const DEFAULT_STREAM_NAME = 'DSH_COMMANDS';
export const DEFAULT_DEADLINE_MS = 120_000;

/** 命令在途 TTL 的 header 名（契约 §2.3：per-msg TTL，发布侧携带，不散落字面量）。 */
export const COMMAND_MSG_TTL_HEADER = 'Nats-TTL';
/**
 * 命令在途 TTL 取值：8 分钟未被消费即作废，防止堆积后的过期命令被补跑。
 * 取值依据：须满足 `TTL ≥ max_deliver × ack_wait + 余量`（默认 3 × 150s + 30s = 480s），
 * 否则留流到第 3 次投递时消息会先被 TTL 删除、死信兜底永远触达不到（B33-I22 真机证据）。
 */
export const COMMAND_MSG_TTL_VALUE = '480s';

/** NATS 地址回落链（与 events/butler/c7 现役注入名对齐，避免只看一个新键悄悄回落本机）。 */
export const COMMAND_BUS_NATS_FALLBACKS = [
  'DSH__COMMANDS__NATS__URL',
  'DSH__EVENTS__NATS__URL',
  'BUTLER_NATS_URL',
  'DSH__C7__NATS__URL',
  'DSH__NATS__URL',
] as const;

/**
 * flag 解析：缺省 / 空串 → `off`；非法值抛错（启动即炸，不静默降级）。
 * 取值大小写不敏感（`ON`/`off` 均可），但拼写必须落在闭集内。
 */
export function parseCommandBusFlag(raw: string | undefined | null): CommandBusFlag {
  if (raw === undefined || raw === null) return 'off';
  const value = raw.trim().toLowerCase();
  if (value === '') return 'off';
  if (value === 'off' || value === 'on') return value;
  throw new Error(
    `DSH_COMMAND_BUS 非法值：${String(raw)}（允许 off | on；fail-closed，不静默降级）`,
  );
}

/**
 * 白名单解析：逗号分隔的 `orgId:sessionId` 条目；`*` 通配该位置。
 * 条目缺冒号 / 任一段为空 → 启动期抛错（fail-closed，不吞畸形配置）。
 */
export function parseWhitelist(raw: string | undefined | null): CommandBusWhitelistEntry[] {
  if (raw === undefined || raw === null) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => {
      const idx = part.indexOf(':');
      if (idx <= 0) {
        throw new Error(
          `DSH_COMMAND_BUS_ALLOWLIST 条目非法：${part}（需 orgId:sessionId，冒号分隔，可用 * 通配）`,
        );
      }
      const sessionIdx = part.indexOf(':', idx + 1);
      if (sessionIdx >= 0) {
        throw new Error(
          `DSH_COMMAND_BUS_ALLOWLIST 条目非法：${part}（每条仅允许一个冒号分隔符）`,
        );
      }
      const orgId = part.slice(0, idx);
      const sessionId = part.slice(idx + 1);
      if (sessionId === '') {
        throw new Error(`DSH_COMMAND_BUS_ALLOWLIST 条目非法：${part}（sessionId 不能为空）`);
      }
      return { orgId, sessionId };
    });
}

/** 白名单命中判定：条目位置为 `*` 时通配；否则逐段相等。 */
export function isWhitelisted(
  whitelist: readonly CommandBusWhitelistEntry[],
  orgId: string,
  sessionId: string,
): boolean {
  return whitelist.some(
    (entry) =>
      (entry.orgId === '*' || entry.orgId === orgId) &&
      (entry.sessionId === '*' || entry.sessionId === sessionId),
  );
}

/**
 * 该 (orgId, sessionId) 请求是否走命令面新路由（B33-F5 收紧口径）：
 * - 名单为空：`on` 全开；`off` 全拒（缺省 off 既有语义不变）；
 * - 名单非空：无论 flag 是 `on` 还是 `off`，仅白名单命中放行——名单即边界，
 *   `on` 不再短路全开；未命中 → 交回既有通道（本门面不拦截）。
 */
export function busActive(config: Pick<CommandBusConfig, 'flag' | 'whitelist'>, orgId: string, sessionId: string): boolean {
  if (config.whitelist.length === 0) {
    return config.flag === 'on';
  }
  return isWhitelisted(config.whitelist, orgId, sessionId);
}

function firstDefined(env: Record<string, string | undefined>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && value.trim() !== '') return value;
  }
  return undefined;
}

/** 纯函数读 env（便于单测钉默认值、回落链与非法值拒启动）。 */
export function parseCommandBusConfig(
  env: Record<string, string | undefined> = process.env,
): CommandBusConfig {
  const flag = parseCommandBusFlag(env[COMMAND_BUS_FLAG_ENV]);
  const whitelist = parseWhitelist(env[COMMAND_BUS_ALLOWLIST_ENV]);
  const natsUrl = (firstDefined(env, COMMAND_BUS_NATS_FALLBACKS) ?? 'nats://127.0.0.1:4222').trim();
  return {
    flag,
    whitelist,
    natsUrl,
    stateKvName: DEFAULT_STATE_KV_NAME,
    streamName: DEFAULT_STREAM_NAME,
    defaultDeadlineMs: DEFAULT_DEADLINE_MS,
  };
}
