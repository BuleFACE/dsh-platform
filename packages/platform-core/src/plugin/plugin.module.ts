/**
 * B32-I12 · 插件登记模块（段 1 装配）。
 *
 * 分工：
 *   - 仓储端口（内存实现）与运行时清单端口（HTTP 读桥的 `GET /v1/runtime/catalog`）在此注册；
 *   - 控制器 + node 薄壳用**中间件**挂到 `/v1/plugins*`（与 I46 的 `/mcp`、`/v1/ticker/fire` 同款），
 *     `app.module.ts` 只加一行 import（I09 合入后的串行位）。
 *
 * 「不装包」是硬边界：本模块只读清单、只登记，不做运行期插件安装（设计 §3.6-4 与红线段）。
 *
 * 休眠优先：清单客户端在 `engineBaseUrl` 或内部令牌缺失时**不建连接**，直接回 `scanned=false`，
 * 控制面据此把判定降级为「全部未内置」——空清单不许当全部可用。
 */

import {
  Inject,
  Injectable,
  Module,
  RequestMethod,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  InMemoryPluginRepository,
  type PluginRepository,
  type RuntimeCatalogPort,
  type RuntimeCatalogSnapshot,
  type RuntimePluginEntry,
} from './plugin.repository.js';
import {
  PLUGINS_PATH,
  PluginController,
  createPluginNodeHandler,
  staticPluginTokenAuth,
  type PluginSubject,
} from './plugin.controller.js';

export const PLUGIN_REPOSITORY = Symbol('PLUGIN_REPOSITORY');
export const PLUGIN_RUNTIME_CATALOG = Symbol('PLUGIN_RUNTIME_CATALOG');
export const PLUGIN_CONTROLLER = Symbol('PLUGIN_CONTROLLER');

/* ───────────────────────────── 配置 ───────────────────────────── */

export interface PluginModuleConfig {
  /** `/v1/plugins` 的服务令牌（未配置即 401，fail-closed）。 */
  serviceToken: string;
  /** 引擎桥基址（`DSH__ENGINE__BASEURL`）；空 = 未接线，清单恒为「未扫描」。 */
  engineBaseUrl: string;
  /** 读桥清单用的内部令牌（`X-Internal-Token`）；空 = 未接线。 */
  internalToken: string;
  /** 单次清单读取超时（ms）。 */
  catalogTimeoutMs: number;
}

function pick(env: Record<string, string | undefined>, names: string[]): string {
  for (const name of names) {
    const value = (env[name] ?? '').trim();
    if (value !== '') return value;
  }
  return '';
}

function posInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`plugin 配置非法：${field} 必须是正整数（实际 ${value}）`);
  }
  return parsed;
}

/**
 * 读环境变量（纯函数，便于单测钉默认值）。刻意不引 config schema
 * （那是 I60 的活，与 `SessionModule` / `ButlerModule` 读 env 的做法一致）。
 */
export function parsePluginConfig(env: Record<string, string | undefined> = process.env): PluginModuleConfig {
  return {
    serviceToken: pick(env, ['DSH_PLUGIN_SERVICE_TOKEN', 'DSH_MCP_SERVICE_TOKEN', 'DSH__ARCHIVE__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN']),
    engineBaseUrl: pick(env, ['DSH__ENGINE__BASEURL', 'DSH_BRIDGE_URL']),
    internalToken: pick(env, ['DSH__ARCHIVE__INTERNALTOKEN', 'DSH_INTERNAL_TOKEN']),
    catalogTimeoutMs: posInt(env.DSH_PLUGIN_CATALOG_TIMEOUT_MS, 5_000, 'DSH_PLUGIN_CATALOG_TIMEOUT_MS'),
  };
}

/* ───────────────────────────── 清单端口实现 ───────────────────────────── */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toEntry(value: unknown): RuntimePluginEntry | null {
  if (!isPlainRecord(value)) return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (name === '') return null;
  return {
    name,
    version: typeof value.version === 'string' ? value.version.trim() : '',
    checksum: typeof value.checksum === 'string' ? value.checksum.trim() : '',
  };
}

