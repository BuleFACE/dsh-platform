import { describe, expect, it } from 'vitest';
import type { EngineAdapter, EngineHealth, SessionHandle } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import { HealthController } from './health.controller.js';
import type { SessionService } from '../session/session.service.js';

function makeConfig(): PlatformConfig {
  return {
    app: { env: 'local', name: 'dsh-platform' },
  } as unknown as PlatformConfig;
}

function makeAdapter(health: EngineHealth): EngineAdapter {
  return {
    kind: 'stub',
    capabilities: { streaming: true, toolCall: true, cancel: false, resume: true, multiTurn: true },
    async openSession() {
      return {} as SessionHandle;
    },
    async closeSession() {},
    async *streamTurn() {
      yield { type: 'stream.done', sessionId: 'x', text: 'x' };
    },
    async healthCheck() {
      return health;
    },
  } as unknown as EngineAdapter;
}

function makeSessions(handles: SessionHandle[]): SessionService {
  return { listHandles: () => handles } as unknown as SessionService;
}

describe('HealthController CR-004 详情噪声收口', () => {
  it('无活动会话：不探死地址，engine.detail 为 no-active-session', async () => {
    const controller = new HealthController(makeConfig(), makeAdapter({ ok: true, detail: 'mock', checkedAt: '' }), makeSessions([]));
    const body = await controller.health();
    expect(body.engine.detail).toBe('no-active-session');
    expect(body.engine.ok).toBe(true);
  });

  it('适配器回传底层 TypeError 原文 → 归一为 unreachable，不外露原文', async () => {
    const adapter = makeAdapter({ ok: false, detail: 'TypeError: fetch failed', checkedAt: '' });
    const controller = new HealthController(makeConfig(), adapter, makeSessions([
      { sessionId: 's1', engineRef: 'mock://s1', userId: 'u1', status: 'ready', createdAt: '' },
    ]));
    const body = await controller.health();
    expect(body.engine.detail).toBe('unreachable');
    expect(JSON.stringify(body)).not.toContain('fetch failed');
  });

  it('有活动会话：适配器正常探活结果原样保留', async () => {
    const adapter = makeAdapter({ ok: true, detail: 'bridge', checkedAt: '' });
    const controller = new HealthController(makeConfig(), adapter, makeSessions([
      { sessionId: 's1', engineRef: 'mock://s1', userId: 'u1', status: 'ready', createdAt: '' },
    ]));
    const body = await controller.health();
    expect(body.engine.detail).toBe('bridge');
  });
});
