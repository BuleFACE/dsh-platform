import { createHash } from 'node:crypto';
import type { BridgeArchiveConfig, BridgeConfig } from '../types.js';
import { NOOP_ARCHIVE_HOOK, type ArchiveHook, type HookArtifactResult, type HookRestoreResult } from './port.js';

type FetchLike = typeof fetch;

interface HookLogger {
  warn(message: string): void;
}

/** 平台 artifacts 端点响应体（字段以对端契约为准，缺省值兜底）。 */
interface ArtifactRefBody {
  ref: string;
  checksum?: string;
  size?: number;
  deduplicated?: boolean;
}

const DEFAULT_LOGGER: HookLogger = {
  warn: (message: string) => console.warn(message),
};

export interface HttpArchiveHookOptions {
  /** 可注入的 fetch 实现（单测用本地 http server / stub）；缺省用全局 fetch。 */
  fetcher?: FetchLike;
  /** 可注入的日志出口（单测捕获日志文本，断言 token/内容未泄漏）。 */
  logger?: HookLogger;
}

/**
 * ArchiveHook 的 HTTP 实现：出站调用 platform-core 内部端点（契约 env-contract.md §2）。
 *
 * 失败口径：非 2xx / 网络异常 / 超时在钩子内记一条脱敏 warn 后抛出，由 BridgeArchivist
 * 兜底置 failing，绝不上抛到 runner / turn 结果；日志只允许 sessionId、relPath、字节数、
 * checksum、HTTP status，不出现令牌明文、base64 内容或文件内容片段。
 */
export class HttpArchiveHook implements ArchiveHook {
  private readonly base: string;
  private readonly fetcher: FetchLike;
  private readonly logger: HookLogger;

  constructor(private readonly config: BridgeArchiveConfig, options: HttpArchiveHookOptions = {}) {
    this.base = config.platformUrl.replace(/\/+$/, '');
    this.fetcher = options.fetcher ?? fetch;
    this.logger = options.logger ?? DEFAULT_LOGGER;
  }

  async archive(sessionId: string): Promise<void> {
    try {
      await this.request('/internal/workspace/archive', { sessionId });
    } catch (error) {
      this.logger.warn(`[bridge-archive] archive 请求失败 session=${sessionId} ${sanitize(error)}`);
      throw error;
    }
  }

  async restore(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    const body = generation === undefined ? { sessionId } : { sessionId, generation };
    try {
      return await this.request<HookRestoreResult>('/internal/workspace/restore', body);
    } catch (error) {
      this.logger.warn(`[bridge-archive] restore 请求失败 session=${sessionId} ${sanitize(error)}`);
      throw error;
    }
  }

  async uploadArtifact(sessionId: string, relPath: string, data: Buffer): Promise<HookArtifactResult> {
    const checksum = sha256Hex(data);
    try {
      const ref = await this.request<ArtifactRefBody>('/internal/workspace/artifacts', {
        sessionId,
        relPath,
        dataBase64: data.toString('base64'),
      });
      return {
        ref: ref.ref,
        deduplicated: ref.deduplicated ?? false,
        checksum: ref.checksum ?? checksum,
      };
    } catch (error) {
      this.logger.warn(
        `[bridge-archive] 产物上传失败 session=${sessionId} rel=${relPath} bytes=${data.length} checksum=${checksum} ${sanitize(error)}`,
      );
      throw error;
    }
  }

  private async request<T>(pathname: string, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let res: Response;
    try {
      res = await this.fetcher(`${this.base}${pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-token': this.config.internalToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }
}

/**
 * 按配置选择钩子：未启用 / 未接线（缺地址、缺令牌、协议非法）回落 NOOP_ARCHIVE_HOOK；
 * 启动时打一行 warn 说明缺哪类配置（不回显令牌，不打印令牌长度以外的信息）。
 */
export function createArchiveHook(config: BridgeConfig): ArchiveHook {
  const archive = config.archive;
  if (!archive || !archive.enabled) return NOOP_ARCHIVE_HOOK;
  if (!archive.wired) {
    console.warn(
      `[bridge] 归档钩子未接线（${archive.unwiredReason ?? 'unknown'}），回落 NOOP；出站平台地址与内部令牌请在部署侧配置`,
    );
    return NOOP_ARCHIVE_HOOK;
  }
  return new HttpArchiveHook(archive);
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 错误归一：只保留类别/状态码；不拼接响应体，避免产物内容或头信息泄漏进日志。 */
function sanitize(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'timeout/abort';
    return error.message;
  }
  return String(error);
}
