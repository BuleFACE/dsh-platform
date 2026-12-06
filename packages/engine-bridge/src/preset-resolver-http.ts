import type { BridgePresetSourceConfig } from './types.js';
import type { PresetRenderBundle, PresetManifestResolver } from './runner.js';
import type {
  ProviderRoute,
  RenderOrgConfig,
  RenderPlugin,
  RenderPreset,
} from './profile-render.js';

/**
 * 预设源错误码（B30-I22 / I37b）：与 runner 既有 `PRESET_NOT_FOUND` / `PRESET_RENDER_FAILED` 区分。
 * - `PRESET_SOURCE_UNAUTHORIZED`：401/403，内部令牌未被平台接受；
 * - `PRESET_SOURCE_UNAVAILABLE`：5xx、网络错、超时、非 JSON；平台侧不可用，不静默降级成无预设；
 * - `PRESET_NOT_BOUND`：agent 存在但未绑定预设（`presetId` 为 `null`）；独立于 `PRESET_NOT_FOUND`，
 *   表示"解析到的主体没绑预设"，不归并进"预设不存在"。
 */
export const PRESET_SOURCE_ERROR_UNAUTHORIZED = 'PRESET_SOURCE_UNAUTHORIZED';
export const PRESET_SOURCE_ERROR_UNAVAILABLE = 'PRESET_SOURCE_UNAVAILABLE';
export const PRESET_SOURCE_ERROR_NOT_BOUND = 'PRESET_NOT_BOUND';

type PresetSourceErrorCode =
  | typeof PRESET_SOURCE_ERROR_UNAUTHORIZED
  | typeof PRESET_SOURCE_ERROR_UNAVAILABLE
  | typeof PRESET_SOURCE_ERROR_NOT_BOUND;

/**
 * 预设源出站错误：携带独立错误码，runner 装配边界按原码上报，不并入渲染失败。
 * 既涵盖"源不可用 / 鉴权失败"，也涵盖"解析到的 agent 未绑预设"（`PRESET_NOT_BOUND`）。
 */
export class PresetSourceError extends Error {
  readonly code: PresetSourceErrorCode;

  constructor(code: PresetSourceErrorCode, message: string) {
    super(message);
    this.name = 'PresetSourceError';
    this.code = code;
  }
}

/** I21 内部读预设口响应体（manifest 形状见平台侧 `composePreset`）。 */
interface PresetSourceBody {
  presetId?: string;
  name?: string;
  orgId?: string | null;
  state?: string;
  manifest?: Record<string, unknown>;
}

