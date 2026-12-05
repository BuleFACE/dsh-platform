import type { BridgePresetSourceConfig } from './types.js';
import type { PresetRenderBundle, PresetManifestResolver } from './runner.js';
import type {
  ProviderRoute,
  RenderOrgConfig,
  RenderPlugin,
  RenderPreset,
} from './profile-render.js';

/**
 * 预设源错误码（B30-I22）：与 runner 既有 `PRESET_NOT_FOUND` / `PRESET_RENDER_FAILED` 区分。
 * - `PRESET_SOURCE_UNAUTHORIZED`：401/403，内部令牌未被平台接受；
 * - `PRESET_SOURCE_UNAVAILABLE`：5xx、网络错、超时；平台侧不可用，不静默降级成无预设。
 */
export const PRESET_SOURCE_ERROR_UNAUTHORIZED = 'PRESET_SOURCE_UNAUTHORIZED';
export const PRESET_SOURCE_ERROR_UNAVAILABLE = 'PRESET_SOURCE_UNAVAILABLE';

/** 预设源出站错误：携带独立错误码，runner 装配边界按原码上报，不并入渲染失败。 */
export class PresetSourceError extends Error {
  readonly code: typeof PRESET_SOURCE_ERROR_UNAUTHORIZED | typeof PRESET_SOURCE_ERROR_UNAVAILABLE;

  constructor(code: typeof PRESET_SOURCE_ERROR_UNAUTHORIZED | typeof PRESET_SOURCE_ERROR_UNAVAILABLE, message: string) {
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

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface HttpPresetResolverOptions {
  /** 可注入 fetcher（单测用桩；缺省全局 fetch）。 */
  fetcher?: FetchLike;
  /** 可注入日志（缺省 console.warn）。 */
  logger?: { warn(message: string): void };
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
 * 创建 HTTP 预设解析器：`GET {base}/internal/presets/{presetId}`，头 `x-internal-token`。
 * - 200 → 合成 bundle 交既有 `renderProfilePatch`；
 * - 404 → `undefined`（runner 映射 `PRESET_NOT_FOUND`）；
 * - 401/403 → `PRESET_SOURCE_UNAUTHORIZED`；5xx/网络错/超时 → `PRESET_SOURCE_UNAVAILABLE`。
 */
export function createHttpPresetResolver(
  config: BridgePresetSourceConfig,
  options: HttpPresetResolverOptions = {},
): PresetManifestResolver {
  const fetcher = options.fetcher ?? fetch;
  const logger = options.logger ?? { warn: (message: string) => console.warn(message) };
  const base = config.platformUrl.replace(/\/+$/, '');

  return async (presetId: string): Promise<PresetRenderBundle | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let response: Response;
    try {
      response = await fetcher(`${base}/internal/presets/${encodeURIComponent(presetId)}`, {
        method: 'GET',
        headers: { 'x-internal-token': config.internalToken },
        signal: controller.signal,
      });
    } catch (error) {
      logger.warn(`[bridge-preset] 预设源请求失败 preset=${presetId}: ${sanitizeFetchError(error)}`);
      throw new PresetSourceError(PRESET_SOURCE_ERROR_UNAVAILABLE, `预设源网络/超时错误: ${sanitizeFetchError(error)}`);
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 404) return undefined;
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

    let body: PresetSourceBody;
    try {
      body = (await response.json()) as PresetSourceBody;
    } catch (error) {
      throw new PresetSourceError(
        PRESET_SOURCE_ERROR_UNAVAILABLE,
        `预设源响应非 JSON: ${sanitizeFetchError(error)}`,
      );
    }
    return toBundle(body);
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
