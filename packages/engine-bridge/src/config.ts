import path from 'node:path';
import os from 'node:os';
import { existsSync, accessSync, constants as fsConstants, readdirSync } from 'node:fs';
import type {
  BridgeArchiveConfig,
  BridgeConfig,
  BridgeEventStoreConfig,
  BridgeMcpConfig,
  BridgeNatsConfig,
  BridgePresetConfig,
  BridgePresetSourceConfig,
} from './types.js';

/**
 * 引擎命令环境变量契约（engine-bridge 启动时由进程环境注入）：
 *
 * - `DSH_BIN`：引擎可执行文件路径或命令名，**单元素、不做命令行分词**，原样使用；
 *   因此可直接写含空格的 Windows 绝对路径（如 `C:\Program Files\nodejs\node.exe`）。
 *   缺省 / 空串 / 纯空白 → `dsh`。
 * - `DSH_BIN_ARGS`：可选，引擎启动的**固定前缀参数**（排在运行时参数之前）；
 *   空白分隔的 argv 字符串。含空格或特殊字符的片段用双引号 `"..."` 或单引号 `'...'`
 *   包裹；双引号内可用 `\"`、`\\` 转义。引号未闭合、末尾悬空反斜杠、空参数片段均直接
 *   启动报错，不静默降级成不可用命令。缺省 / 空串 → 无前缀参数。
 *   **Windows 路径强制口径（序3 [中] 修复）**：路径片段务必用双引号包裹
 *   （`"C:\Program Files\app.js"`，引号内反斜杠原样保留）或改用正斜杠（`C:/tools/app.js`）。
 *   未加引号的反斜杠后接非空白字符（如 `C:\Program`）会在启动自检中直接报错——该形态会被
 *   逐字符吞掉反斜杠静默损坏成 `C:Program`；仅 `\ `（转义空白）与末尾悬空反斜杠按既有规则处理。
 *
 * 解析结果：`dshCommand = [DSH_BIN, ...固定前缀参数]`；runner 实际拉起方式为
 * `spawn(dshCommand[0], [...dshCommand.slice(1), ...运行时参数])`，固定前缀参数恒在运行时参数之前。
 *
 * 示例（Windows 上用便携 node 拉起带空格路径的入口 js）：
 * ```
 * DSH_BIN=C:\Program Files\nodejs\node.exe
 * DSH_BIN_ARGS="C:\Program Files\my app\dsh 入口.js" --headless
 * ```
 *
 * **口径提示（19 批清理项 5）**：上例中的 `--headless` 只是「用户前缀参数」的写法示例。
 * 走本桥的 turn 链路由 runner 自行追加 `--profile headless --json`（runner.ts:591），
 * 因此 `DSH_BIN_ARGS` **不需要也不应**再重复 headless 相关参数，以免同一开关出现两次。
 */

const DEFAULT_BRIDGE_PORT = 8100;
const DEFAULT_BRIDGE_HOST = '127.0.0.1';
const DEFAULT_PATCH_PATH = '/opt/dsh/patch.yml';
const DEFAULT_WORKSPACE_ROOT = '/workspace';
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_EVENT_WAIT_MS = 5_000;
const DEFAULT_DERIVED_TTL_MS = 1_800_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 8_000;
const DEFAULT_ARCHIVE_MAX_FILE_BYTES = 10_485_760;
const DEFAULT_ARCHIVE_MAX_FILES_PER_TURN = 200;
const DEFAULT_NATS_STREAM = 'DSH_SESSIONS';
const DEFAULT_NATS_SUBJECT_PREFIX = 'dsh.session';
const DEFAULT_NATS_HEADER_BUCKET = 'dsh_session_headers';
const DEFAULT_NATS_TIMEOUT_MS = 5_000;
const DEFAULT_NATS_DUPLICATE_WINDOW_MS = 120_000;
const DEFAULT_NATS_MAX_REPLAY_EVENTS = 100_000;
const DEFAULT_NATS_LEASE_TTL_MS = 60_000;
const DEFAULT_PRESET_TIMEOUT_MS = 60_000;
const DEFAULT_PRESET_SOURCE_TIMEOUT_MS = 5_000;

