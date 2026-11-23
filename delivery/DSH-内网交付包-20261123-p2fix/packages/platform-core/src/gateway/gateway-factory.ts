/**
 * 从 PlatformConfig 装配网关（段 1 收口接线）。
 *
 * 不读 process.env、不硬编码地址：外部连接参数全部来自 `config.gateway`；
 * mnemon endpoint 留空时装配 no-op 记忆通路（表示未接后端），不发任何 HTTP。
 * fourlib 服务由适配器线装配后传入，本工厂不持有四库仓储。
 *
 * `mem0.apiKeyRef` 为门户内凭据引用键名；段 1 不解析引用（凭据存储属另一条线），
 * 因此工厂不把引用名当作 Bearer apiKey 下传。
 */
import type { PlatformConfig } from '../config/config.loader.js';
import type { FourLibService } from '../fourlib/fourlib.service.js';
import { createGateway } from './gateway.js';
import type { FourLibGateway } from './ports.js';
import {
  DshMnemonClient,
  HttpMnemonTransport,
  type MnemonTransport,
} from './memory/mnemon-client.js';
import { Mem0MemoryProvider } from './memory/mem0-provider.js';
import type { CompressOptions } from './compressor.js';

/** 未配置 mnemon endpoint 时的空通路：add 不落外部库，recall 返回空列表。 */
class NoopMnemonTransport implements MnemonTransport {
  async add(): Promise<void> {}

  async recall(): Promise<{ hits: [] }> {
    return { hits: [] };
  }
}

export interface GatewayFactoryDeps {
  fetch?: typeof fetch;
}

/** 按 config.gateway 构造 mnemon 客户端（含可选 mem0 后端 provider）。 */
export function createMnemonClient(
  gateway: PlatformConfig['gateway'],
  deps: GatewayFactoryDeps = {},
): DshMnemonClient {
  const backends = [];
  if (gateway.mem0.endpoint) {
    backends.push(
      new Mem0MemoryProvider({
        endpoint: gateway.mem0.endpoint,
        fetch: deps.fetch,
        timeoutMs: gateway.mem0.timeoutMs,
      }),
    );
  }
  const transport: MnemonTransport = gateway.mnemon.endpoint
    ? new HttpMnemonTransport({
        endpoint: gateway.mnemon.endpoint,
        fetch: deps.fetch,
        timeoutMs: gateway.mnemon.timeoutMs,
      })
    : new NoopMnemonTransport();
  return new DshMnemonClient(transport, backends);
}

/** 按 config.gateway 装配完整四库网关；fourlib 服务由调用方注入。 */
export function createGatewayFromConfig(
  config: PlatformConfig,
  fourlib: FourLibService,
  deps: GatewayFactoryDeps = {},
): FourLibGateway {
  return createGateway({ fourlib, mnemon: createMnemonClient(config.gateway, deps) });
}

/** 上下文压缩上限取自 config.gateway.context。 */
export function compressOptionsFromConfig(config: PlatformConfig): CompressOptions {
  return {
    maxMemory: config.gateway.context.maxMemory,
    maxKnowledge: config.gateway.context.maxKnowledge,
    maxRules: config.gateway.context.maxRules,
    maxValueChars: config.gateway.context.maxValueChars,
  };
}
