import { describe, expect, it } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { RemoteKnowledgePort, RemoteParamPort, RemoteRulePort } from './remote-fourlib-ports.js';
import {
  compressOptionsFromConfig,
  createGatewayFromConfig,
  createMnemonClient,
} from './gateway-factory.js';

const GATEWAY: PlatformConfig['gateway'] = {
  mnemon: { endpoint: '', timeoutMs: 3000, token: '' },
  mem0: { endpoint: '', apiKeyRef: '', timeoutMs: 3000 },
  knowledge: { enabled: false, endpoint: '', token: '', timeoutMs: 3000, limit: 100 },
  rule: { enabled: false, endpoint: '', token: '', timeoutMs: 3000, limit: 100 },
  param: { enabled: false, endpoint: '', token: '', timeoutMs: 3000, limit: 100 },
  context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 },
  warnings: [],
};

const CTX = { userId: 'u-1', assistantId: 'a-1', projectId: 'p-1' };

function configWith(gateway: PlatformConfig['gateway']): PlatformConfig {
  return { gateway } as unknown as PlatformConfig;
}

describe('网关工厂：从 config.gateway 装配记忆通路与上下文上限', () => {
  it('mnemon/mem0 endpoint 留空 → no-op 通路，召回空列表，不发 HTTP', async () => {
    const client = createMnemonClient(GATEWAY);
    await expect(client.add(CTX, { key: 'm-1', value: '记忆' })).resolves.toBeUndefined();
    await expect(client.recall(CTX, 'query', 10)).resolves.toEqual([]);
  });

  it('mnemon/mem0 endpoint 配置 → 工厂装配客户端且不抛错', () => {
    const configured: PlatformConfig['gateway'] = {
      ...GATEWAY,
      mnemon: { endpoint: 'http://mnemon.local:8080', timeoutMs: 3000, token: '' },
      mem0: { endpoint: 'http://mem0.local:8080', apiKeyRef: '', timeoutMs: 3000 },
    };
    expect(() => createMnemonClient(configured)).not.toThrow();
  });

  it('createGatewayFromConfig 组装出四库网关四端口', () => {
    const fourlib = new FourLibService(new MemoryFourLibProvider());
    const gateway = createGatewayFromConfig(configWith(GATEWAY), fourlib);
    expect(gateway.memory).toBeDefined();
    expect(gateway.knowledge).toBeDefined();
    expect(gateway.rule).toBeDefined();
    expect(gateway.param).toBeDefined();
  });

  it('三库 enabled=true 时装配远端端口，不再走本地 FourLibService', () => {
    const remoteCfg = { enabled: true, endpoint: 'http://127.0.0.1:4310', token: 'sim-token', timeoutMs: 3000, limit: 100 };
    const gateway = createGatewayFromConfig(
      configWith({ ...GATEWAY, knowledge: remoteCfg, rule: remoteCfg, param: remoteCfg }),
      new FourLibService(new MemoryFourLibProvider()),
    );
    expect(gateway.knowledge).toBeInstanceOf(RemoteKnowledgePort);
    expect(gateway.rule).toBeInstanceOf(RemoteRulePort);
    expect(gateway.param).toBeInstanceOf(RemoteParamPort);
  });

  it('compressOptionsFromConfig 映射上下文上限', () => {
    const options = compressOptionsFromConfig(configWith(GATEWAY));
    expect(options).toEqual({
      maxMemory: 20,
      maxKnowledge: 10,
      maxRules: 20,
      maxValueChars: 2000,
    });
  });
});