/**
 * 引擎主通道（B30-I14：headless 撤出主路径）：
 * - `sdk-host`：经 `SdkHost` 驱动常驻 base 进程（I12/I13，SDK JSON-RPC over stdio，进程内多会话复用）；
 * - `legacy-headless`：legacy 一次性 one-shot 子进程（`--profile headless --json`），仅作为显式回退保留。
 */
export type EngineChannelMode = 'sdk-host' | 'legacy-headless';

/** 引擎主通道解析结果：两个原始开关取值 + 按互斥/优先级规则归一后的主通道。 */
export interface EngineChannelConfig {
  /** `DSH_SDK_HOST_ENABLED` 原始解析：是否显式要求 SDK 常驻通道。 */
  readonly sdkHostRequested: boolean;
  /** `DSH_LEGACY_HEADLESS` 原始解析：是否显式要求回退 legacy headless 通道。 */
  readonly legacyHeadlessRequested: boolean;
  /** 归一后的主通道（规则见 `parseEngineChannel`）。 */
  readonly mode: EngineChannelMode;
}

function splitList(raw: string | undefined, fallback: string[]): string[] {
  if (raw === undefined || raw.trim() === '') return fallback;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return items.length === 0 ? fallback : items;
}

/**
 * 将固定前缀参数字符串解析为 argv 数组：空白分隔；双/单引号包裹的片段可含空格；
 * 双引号内反斜杠仅转义 `"` 与 `\`，其余反斜杠原样保留（Windows 路径不丢斜杠）。
 * 非法形态（引号未闭合、末尾悬空转义、空片段）直接抛错。
 */
function parseFixedArgs(raw: string | undefined, envName: string): string[] {
  if (raw === undefined || raw.trim() === '') return [];

  const args: string[] = [];
  let cur = '';
  let hasToken = false;
  let inDouble = false;
  let inSingle = false;
  let escape = false;

  const flush = (): void => {
    if (!hasToken) return;
    if (cur === '') throw new Error(`${envName} 非法: 空参数片段（${raw}）`);
    args.push(cur);
    cur = '';
    hasToken = false;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        const next = raw[i + 1];
        if (next === '"' || next === '\\') {
          cur += next;
          i += 1;
        } else {
          cur += ch;
        }
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      cur += ch;
      continue;
    }
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\') {
      // 启动自检（序3 [中]）：未加引号的反斜杠后接非空白字符，几乎必然是 Windows 路径
      // （C:\Program Files\...），会被逐字符吞掉反斜杠静默损坏。fail-fast 报错并给出口径；
      // 仅放行 `\ `（转义空白），末尾悬空反斜杠由下方统一报错。
      const next = raw[i + 1];
      if (next !== undefined && next !== ' ' && next !== '\t' && next !== '\r' && next !== '\n') {
        throw new Error(
          `${envName} 非法: 未加引号的反斜杠后接 "${next}"（Windows 路径会被吞掉反斜杠）；` +
            `请改用正斜杠（C:/path/app.js）或用双引号包裹该片段（${raw}）`,
        );
      }
      escape = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      flush();
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) throw new Error(`${envName} 非法: 引号未闭合（${raw}）`);
  if (escape) throw new Error(`${envName} 非法: 反斜杠转义在末尾悬空（${raw}）`);
  flush();
  return args;
}

function readPort(raw: string | undefined): number {
  const parsed = Number(raw ?? DEFAULT_BRIDGE_PORT);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`DSH_BRIDGE_PORT 非法: ${raw}`);
  }
  return parsed;
}

function readHost(raw: string | undefined): string {
  const host = (raw ?? DEFAULT_BRIDGE_HOST).trim() || DEFAULT_BRIDGE_HOST;
  if (/\s/.test(host)) {
    throw new Error(`DSH_BRIDGE_HOST 非法: ${raw}`);
  }
  return host;
}

/**
 * 显式允许 loopback 上无内网令牌运行（仅 memory store 开发场景）。
 * 只接受 1/true 与 0/false/off，其它值报错，避免拼写错误被当成 false 或 true。
 */