/**
 * 读引擎桥的只读清单。
 * 桥回的是 **JSON 数组**；扫不动时数组为空并带 `X-DSH-Runtime-Catalog-Scanned: false`。
 * 任何一步失败（未接线/连不上/非 200/响应不是数组）→ `scanned=false` + reason，
 * 不抛给调用方当 5xx（判定降级是台账写死的口径）。
 */
export class HttpRuntimeCatalog implements RuntimeCatalogPort {
  constructor(
    private readonly options: { engineBaseUrl: string; internalToken: string; timeoutMs: number },
  ) {}

  async scan(): Promise<RuntimeCatalogSnapshot> {
    if (this.options.engineBaseUrl === '') {
      return { scanned: false, entries: [], reason: 'DSH__ENGINE__BASEURL 未配置：控制面看不到引擎桥清单' };
    }
    if (this.options.internalToken === '') {
      return { scanned: false, entries: [], reason: '内部令牌未配置：读不到桥清单' };
    }
    const url = `${this.options.engineBaseUrl.replace(/\/+$/, '')}/v1/runtime/catalog`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'x-internal-token': this.options.internalToken },
        signal: controller.signal,
      });
      if (!res.ok) {
        return { scanned: false, entries: [], reason: `桥清单返回 ${res.status}` };
      }
      const scanned = (res.headers.get('x-dsh-runtime-catalog-scanned') ?? 'true') !== 'false';
      const body: unknown = await res.json();
      if (!Array.isArray(body)) {
        return { scanned: false, entries: [], reason: '桥清单响应不是数组' };
      }
      const entries: RuntimePluginEntry[] = [];
      for (const item of body) {
        const entry = toEntry(item);
        if (entry !== null) entries.push(entry);
      }
      return { scanned, entries };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { scanned: false, entries: [], reason: `桥清单读取失败：${message}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ───────────────────────────── HTTP 挂载 ───────────────────────────── */

/** 只认 `/v1/plugins` 及其子路径（目录边界；`/v1/pluginsfoo` 不吞，交给别人 `next()`）。 */
export function isPluginsPath(path: string): boolean {
  return path === PLUGINS_PATH || path.startsWith(`${PLUGINS_PATH}/`);
}

@Injectable()
export class PluginHttpMiddleware {
  constructor(@Inject(PLUGIN_CONTROLLER) private readonly controller: PluginController) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!isPluginsPath(path)) {
      next();
      return;
    }
    createPluginNodeHandler(this.controller)(req, res);
  }
}

/* ───────────────────────────── Nest 装配 ───────────────────────────── */

const STATIC_SUBJECT: PluginSubject = { uid: 'service:plugin', scopes: ['plugin:rw'], typ: 'service' };

@Module({
  providers: [
    { provide: PLUGIN_REPOSITORY, useFactory: (): PluginRepository => new InMemoryPluginRepository() },
    {
      provide: PLUGIN_RUNTIME_CATALOG,
      useFactory: (): RuntimeCatalogPort => {
        const config = parsePluginConfig();
        return new HttpRuntimeCatalog({
          engineBaseUrl: config.engineBaseUrl,
          internalToken: config.internalToken,
          timeoutMs: config.catalogTimeoutMs,
        });
      },
    },
    {
      provide: PLUGIN_CONTROLLER,
      inject: [PLUGIN_REPOSITORY, PLUGIN_RUNTIME_CATALOG],
      useFactory: (repository: PluginRepository, catalog: RuntimeCatalogPort): PluginController => {
        const config = parsePluginConfig();
        return new PluginController({
          auth: staticPluginTokenAuth({ token: config.serviceToken, subject: STATIC_SUBJECT }),
          repository,
          catalog,
          onError: (error, context) => {
            console.warn(`[plugin] ${context.phase}：${error.message}`);
          },
        });
      },
    },
    PluginHttpMiddleware,
  ],
  exports: [PLUGIN_REPOSITORY, PLUGIN_RUNTIME_CATALOG, PLUGIN_CONTROLLER],
})
export class PluginModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // 与 I46 同款：全路径挂一个「不匹配就 next()」的中间件，不为两条路径去改 main.ts（I60 白名单）。
    consumer.apply(PluginHttpMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
