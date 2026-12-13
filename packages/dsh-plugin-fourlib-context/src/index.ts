/**
 * B37-I03b · 四库上下文插件（**平台自带插件**）：把「【平台四库上下文】+ 规则」注入引擎
 * 真正的 system 段（`ctx.systemPrompt.context`），**每轮求值**。
 *
 * ## 形态（由 B37-I03a 的 `text` 异步结论决定，必须照此实现）
 *
 * `ctx.systemPrompt.context({ name, order, text })` 的 `text` **不可异步**：
 *  - 类型即同步：`text: string | ((context: AssembleContext) => string)`
 *    （`@deepseek-ai/dsh-system-prompt` 0.2.3-alpha.3 `lib/types/index.d.ts:96`，0.3.0-rc.1 `:97`）；
 *  - 实现即同步：`lib/index.js:403-409` `resolveContext()` 直接 `entry.text(context)` 无 `await`，
 *    唯一调用点 `assemble()`（`:682`）在同步 `.map()` 里调用；
 *  - 返回 Promise 的后果：`AssembledContext.text` 声明为 `string`，后续 `interpolate()` / `.length`
 *    按字符串处理（`:371-374`）⇒ 该段**既不进快照也不报错**（静默丢失）。
 *
 * ⇒ 分工：
 *  1. `agent/pre-step`（waterfall，可 async）**每轮**取一次四库合并视图；
 *  2. 取到后整体覆盖进程内快照（`snapshot.ts`，写入时即渲染成字符串）；
 *  3. `text: (assembleCtx) => store.text(sessionKeyOf(assembleCtx))` —— **同步闭包读快照**，
 *     永不是 `async`，永不返回 Promise（判据 4 的落点）。
 *
 * ## 失败语义
 *
 * 端点未配置 / 超时 / 传输错 / 形状非法：**不抛、不阻断**。保留上一份快照（首轮则为空串），
 * 落一行脱敏降级记录（`log.ts`）。`agent/pre-step` 无论成败都 `return next()`。
 *
 * ## 投放形态（**本条不实现投放，只记录判断**，判断与依据见 README §7）
 *
 * 本插件登记在 `packages/engine-bridge/src/profile-render.ts` 的 `PLATFORM_PLUGIN_PACKAGES`
 * （I03a 定案），`name` 有两种口径，由 `RenderPatchOptions.platformPluginRuntimeDir` 选择：
 *
 * 1. **包名形态（缺省，本包按此记录）**：`name: "@dsh/dsh-plugin-fourlib-context"`。dsh loader
 *    的 bare specifier 解析基准是 **profile 目录**（`<DSH_HOME>/profiles/<p>/`），不是运行时
 *    闭包根；把包放进 `/app/runtime/dsh/node_modules/` 仍 `ModuleNotFoundError`
 *    （`docs/reviews/B32-G1-回执.md:37-52`），改投 `profiles/<p>/node_modules/` 后引擎实载、
 *    `apply` 被调用（同文件 §八 C-1 复跑）⇒ **包名形态必须部署期投 profile 侧 `node_modules`**。
 * 2. **绝对路径形态**：给 `platformPluginRuntimeDir` 时 `name` 落
 *    `<dir>/plugins/dsh-plugin-fourlib-context/dist/index.js`（`runtimeEntry` 已登记），
 *    `dsh-app-boot` 0.2.3-alpha.4 `src/index.ts:773` `isAbsolute(name) ? pathToFileURL(name).href : name`
 *    ⇒ 免 profile 投放，但要求包文件已在运行时卷的 `plugins/` 下
 *    （`docs/reviews/B30-I27-回执.md:54`：相对路径按 patch 目录解析会 `ModuleNotFoundError`）。
 *
 * **时机**：loader 在**引擎进程启动期**解析插件行（`--dump-config` 与起进程同刻报
 * `ModuleNotFoundError` / 调 `apply`；`B32-G1-回执.md` §三 stderr 来自
 * `bin.js --profile sdk` 启动阶段，`cordis-plugin-loader/lib/index.js:599 → dsh-app-boot
 * importFailure`），**不是**每次 turn 或每次平台侧 profile 渲染。headless 形态每轮新进程
 * ⇒ 每轮启动都会重新解析目录；同一进程内不会重解析。
 *
 * ⇒ **本条不实现投放**（`platformPluginRuntimeDir` 的消费点在 `packages/engine-bridge`，
 * 镜像 / init seed profile `node_modules` 亦不在本条白名单）。**结论：真机加载被阻塞**——
 * 仓库内没有 profile 侧投放，引擎启动期按缺省包名解析会 `ModuleNotFoundError`；本条只交付
 * 插件本体 + 注入文本正确性（单测），**上线不因此自动生效**。
 *
 * ## 边界
 *
 * 本包不检索、不合并、不查库、不读身份（H1）；`orgId` 不出现在本包任何配置字段与日志里——
 * 视图端点按**令牌主体**自解析 scope，契约见 `README.md`。
 */

import { createLogger, type Logger } from './log.js';
import { SnapshotStore, sessionKeyOf } from './snapshot.js';
import { createEmptyViewSource, createHttpViewSource, type FourlibViewSource, type Timers } from './source.js';
import type { FourlibView } from './types.js';