function readAllowInsecureLocal(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return false;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false' || value === 'off') return false;
  throw new Error(`DSH_BRIDGE_ALLOW_INSECURE_LOCAL 非法: ${raw}`);
}

/**
 * 解析通道布尔开关：`1/true/on`（大小写不敏感）→ true；`0/false/off` → false；
 * 空串 / 未设置 → false；其它取值 fail-closed 抛错（与 `readAllowInsecureLocal` 同一口径，
 * 避免拼写错误被静默当成 false 或 true）。
 */
function readChannelFlag(raw: string | undefined, name: string): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return false;
  if (value === '1' || value === 'true' || value === 'on') return true;
  if (value === '0' || value === 'false' || value === 'off') return false;
  throw new Error(`${name} 非法: ${raw}`);
}

/**
 * 解析引擎主通道开关（B30-I14）。**纯函数**：只读取入参 `env` 快照，不触碰 `process.env`、
 * 磁盘、时钟等任何隐式状态；调用方可注入隔离环境对象做可断言测试。
 *
 * 互斥 / 优先级规则：
 * - `DSH_LEGACY_HEADLESS=1` 是显式回退逃逸舱：一旦置位，恒走 legacy one-shot headless 通道，
 *   优先级高于 `DSH_SDK_HOST_ENABLED`（两个开关同时给时，显式 legacy 覆盖 SDK 请求）；
 * - 其余情形（两开关都不给、仅给 `DSH_SDK_HOST_ENABLED=1`）→ 主通道为 SDK 常驻 base 进程（新默认）。
 *
 * `DSH_SDK_HOST_ENABLED=0/false/off` 只表示「未显式要求 SDK」，不单独降级到 legacy；
 * 是否走 legacy 完全由 `DSH_LEGACY_HEADLESS` 决定。
 */
export function parseEngineChannel(env: NodeJS.ProcessEnv): EngineChannelConfig {
  const sdkHostRequested = readChannelFlag(env.DSH_SDK_HOST_ENABLED, 'DSH_SDK_HOST_ENABLED');
  const legacyHeadlessRequested = readChannelFlag(env.DSH_LEGACY_HEADLESS, 'DSH_LEGACY_HEADLESS');
  const mode: EngineChannelMode = legacyHeadlessRequested ? 'legacy-headless' : 'sdk-host';
  return { sdkHostRequested, legacyHeadlessRequested, mode };
}

/**
 * legacy headless 通道守卫（B33-I10 / C05）迁移指引。
 *
 * 现行主通道是 SDK 常驻宿主（`dsh-sdk-app` 形态 profile），legacy one-shot headless
 * 子进程（`--profile headless --json`）已撤出主路径。迁移口径：
 * - 移除 `DSH_LEGACY_HEADLESS`；宿主 profile 取 `DSH_SDK_PROFILE`（缺省 `sdk`），
 *   bundles 固定 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-sdk-app`；
 * - stdio SDK 形态无预设入口：预设须渲染为进程级顶层 patch 行；跨进程续聊须先 `session/resume`；
 * - `DSH_PRESET_PROFILE=headless` 是薄驱动预设 profile 名，与本通道守卫开关无关，勿混用。
 */
export const LEGACY_HEADLESS_GUARD_GUIDANCE = [
  'DSH_LEGACY_HEADLESS=1 启用的 legacy headless 通道（one-shot `--profile headless --json` 子进程）已废弃，不再受支持。',
  '请迁移到 SDK 常驻宿主（dsh-sdk-app 形态 profile）：移除 DSH_LEGACY_HEADLESS；宿主 profile 由 DSH_SDK_PROFILE 指定（缺省 sdk），bundles 为 @deepseek-ai/dsh-base + @deepseek-ai/dsh-sdk-app。',
  'stdio SDK 形态无预设入口：预设须渲染为进程级顶层 patch 行；跨进程续聊须先 session/resume。',
  '注意：DSH_PRESET_PROFILE=headless 是薄驱动预设 profile 名，与本通道守卫开关无关，勿混用。',
].join('\n');

