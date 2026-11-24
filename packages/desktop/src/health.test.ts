import { describe, expect, it } from 'vitest';
import { extractAdapter, isCoreReady, type HealthzResult } from './health.js';

function result(over: Partial<HealthzResult>): HealthzResult {
  return { reachable: false, status: null, rawBody: '', json: null, error: null, ...over };
}

/** 本机实测空闲态原文：adapter=dsh-bridge，engine.ok=false（未配置 engine.baseUrl） */
const IDLE_BRIDGE_BODY =
  '{"ok":true,"service":"dsh-platform","env":"local","adapter":"dsh-bridge",' +
  '"engine":{"ok":false,"detail":"未配置 engine.baseUrl"}}';

describe('healthz 就绪判定', () => {
  it('顶层 ok=true 即就绪；空闲态 engine.ok=false 属正常语义，不影响判定', () => {
    const ready = result({
      reachable: true,
      status: 200,
      json: { ok: true, service: 'dsh-platform', adapter: 'dsh-bridge', engine: { ok: false } },
    });
    expect(isCoreReady(ready)).toBe(true);
  });

  it('本机实测空闲态原文（adapter=dsh-bridge + engine.ok=false）判为就绪', () => {
    const ready = result({ reachable: true, status: 200, rawBody: IDLE_BRIDGE_BODY, json: {
      ok: true, service: 'dsh-platform', env: 'local', adapter: 'dsh-bridge',
      engine: { ok: false, detail: '未配置 engine.baseUrl' },
    } });
    expect(isCoreReady(ready)).toBe(true);
    expect(extractAdapter(ready.json)).toBe('dsh-bridge');
  });

  it('不可达不算就绪', () => {
    expect(isCoreReady(result({ reachable: false, error: 'connect ECONNREFUSED' }))).toBe(false);
  });

  it('非 JSON 响应不算就绪', () => {
    expect(isCoreReady(result({ reachable: true, status: 200, rawBody: '<html>' }))).toBe(false);
  });

  it('顶层 ok=false 不算就绪', () => {
    expect(isCoreReady(result({ reachable: true, status: 200, json: { ok: false } }))).toBe(false);
  });

  it('extractAdapter 缺失/非字符串返回空串', () => {
    expect(extractAdapter(null)).toBe('');
    expect(extractAdapter({ adapter: 42 })).toBe('');
  });
});