export { renderFourlibContext, CONTEXT_HEADING, RULE_GUARD_NOTE, MAX_VALUE_CHARS } from './render.js';
export { FALLBACK_KEY, SnapshotStore, sessionKeyOf, type SnapshotEntry } from './snapshot.js';
export {
  createEmptyViewSource,
  createHttpViewSource,
  parseView,
  type FourlibViewSource,
  type HttpViewSourceOptions,
  type Timers,
  type ViewResult,
} from './source.js';
export { createLogger, type DegradeReason, type Logger, type LogSink } from './log.js';
export {
  emptyView,
  isViewEmpty,
  type FourlibConflictEntry,
  type FourlibMergedEntry,
  type FourlibScalarEntry,
  type FourlibView,
} from './types.js';

/** 插件名（与 profile-render 登记表键、profile patch 行 `name` 一致）。 */
export const name = '@dsh/dsh-plugin-fourlib-context';

/** 唯一依赖的接缝：`systemPrompt`（`ctx.systemPrompt.context` 投影）。 */
export const inject: readonly string[] = ['systemPrompt'];

/** system 段条目名（宿主按 name 去重/替换；固定值）。 */
export const CONTEXT_NAME = 'fourlib-context';

/** 缺省排序位：排在记忆插件（100）、人设/核心指令（<100）之后。 */
export const DEFAULT_ORDER = 200;

/** 缺省令牌环境变量名（令牌走 env；**不**进 config 明文、不进命令行）。 */
export const DEFAULT_TOKEN_ENV = 'DSH__FOURLIB_CONTEXT_TOKEN';

/** 缺省超时（毫秒）：超时即本轮不刷新、沿用上一份快照。 */
export const DEFAULT_TIMEOUT_MS = 800;

/** 缺省视图端点路径（相对 `baseUrl`）。 */
export const VIEW_PATH = '/v1/fourlib/context';

export interface FourlibContextConfig {
  /** 总开关，缺省启用。 */
  enabled?: boolean;
  /** context 行的排序位（落 `systemPrompt.context({ order })`）。 */
  order?: number;
  /** 平台服务基址（非敏感）；与 `viewUrl` 二选一；两者皆缺则本插件不取数（只记一次降级）。 */
  baseUrl?: string;
  /** 视图端点完整 URL（优先于 `baseUrl`）。 */
  viewUrl?: string;
  /** 令牌所在环境变量名（缺省 `DSH__FOURLIB_CONTEXT_TOKEN`）。 */
  tokenEnv?: string;
  /** 令牌明文（预置/单测用；生产口径用 `tokenEnv`）。 */
  token?: string;
  /** 取数超时（毫秒，缺省 800）。 */
  timeoutMs?: number;
}

/** 每块条目上限（防御性截断，保证注入体积可控）。 */
export interface FourlibBudget {
  maxEntriesPerBlock: number;
}

export const DEFAULT_BUDGET: FourlibBudget = { maxEntriesPerBlock: 60 };

/** 解析后的配置（缺省已落位）。 */
export interface ResolvedConfig {
  enabled: boolean;
  order: number;
  viewUrl: string | null;
  tokenEnv: string;
  token: string | null;
  timeoutMs: number;
}

/**
 * patch 行的 config → 内部形态。纯函数，**不读 env**（env 只在 `apply` 里按 `tokenEnv` 读令牌）。
 *
 * **宽容**：只修类型明显不对的字段，不为缺省值报错——插件是可选增强，配置写歪不该让宿主
 * 启动 fail-fast（引擎起不来 = 整条会话能力没了，比"四库不注入"严重）。
 */
export function resolveConfig(config: FourlibContextConfig = {}): ResolvedConfig {
  const raw = config ?? {};
  const baseUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() !== '' ? raw.baseUrl.trim() : null;
  const explicitUrl = typeof raw.viewUrl === 'string' && raw.viewUrl.trim() !== '' ? raw.viewUrl.trim() : null;
  const viewUrl = explicitUrl ?? (baseUrl === null ? null : `${baseUrl.replace(/\/+$/, '')}${VIEW_PATH}`);
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : DEFAULT_ORDER;
  const timeoutMs =
    typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? raw.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const tokenEnv =
    typeof raw.tokenEnv === 'string' && raw.tokenEnv.trim() !== '' ? raw.tokenEnv.trim() : DEFAULT_TOKEN_ENV;
  const token = typeof raw.token === 'string' && raw.token !== '' ? raw.token : null;
  return { enabled: raw.enabled !== false, order, viewUrl, tokenEnv, token, timeoutMs };
}

/** 配置 schema（Standard Schema v1，同步 validate，恒不报 issues）。 */
export const Config = Object.freeze({
  version: 1,
  vendor: 'dsh',
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh',
    validate: (value: unknown) => ({ value: resolveConfig((value ?? {}) as FourlibContextConfig) }),
  }),
});