/** legacy 通道守卫裁决：active=是否命中 legacy headless 通道；level=当前守卫级别。 */
export interface LegacyHeadlessGuardDecision {
  readonly active: boolean;
  readonly level: 'warn' | 'fail-fast';
  readonly guidance: string;
}

/**
 * 评估 legacy headless 通道守卫（**纯函数**：只读入参 env 快照，不触碰 `process.env`、
 * 磁盘、时钟等任何隐式状态；非法取值仍由 `parseEngineChannel` fail-closed 抛错，口径不变）。
 *
 * 当前级别固定为 `warn`（台账 on_fail 降级：现场调用方使用情况未完成全量枚举，先告警、
 * 不打断现网；证据补齐后可由收口批次翻为 `fail-fast`）。命中时 `main.ts` 打印 `guidance`
 * 后继续启动；未设置 / 取值为假时返回 `active=false`，不产生输出、不改变既有装配路径。
 */
export function evaluateLegacyHeadlessGuard(env: NodeJS.ProcessEnv): LegacyHeadlessGuardDecision {
  const { legacyHeadlessRequested } = parseEngineChannel(env);
  return { active: legacyHeadlessRequested, level: 'warn', guidance: LEGACY_HEADLESS_GUARD_GUIDANCE };
}

/** 判断监听地址是否 loopback（用于禁止无令牌时对外暴露）。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * 启动期控制面安全校验（fail-closed）：
 * - 配置了 X-Internal-Token：任意 host 均可；
 * - 未配置 token：NATS 模式直接拒绝；memory 模式必须显式 `DSH_BRIDGE_ALLOW_INSECURE_LOCAL=1`
 *   且只能绑定 loopback。
 */
export function assertSecureBridgeConfig(config: BridgeConfig): void {
  const token = (config.internalToken ?? '').trim();
  if (token !== '') return;
  if (config.eventStore?.kind === 'nats') {
    throw new Error('DSH_EVENT_STORE=nats 时必须配置 DSH_INTERNAL_TOKEN（X-Internal-Token）');
  }
  if (config.allowInsecureLocal !== true) {
    throw new Error(
      '未配置 DSH_INTERNAL_TOKEN：拒绝启动控制面。本地无鉴权开发须显式设置 DSH_BRIDGE_ALLOW_INSECURE_LOCAL=1 并绑定 loopback',
    );
  }
  if (!isLoopbackHost(config.host ?? DEFAULT_BRIDGE_HOST)) {
    throw new Error(
      `DSH_BRIDGE_ALLOW_INSECURE_LOCAL=1 只允许绑定 loopback，当前 host=${config.host ?? ''}`,
    );
  }
}

function readNonNegativeInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`环境变量值非法: ${raw}`);
  }
  return parsed;
}

/** DSH_ARCHIVE_ENABLED：false / 0 / off（大小写不敏感）显式关闭，其余（含空）按默认 true。 */
function parseArchiveEnabled(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return !['false', '0', 'off'].includes(value);
}

/**
 * 解析出站归档配置（契约 env-contract.md §1）。
 * 启用但缺地址/令牌/协议非法 → wired=false，由 main 回落 NOOP；不在这里抛错打断启动。
 */
function parseArchive(env: NodeJS.ProcessEnv): BridgeArchiveConfig {
  const enabled = parseArchiveEnabled(env.DSH_ARCHIVE_ENABLED);
  const rawUrl = (env.DSH_ARCHIVE_PLATFORM_URL ?? '').trim().replace(/\/+$/, '');
  const token = (env.DSH_ARCHIVE_INTERNAL_TOKEN ?? '').trim() || (env.DSH_INTERNAL_TOKEN ?? '').trim();

  const reasons: string[] = [];
  let urlValid = false;
  if (rawUrl === '') {
    reasons.push('platform-url');
  } else if (!/^https?:\/\//i.test(rawUrl)) {
    reasons.push('url-scheme');
  } else {
    urlValid = true;
  }
  if (token === '') reasons.push('internal-token');

  const wired = enabled && urlValid && token !== '';
  return {
    enabled,
    wired,
    unwiredReason: reasons.length > 0 ? reasons.join(',') : undefined,
    platformUrl: rawUrl,
    internalToken: token,
    timeoutMs: readNonNegativeInt(env.DSH_ARCHIVE_TIMEOUT_MS, DEFAULT_ARCHIVE_TIMEOUT_MS),
    maxFileBytes: readNonNegativeInt(env.DSH_ARCHIVE_MAX_FILE_BYTES, DEFAULT_ARCHIVE_MAX_FILE_BYTES),
    maxFilesPerTurn: readNonNegativeInt(env.DSH_ARCHIVE_MAX_FILES_PER_TURN, DEFAULT_ARCHIVE_MAX_FILES_PER_TURN),
    excludes: splitList(env.DSH_ARCHIVE_EXCLUDE, []),
  };
}

