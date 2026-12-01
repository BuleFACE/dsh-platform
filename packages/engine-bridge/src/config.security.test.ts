import { describe, expect, it } from 'vitest';
import {
  assertSecureBridgeConfig,
  isLoopbackHost,
  loadConfig,
} from './config.js';
import type { BridgeConfig } from './types.js';

function baseConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot: '/workspace',
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_024,
    ...overrides,
  };
}

describe('控制面启动安全校验', () => {
  it('无 token 且未显式允许 insecure local 时拒绝启动', () => {
    expect(() => assertSecureBridgeConfig(baseConfig())).toThrow(/DSH_INTERNAL_TOKEN/);
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ allowInsecureLocal: false })),
    ).toThrow(/DSH_INTERNAL_TOKEN/);
  });

  it('NATS 模式永远不允许无 token，即使显式 insecure local 且 loopback', () => {
    expect(() =>
      assertSecureBridgeConfig(
        baseConfig({
          host: '127.0.0.1',
          allowInsecureLocal: true,
          eventStore: {
            kind: 'nats',
            nats: {
              url: 'nats://nats:4222',
              stream: 'S',
              subjectPrefix: 's',
              headerBucket: 'h',
              timeoutMs: 1_000,
              duplicateWindowMs: 1_000,
              maxReplayEvents: 10,
              leaseTtlMs: 1_000,
              writerId: 'w',
            },
          },
        }),
      ),
    ).toThrow(/DSH_EVENT_STORE=nats/);
  });

  it('insecure local 只允许 loopback host', () => {
    expect(() =>
      assertSecureBridgeConfig(
        baseConfig({ host: '0.0.0.0', allowInsecureLocal: true }),
      ),
    ).toThrow(/loopback/);
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ host: '10.0.0.8', allowInsecureLocal: true })),
    ).toThrow(/loopback/);
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ host: '127.0.0.1', allowInsecureLocal: true })),
    ).not.toThrow();
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ host: '::1', allowInsecureLocal: true })),
    ).not.toThrow();
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ host: 'localhost', allowInsecureLocal: true })),
    ).not.toThrow();
  });

  it('配置 token 后允许任意 host', () => {
    expect(() =>
      assertSecureBridgeConfig(baseConfig({ host: '0.0.0.0', internalToken: 'secret' })),
    ).not.toThrow();
  });

  it('loopback 判断不接受 IPv6 未指定地址或公网地址', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });
});

describe('host / insecure / eventWait 配置解析', () => {
  it('默认监听 loopback、不开启 insecure、event wait 5s', () => {
    const config = loadConfig({});
    expect(config.host).toBe('127.0.0.1');
    expect(config.allowInsecureLocal).toBe(false);
    expect(config.eventWaitMs).toBe(5_000);
  });

  it('显式 host、insecure 与事件等待上限可覆盖', () => {
    const config = loadConfig({
      DSH_BRIDGE_HOST: '0.0.0.0',
      DSH_BRIDGE_ALLOW_INSECURE_LOCAL: '1',
      DSH_BRIDGE_EVENT_WAIT_MS: '2500',
    });
    expect(config.host).toBe('0.0.0.0');
    expect(config.allowInsecureLocal).toBe(true);
    expect(config.eventWaitMs).toBe(2_500);
  });

  it.each(['maybe', 'yes', 'on'])('insecure 开关非法值 %s 直接报错', (value) => {
    expect(() =>
      loadConfig({ DSH_BRIDGE_ALLOW_INSECURE_LOCAL: value }),
    ).toThrow(/DSH_BRIDGE_ALLOW_INSECURE_LOCAL/);
  });

  it.each(['0', 'false', 'OFF'])('insecure 开关 %s 解析为 false', (value) => {
    expect(loadConfig({ DSH_BRIDGE_ALLOW_INSECURE_LOCAL: value }).allowInsecureLocal).toBe(false);
  });

  it('host 含空白或 event wait 非正整数直接报错', () => {
    expect(() => loadConfig({ DSH_BRIDGE_HOST: 'bad host' })).toThrow(/DSH_BRIDGE_HOST/);
    expect(() => loadConfig({ DSH_BRIDGE_EVENT_WAIT_MS: '0' })).toThrow(
      /DSH_BRIDGE_EVENT_WAIT_MS/,
    );
  });
});