/** 宿主面（最小子集；宿主里是 cordis Context，这里只声明本插件用到的成员）。 */
export interface PluginHost {
  systemPrompt?: {
    context?: (entry: { name: string; order?: number; text: (context?: unknown) => string }) => unknown;
  };
  on?: (event: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown;
}

/** 测试 / 嵌入接缝：替身注入后 `apply()` 走完全相同的代码路径。 */
export interface FourlibApplyDeps {
  source?: FourlibViewSource;
  store?: SnapshotStore;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  timers?: Timers;
  now?: () => number;
  /** 令牌读取接缝（缺省读 `process.env[tokenEnv]`）。 */
  readEnv?: (key: string) => string | undefined;
  budget?: FourlibBudget;
}

function isAborted(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object') return false;
  const signal = (payload as Record<string, unknown>).signal;
  if (signal === null || typeof signal !== 'object') return false;
  return (signal as Record<string, unknown>).aborted === true;
}

/** 按预算裁剪（只裁条数，不改内容；渲染顺序另由 `render.ts` 定）。 */
export function applyBudget(view: FourlibView, budget: FourlibBudget = DEFAULT_BUDGET): FourlibView {
  return {
    memory: view.memory.slice(0, budget.maxEntriesPerBlock),
    knowledge: view.knowledge.slice(0, budget.maxEntriesPerBlock),
    rules: view.rules.slice(0, budget.maxEntriesPerBlock),
    params: view.params.slice(0, budget.maxEntriesPerBlock),
    conflicts: view.conflicts.slice(0, budget.maxEntriesPerBlock),
  };
}

export function countsOf(view: FourlibView): Record<string, number> {
  return {
    memory: view.memory.length,
    knowledge: view.knowledge.length,
    rules: view.rules.length,
    params: view.params.length,
    conflicts: view.conflicts.length,
  };
}

function readProcessEnv(key: string): string | undefined {
  try {
    const value = process.env[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 插件入口（cordis `apply`）。
 *
 * 全程不抛：注册失败（宿主未提供服务 / 钩子不可用）只记降级，进程照常。
 * 四库注入是**可选增强**，注册失败最多"这轮没有四库上下文"，不该把会话能力打死
 * （与 B36「四库失败不阻断对话」同口径）。
 */
export function apply(ctx: unknown, config: FourlibContextConfig = {}, deps: FourlibApplyDeps = {}): void {
  const cfg = resolveConfig(config);
  if (!cfg.enabled) return;

  const host = (ctx ?? {}) as PluginHost;
  const logger = deps.logger ?? createLogger();
  const store = deps.store ?? new SnapshotStore(deps.now === undefined ? {} : { now: deps.now });
  const budget = deps.budget ?? DEFAULT_BUDGET;

  const token = cfg.token ?? deps.readEnv?.(cfg.tokenEnv) ?? readProcessEnv(cfg.tokenEnv);
  const source =
    deps.source ??
    (cfg.viewUrl === null
      ? createEmptyViewSource()
      : createHttpViewSource({
          viewUrl: cfg.viewUrl,
          ...(token === undefined || token === '' ? {} : { token }),
          timeoutMs: cfg.timeoutMs,
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          ...(deps.timers === undefined ? {} : { timers: deps.timers }),
        }));

  if (cfg.viewUrl === null) {
    // 没配端点：注册照做（保留接缝），只记一次降级——不每轮刷日志、不阻断对话。
    logger.degrade({ reason: 'not_configured', detail: 'viewUrl' });
  }

  // ① system 段注册：`text` 是同步函数（返回 string，绝不返回 Promise）。
  try {
    const service = host.systemPrompt;
    if (service !== undefined && typeof service.context === 'function') {
      service.context({
        name: CONTEXT_NAME,
        order: cfg.order,
        text: (assembleContext?: unknown) => store.text(sessionKeyOf(assembleContext)),
      });
    } else {
      logger.degrade({ reason: 'context_register_failed', detail: 'systemPrompt_unavailable' });
    }
  } catch {
    logger.degrade({ reason: 'context_register_failed', detail: 'threw' });
  }

  // ② 每轮取数：可 async 的钩子，取到即整份覆盖快照。
  try {
    if (typeof host.on === 'function') {
      host.on('agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
        try {
          if (!isAborted(payload) && cfg.viewUrl !== null) {
            const result = await source.load();
            const key = sessionKeyOf(payload);
            if (result.ok) {
              // 成功即覆盖（含"本轮确实没有内容" ⇒ 空串，避免上一轮内容粘到本轮）。
              store.set(key, applyBudget(result.view, budget));
            } else {
              // 失败保留上一份快照（首轮则空串）+ 降级记录；不抛、不阻断。
              const previous = store.entry(key);
              logger.degrade({
                reason: result.reason,
                ...(result.detail === undefined ? {} : { detail: result.detail }),
                ...(previous === undefined ? {} : { counts: countsOf(previous.view) }),
              });
            }
          }
        } catch {
          logger.degrade({ reason: 'transport_error', detail: 'hook_threw' });
        }
        return await next();
      });
    } else {
      logger.degrade({ reason: 'hook_register_failed', detail: 'on_unavailable' });
    }
  } catch {
    logger.degrade({ reason: 'hook_register_failed', detail: 'threw' });
  }
}