/**
 * 解析预设源配置（B30-I22）：
 * - 平台地址优先 `DSH_PRESET_SOURCE_URL`，缺省回落 `DSH_ARCHIVE_PLATFORM_URL`（与归档钩子同一平台底座）；
 * - 令牌 `DSH_INTERNAL_TOKEN`，头名 `x-internal-token`；
 * - 地址非法或缺令牌均判未接线（不静默降级），超时 `DSH_PRESET_SOURCE_TIMEOUT_MS`，缺省 5s。
 */
function parsePresetSource(env: NodeJS.ProcessEnv): BridgePresetSourceConfig {
  const rawUrl = (env.DSH_PRESET_SOURCE_URL ?? env.DSH_ARCHIVE_PLATFORM_URL ?? '').trim().replace(/\/+$/, '');
  const token = (env.DSH_INTERNAL_TOKEN ?? '').trim();
  const reasons: string[] = [];
  let urlValid = false;
  if (rawUrl === '') {
    reasons.push('platform-url');
  } else if (!/^https?:\/\//i.test(rawUrl)) {
    reasons.push('url-scheme');
  } else {
    urlValid = true;
  }
  if (token === '') reasons.push('internal-token');

  const wired = urlValid && token !== '';
  return {
    wired,
    unwiredReason: reasons.length > 0 ? reasons.join(',') : undefined,
    platformUrl: rawUrl,
    internalToken: token,
    timeoutMs: readNonNegativeInt(env.DSH_PRESET_SOURCE_TIMEOUT_MS, DEFAULT_PRESET_SOURCE_TIMEOUT_MS),
  };
}

