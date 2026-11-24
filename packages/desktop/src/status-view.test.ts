import { describe, expect, it } from 'vitest';
import { buildStatus, decideView, type ViewInput } from './status-view.js';
import type { HealthzResult } from './health.js';

function health(over: Partial<HealthzResult>): HealthzResult {
  return { reachable: false, status: null, rawBody: '', json: null, error: null, ...over };
}

const READY: HealthzResult = {
  reachable: true,
  status: 200,
  rawBody: '{"ok":true,"adapter":"dsh-bridge","engine":{"ok":false}}',
  json: { ok: true, adapter: 'dsh-bridge', engine: { ok: false } },
  error: null,
};

function input(over: Partial<ViewInput>): ViewInput {
  return {
    health: health({}),
    source: 'unknown',
    timedOut: false,
    autoStartCore: false,
    ownedPids: [],
    elapsedMs: 0,
    ...over,
  };
}

describe('decideView 归属与四态判定', () => {
  it('外部实例已就绪：external 态，禁止停止', () => {
    const view = decideView(input({ health: READY, source: 'external' }));
    expect(view.phase).toBe('external');
    expect(view.stopAllowed).toBe(false);
    expect(view.message).toContain('外部');
  });

  it('自管实例已就绪：ready 态，允许停止', () => {
    const view = decideView(input({ health: READY, source: 'owned', ownedPids: [12345] }));
    expect(view.phase).toBe('ready');
    expect(view.stopAllowed).toBe(true);
  });

  it('自管实例未就绪且未超时：waiting，允许停止', () => {
    const view = decideView(input({ health: health({ reachable: false, error: 'ECONNREFUSED' }), source: 'owned' }));
    expect(view.phase).toBe('waiting');
    expect(view.stopAllowed).toBe(true);
  });

  it('外部实例暂不可达：waiting，禁止停止', () => {
    const view = decideView(input({ health: health({ reachable: false }), source: 'external' }));
    expect(view.phase).toBe('waiting');
    expect(view.stopAllowed).toBe(false);
  });

  it('自拉模式超时：error 文案提示启动超时', () => {
    const view = decideView(
      input({ health: health({ reachable: false, error: 'ECONNREFUSED' }), source: 'none', timedOut: true, autoStartCore: true }),
    );
    expect(view.phase).toBe('error');
    expect(view.message).toContain('超时');
  });

  it('未配置自拉且超时：error 文案提示未配置启动命令', () => {
    const view = decideView(
      input({ health: health({ reachable: false }), source: 'none', timedOut: true, autoStartCore: false }),
    );
    expect(view.phase).toBe('error');
    expect(view.message).toContain('未配置');
  });

  it('可达但顶层 ok=false 且超时：error 文案说明未就绪', () => {
    const view = decideView(
      input({ health: health({ reachable: true, status: 500, json: { ok: false } }), source: 'owned', timedOut: true }),
    );
    expect(view.phase).toBe('error');
    expect(view.message).toContain('未就绪');
  });
});

describe('buildStatus 报文组装', () => {
  it('带入来源、停止许可、适配器与 healthz 原文', () => {
    const status = buildStatus(
      input({ health: READY, source: 'external', ownedPids: [] }),
      'http://127.0.0.1:3080',
      'http://127.0.0.1:3100',
    );
    expect(status.phase).toBe('external');
    expect(status.stopAllowed).toBe(false);
    expect(status.adapter).toBe('dsh-bridge');
    expect(status.healthzRaw).toBe(READY.rawBody);
    expect(status.portalUrl).toBe('http://127.0.0.1:3080');
  });
});