/** I37a 内部读 agent 口响应体：`presetId` 未绑定时显式 `null`（不省略字段、不回空串）。 */
interface AgentSourceBody {
  agentId?: string;
  orgId?: string | null;
  presetId?: string | null;
  status?: string;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface HttpPresetResolverOptions {
  /** 可注入 fetcher（单测用桩；缺省全局 fetch）。 */
  fetcher?: FetchLike;
  /** 可注入日志：`warn` 记失败路径，`info` 记最终命中（缺省 console.warn / console.info）。 */
  logger?: { warn(message: string): void; info?(message: string): void };
}

const DEFAULT_SDK_PROVIDER = 'deepseek-official';

/**
 * 按平台响应体合成渲染输入包：
 * - `manifest.systemPrompt/model/plugins` 映射进 `RenderPreset`；`mcp[]` 属 per-turn 出站绑定链
 *   （归后续会话/工具装配 issue），进程级预设 patch 不取；
 * - 组织名/职责不在内部读口出参内，头部注释留痕项先置空；
 * - 全局 provider 路由表归 B31-K02；本批先给一条覆盖该预设模型的兜底路由，provider 沿用握手缺省。
 */
function toBundle(body: PresetSourceBody): PresetRenderBundle {
  const manifest = body.manifest ?? {};
  const model = typeof manifest.model === 'string' ? manifest.model : '';
  const preset: RenderPreset = {
    presetId: typeof body.presetId === 'string' ? body.presetId : '',
    name: typeof body.name === 'string' ? body.name : '',
    systemPrompt: typeof manifest.systemPrompt === 'string' ? manifest.systemPrompt : '',
    model,
    plugins: normalizePlugins(manifest.plugins),
  };
  const org: RenderOrgConfig = {
    orgId: typeof body.orgId === 'string' ? body.orgId : '',
    name: '',
    responsibilities: '',
  };
  const provider = (process.env.DSH_SDK_PROVIDER ?? '').trim() || DEFAULT_SDK_PROVIDER;
  const routes: readonly ProviderRoute[] = [{ route: 'default', provider, models: [model] }];
  return { preset, org, routes };
}

function normalizePlugins(raw: unknown): readonly RenderPlugin[] {
  if (!Array.isArray(raw)) return [];
  const plugins: RenderPlugin[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name : '';
    const pkg = typeof item.package === 'string' ? item.package : '';
    if (name === '' || pkg === '') continue;
    const config =
      item.config !== null && typeof item.config === 'object' && !Array.isArray(item.config)
        ? (item.config as Record<string, unknown>)
        : {};
    plugins.push({ name, package: pkg, config });
  }
  return plugins;
}

function sanitizeFetchError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return '超时/中断';
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 创建 HTTP 预设解析器（B30-I37b 解析顺序，严格按此、不加 id 前缀猜测捷径）：
 * ① `GET {base}/internal/presets/{id}` 直查，200 直接命中（日志记 `via=direct`）；
 * ② ① 404 → `GET {base}/internal/agents/{id}`：
 *    - 200 且 `presetId` 为非空字符串 → ③；
 *    - 200 且 `presetId === null`（含字段缺省 / 空串等不可绑定形状）→ 抛 `PRESET_NOT_BOUND`，
 *      表示"agent 在、但没绑预设"，**不**并进 `PRESET_NOT_FOUND`；
 *    - 404（agent 也不存在）→ 返回 `undefined`（runner 映射 `PRESET_NOT_FOUND`）；
 * ③ `GET {base}/internal/presets/{resolvedPresetId}` 再查一次，200 命中（日志记 `via=agent`）；
 *    仍 404 → 返回 `undefined`。
 * 全程 401/403 → `PRESET_SOURCE_UNAUTHORIZED`；5xx/网络/超时/非 JSON → `PRESET_SOURCE_UNAVAILABLE`，
 * 判据不放宽、不静默降级成无预设。
 */
export function createHttpPresetResolver(
  config: BridgePresetSourceConfig,
  options: HttpPresetResolverOptions = {},
): PresetManifestResolver {
  const fetcher = options.fetcher ?? fetch;
  const warn = options.logger?.warn ?? ((message: string) => console.warn(message));
  const info = options.logger?.info ?? ((message: string) => console.info(message));
  const base = config.platformUrl.replace(/\/+$/, '');

  /** 单次 GET 内部口；404 回 `'not-found'`，其余状态按既有判据抛源错误。 */
  const getInternalJson = async <T>(url: string, rawId: string): Promise<T | 'not-found'> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let response: Response;
    try {
      response = await fetcher(url, {
        method: 'GET',
        headers: { 'x-internal-token': config.internalToken },
        signal: controller.signal,
      });
    } catch (error) {
      warn(`[bridge-preset] 预设源请求失败 preset=${rawId}: ${sanitizeFetchError(error)}`);
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_UNAVAILABLE,
        `预设源网络/超时错误: ${sanitizeFetchError(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 404) return 'not-found';
    if (response.status === 401 || response.status === 403) {
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_UNAUTHORIZED,
        `预设源鉴权失败 HTTP ${response.status}`,
      );
    }
    if (!response.ok) {
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_UNAVAILABLE,
        `预设源返回 HTTP ${response.status}`,
      );
    }

    let body: T;
    try {
      body = (await response.json()) as T;
    } catch (error) {
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_UNAVAILABLE,
        `预设源响应非 JSON: ${sanitizeFetchError(error)}`,
      );
    }
    return body;
  };

  return async (presetId: string): Promise<PresetRenderBundle | undefined> => {
    // ① 先按传入 id 直查预设（传入值可能是 presetId，也可能是 SDK 经 metadata.agentPreset 下传的 agentId）。
    const direct = await getInternalJson<PresetSourceBody>(
      `${base}/internal/presets/${encodeURIComponent(presetId)}`,
      presetId,
    );
    if (direct !== 'not-found') {
      const bundle = toBundle(direct);
      const finalPresetId = bundle.preset.presetId || presetId;
      info(`[bridge-preset] 预设解析命中 via=direct presetId=${finalPresetId}`);
      return bundle;
    }

    // ② 直查 404 → 回退按 agentId 解析其绑定的预设。
    const agent = await getInternalJson<AgentSourceBody>(
      `${base}/internal/agents/${encodeURIComponent(presetId)}`,
      presetId,
    );
    if (agent === 'not-found') return undefined;

    const boundPresetId = agent.presetId;
    if (typeof boundPresetId !== 'string' || boundPresetId === '') {
      // agent 存在但未绑预设：独立错误码，不并入 PRESET_NOT_FOUND。
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_NOT_BOUND,
        `agent ${presetId} 未绑定预设 (presetId=null)`,
      );
    }

    // ③ 用绑定的 presetId 再查一次预设；仍 404 → undefined（runner 映射 PRESET_NOT_FOUND）。
    const resolved = await getInternalJson<PresetSourceBody>(
      `${base}/internal/presets/${encodeURIComponent(boundPresetId)}`,
      presetId,
    );
    if (resolved === 'not-found') return undefined;
    const bundle = toBundle(resolved);
    const finalPresetId = bundle.preset.presetId || boundPresetId;
    info(`[bridge-preset] 预设解析命中 via=agent agentId=${presetId} presetId=${finalPresetId}`);
    return bundle;
  };
}

/**
 * 装配侧工厂（main.ts 用）：未接线时返回 `null` 且不阻断启动——对齐归档钩子回落 NOOP 的既有范式；
 * 带预设会话在首个 turn 由 runner 以 `PRESET_NOT_FOUND` fail-loud 收尾，不静默跑无预设。
 */
export function createPresetResolver(
  config: BridgePresetSourceConfig | undefined,
  options: HttpPresetResolverOptions = {},
): PresetManifestResolver | null {
  if (!config || !config.wired) {
    const reason = config?.unwiredReason;
    console.warn(
      `[bridge] 预设源未接线${reason ? `（${reason}）` : ''}；带预设会话将以 PRESET_NOT_FOUND 收尾，不静默跑无预设`,
    );
    return null;
  }
  return createHttpPresetResolver(config, options);
}