function readPositiveInt(raw: string | undefined, fallback: number, name: string): number {
  const parsed = Number(raw ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 非法: ${raw}`);
  }
  return parsed;
}

function readNatsName(raw: string | undefined, fallback: string, name: string): string {
  const value = (raw ?? fallback).trim() || fallback;
  // NATS stream/subject/bucket 的保守字符集；不允许通配符或空白，避免配置出跨 session 订阅。
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error(`${name} 含非法字符: ${raw}`);
  }
  return value;
}

/**
 * 解析事件存储配置：
 * - 缺省/`memory`：保持既有进程内行为；
 * - `nats`：要求显式 NATS_URL，连接失败由 main 启动失败处理，不静默回落 memory。
 */
function parseEventStore(env: NodeJS.ProcessEnv): BridgeEventStoreConfig {
  const rawKind = (env.DSH_EVENT_STORE ?? 'memory').trim().toLowerCase() || 'memory';
  if (rawKind !== 'memory' && rawKind !== 'nats') {
    throw new Error(`DSH_EVENT_STORE 非法: ${env.DSH_EVENT_STORE}`);
  }
  if (rawKind === 'memory') return { kind: 'memory' };

  const url = (env.NATS_URL ?? '').trim();
  if (url === '') {
    throw new Error('DSH_EVENT_STORE=nats 时必须配置 NATS_URL');
  }
  if (!/^(nats|tls|ws|wss):\/\//i.test(url) || /\s/.test(url)) {
    throw new Error(`NATS_URL 非法: ${url}`);
  }
  const nats: BridgeNatsConfig = {
    url,
    stream: readNatsName(env.DSH_NATS_STREAM, DEFAULT_NATS_STREAM, 'DSH_NATS_STREAM'),
    subjectPrefix: readNatsName(env.DSH_NATS_SUBJECT_PREFIX, DEFAULT_NATS_SUBJECT_PREFIX, 'DSH_NATS_SUBJECT_PREFIX'),
    headerBucket: readNatsName(env.DSH_NATS_HEADER_BUCKET, DEFAULT_NATS_HEADER_BUCKET, 'DSH_NATS_HEADER_BUCKET'),
    timeoutMs: readPositiveInt(env.DSH_NATS_TIMEOUT_MS, DEFAULT_NATS_TIMEOUT_MS, 'DSH_NATS_TIMEOUT_MS'),
    duplicateWindowMs: readPositiveInt(
      env.DSH_NATS_DUPLICATE_WINDOW_MS,
      DEFAULT_NATS_DUPLICATE_WINDOW_MS,
      'DSH_NATS_DUPLICATE_WINDOW_MS',
    ),
    maxReplayEvents: readPositiveInt(
      env.DSH_NATS_MAX_REPLAY_EVENTS,
      DEFAULT_NATS_MAX_REPLAY_EVENTS,
      'DSH_NATS_MAX_REPLAY_EVENTS',
    ),
    leaseTtlMs: readPositiveInt(env.DSH_NATS_LEASE_TTL_MS, DEFAULT_NATS_LEASE_TTL_MS, 'DSH_NATS_LEASE_TTL_MS'),
    writerId: (env.DSH_EVENT_WRITER_ID ?? '').trim() || `bridge-${os.hostname()}-${process.pid}`,
  };
  return { kind: 'nats', nats };
}

/**
 * 薄驱动预设装载通道配置（19 批主线一）。全部来自环境变量，缺省休眠：
 *
 * - `DSH_PRESET_ENABLED`：`true/1/on` 才启用；缺省关（对齐 platform-core SESSION_KV_PROJECTOR dormant 范式）。
 * - `DSH_RUNTIME_DIR`：rc.3 发行闭包根（含 `lib/profile-boot.js` 与 `node_modules/@deepseek-ai/*`）。
 * - `DSH_PRESET_PROFILE`：薄驱动引导的 profile 名（`$DSH_HOME/profiles/<name>`）。
 * - `DSH_PRESET_HOME`：可选，DSH_HOME 覆盖；空则沿用桥进程环境。
 * - `DSH_PRESET_DRIVER`：可选，薄驱动脚本路径；空则用包内 `driver/preset-driver.mjs`。
 * - `DSH_PRESET_TIMEOUT_MS`：单次装载超时，缺省 60000。
 *
 * 通道**不解析任何模型凭据**：装载在引擎进程内完成，子进程环境由 preset.ts 显式清空
 * `DEEPSEEK_API_KEY`，不跑真实模型推理。
 */
function parsePreset(env: NodeJS.ProcessEnv): BridgePresetConfig {
  const rawEnabled = (env.DSH_PRESET_ENABLED ?? '').trim().toLowerCase();
  return {
    enabled: rawEnabled === 'true' || rawEnabled === '1' || rawEnabled === 'on',
    runtimeDir: (env.DSH_RUNTIME_DIR ?? '').trim(),
    profile: (env.DSH_PRESET_PROFILE ?? '').trim(),
    home: (env.DSH_PRESET_HOME ?? '').trim(),
    driverEntry: (env.DSH_PRESET_DRIVER ?? '').trim(),
    timeoutMs: readPositiveInt(env.DSH_PRESET_TIMEOUT_MS, DEFAULT_PRESET_TIMEOUT_MS, 'DSH_PRESET_TIMEOUT_MS'),
  };
}

/**
 * 从进程环境加载桥配置。提供方凭据（DOUBAO_API_KEY）不在此解析：凭据由暖池
 * manifest 以 secretKeyRef 注入 Pod 进程环境，桥在 spawn 子进程时按 runner.ts
 * 透传名单转发；桥本身不读取、不记录、不回显 key 明文。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const patchPathRaw = env.DSH_PATCH_PATH ?? DEFAULT_PATCH_PATH;
  const patchPath = patchPathRaw.trim() === '' ? null : patchPathRaw;

  const dshBin = env.DSH_BIN?.trim() || 'dsh';
  const fixedArgs = parseFixedArgs(env.DSH_BIN_ARGS, 'DSH_BIN_ARGS');
  const workspaceRoot = (env.DSH_WORKSPACE_ROOT ?? DEFAULT_WORKSPACE_ROOT).trim() || DEFAULT_WORKSPACE_ROOT;
  // 24 批 3-3：workspaceRoot 启动自检——缺失/不可写即 fail-fast 并给可读错误，不静默崩溃
  if (!existsSync(workspaceRoot)) {
    throw new Error(
      `workspaceRoot 缺失: ${workspaceRoot}（请先创建该目录，或用 DSH_WORKSPACE_ROOT 指向可写目录）`,
    );
  }
  try {
    accessSync(workspaceRoot, fsConstants.W_OK);
  } catch {
    throw new Error(
      `workspaceRoot 不可写: ${workspaceRoot}（请修正目录权限，或用 DSH_WORKSPACE_ROOT 指向可写目录）`,
    );
  }
  // 24 批 3-4：预设 profile 缺失时给可读提示＋可用预设清单（取代裸抛 profile xxx does not exist）
  const presetHomeForCheck = (env.DSH_PRESET_HOME ?? env.DSH_HOME ?? '').trim();
  const presetProfileForCheck = (env.DSH_PRESET_PROFILE ?? '').trim();
  if (presetHomeForCheck !== '' && presetProfileForCheck !== '') {
    const profilesDir = path.join(presetHomeForCheck, 'profiles');
    if (existsSync(profilesDir)) {
      const available = readdirSync(profilesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      if (!available.includes(presetProfileForCheck)) {
        throw new Error(
          `预设 profile 不存在: ${presetProfileForCheck}（可用预设: ${available.length > 0 ? available.join(', ') : '（无）'}；` +
            `请在 ${profilesDir} 下创建该 profile，或将 DSH_PRESET_PROFILE 改为可用值）`,
        );
      }
    }
  }

  const hmacSecret = (env.DSH_MCP_HMAC_SECRET ?? '').trim();
  const mcp: BridgeMcpConfig | undefined =
    hmacSecret === ''
      ? undefined
      : {
          hmacSecret,
          endpointWhitelist: splitList(env.DSH_MCP_ENDPOINT_WHITELIST, []),
          tokenRefNamespaceWhitelist: splitList(env.DSH_MCP_TOKENREF_NS_WHITELIST, ['mcp:hub:']),
          derivedTokenTtlMs: readNonNegativeInt(env.DSH_MCP_DERIVED_TTL_MS, DEFAULT_DERIVED_TTL_MS),
          platformToolAllowlist: splitList(env.DSH_MCP_PLATFORM_TOOL_ALLOWLIST, ['*']),
          patchStateDir: (env.DSH_MCP_PATCH_STATE_DIR ?? path.join(workspaceRoot, 'mcp-patches')).trim() ||
            path.join(workspaceRoot, 'mcp-patches'),
        };

  return {
    port: readPort(env.DSH_BRIDGE_PORT),
    host: readHost(env.DSH_BRIDGE_HOST),
    allowInsecureLocal: readAllowInsecureLocal(env.DSH_BRIDGE_ALLOW_INSECURE_LOCAL),
    patchPath,
    dshCommand: [dshBin, ...fixedArgs],
    workspaceRoot,
    idleTimeoutMs: readNonNegativeInt(env.BRIDGE_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS),
    maxBodyBytes: readNonNegativeInt(env.BRIDGE_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    eventWaitMs: readPositiveInt(env.DSH_BRIDGE_EVENT_WAIT_MS, DEFAULT_EVENT_WAIT_MS, 'DSH_BRIDGE_EVENT_WAIT_MS'),
    internalToken: (env.DSH_INTERNAL_TOKEN ?? '').trim(),
    mcp,
    archive: parseArchive(env),
    eventStore: parseEventStore(env),
    preset: parsePreset(env),
    presetSource: parsePresetSource(env),
  };
}
