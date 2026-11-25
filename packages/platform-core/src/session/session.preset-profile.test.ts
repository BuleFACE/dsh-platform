import { describe, expect, it } from 'vitest';
import type { EngineAdapter, SessionHandle, TurnRequest } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AuditService } from '../audit/audit.service.js';
import type { FourLibGateway } from '../gateway/ports.js';
import type { MergedEntry } from '../fourlib/fourlib.types.js';
import { SessionBindStore, type SessionBindRecord } from '../mcp/bind.js';
import { SessionService } from './session.service.js';

function makeHandle(sessionId: string): SessionHandle {
  return { sessionId, engineRef: `mock://${sessionId}`, userId: 'u1', status: 'ready', createdAt: new Date().toISOString() };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream) {
    // 消费完整流即可，断言在 captured turn 上做。
  }
}

function makeAdapter(captured: TurnRequest[]): EngineAdapter {
  let seq = 0;
  return {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession(request: { sessionId?: string; userId?: string }) {
      seq += 1;
      const handle = makeHandle(request.sessionId ?? `s-preset-${seq}`);
      return request.userId ? { ...handle, userId: request.userId } : handle;
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
      captured.push(turn);
      yield { type: 'stream.done', sessionId: _handle.sessionId, text: 'ok' };
    },
  } as unknown as EngineAdapter;
}

const auditStub = { record: async () => undefined } as unknown as AuditService;

function bindRecord(tools: string[]): SessionBindRecord {
  return {
    sessionId: 's-preset',
    principal: 'u1',
    plugins: [
      {
        pluginId: 'p-dsh',
        server: 'mcp-hub',
        tokenRef: 'mcp:hub:weknora-key',
        tokenId: 'dt-abc',
        allowedTools: tools,
        lazy: true,
        timeout: 5000,
        boundAt: new Date().toISOString(),
      },
    ],
    patchGeneration: 1,
    boundAt: new Date().toISOString(),
  };
}

describe('SessionService 预设工具白名单收敛（契约 §3）', () => {
  it('tools ["*"] 不收敛：绑定工具原样进入 patch', async () => {
    const captured: TurnRequest[] = [];
    const store = new SessionBindStore();
    store.put(bindRecord(['read', 'search']));
    const service = new SessionService(makeAdapter(captured), auditStub, undefined, undefined, store);
    await service.open({
      userId: 'u1',
      sessionId: 's-preset',
      model: 'dsh-default',
      metadata: { presetId: 'general', presetTools: ['*'] },
    });
    await drain(service.stream('s-preset', { messages: [{ role: 'user', content: 'hi' }] }));
    expect(captured[0]?.patch).toContain('read');
    expect(captured[0]?.patch).toContain('search');
  });

  it('tools [] 收敛为空：不带 patch', async () => {
    const captured: TurnRequest[] = [];
    const store = new SessionBindStore();
    store.put(bindRecord(['read', 'search']));
    const service = new SessionService(makeAdapter(captured), auditStub, undefined, undefined, store);
    await service.open({
      userId: 'u1',
      sessionId: 's-preset',
      model: 'dsh-default',
      metadata: { presetId: 'general', presetTools: [] },
    });
    await drain(service.stream('s-preset', { messages: [{ role: 'user', content: 'hi' }] }));
    expect(captured[0]?.patch).toBeUndefined();
  });

  it('tools 显式清单：仅保留交集工具，越界工具被剔除', async () => {
    const captured: TurnRequest[] = [];
    const store = new SessionBindStore();
    store.put(bindRecord(['read', 'search']));
    const service = new SessionService(makeAdapter(captured), auditStub, undefined, undefined, store);
    await service.open({
      userId: 'u1',
      sessionId: 's-preset',
      model: 'dsh-default',
      metadata: { presetId: 'general', presetTools: ['read'] },
    });
    await drain(service.stream('s-preset', { messages: [{ role: 'user', content: 'hi' }] }));
    expect(captured[0]?.patch).toContain('read');
    expect(captured[0]?.patch).not.toContain('search');
  });
});

describe('SessionService 预设四库作用域过滤', () => {
  const projectEntry: MergedEntry = {
    key: 'kb-project-p1',
    status: 'unique',
    layers: [],
    active: {
      resourceType: 'knowledge',
      scope: 'project',
      scopeId: 'p1',
      key: 'kb-project-p1',
      value: '项目知识内容',
      createdAt: '2026-11-23T10:00:00.000Z',
      updatedAt: '2026-11-23T10:00:00.000Z',
    },
  };
  const userEntry: MergedEntry = {
    key: 'kb-user-u1',
    status: 'unique',
    layers: [],
    active: {
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u1',
      key: 'kb-user-u1',
      value: '用户笔记内容',
      createdAt: '2026-11-23T10:00:00.000Z',
      updatedAt: '2026-11-23T10:00:00.000Z',
    },
  };

  it('fourlibScope 仅 user：project 条目不进入上下文提示', async () => {
    const captured: TurnRequest[] = [];
    const gateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => [projectEntry, userEntry] },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const config = { gateway: { context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 } } } as PlatformConfig;
    const service = new SessionService(makeAdapter(captured), auditStub, config, gateway);
    await service.open({
      userId: 'u1',
      sessionId: 's-preset',
      projectId: 'p1',
      model: 'dsh-default',
      metadata: { presetId: 'general', fourlibScope: ['user'] },
    });
    await drain(service.stream('s-preset', { messages: [{ role: 'user', content: 'hi' }] }));
    const prompt = String(captured[0]?.messages[0]?.content ?? '');
    expect(prompt).toContain('用户笔记内容');
    expect(prompt).not.toContain('项目知识内容');
  });

  it('不带预设：不过滤作用域，project/user 条目均进入上下文（行为与基线一致）', async () => {
    const captured: TurnRequest[] = [];
    const gateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => [projectEntry, userEntry] },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const config = { gateway: { context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 } } } as PlatformConfig;
    const service = new SessionService(makeAdapter(captured), auditStub, config, gateway);
    await service.open({ userId: 'u1', sessionId: 's-preset', projectId: 'p1', model: 'dsh-default' });
    await drain(service.stream('s-preset', { messages: [{ role: 'user', content: 'hi' }] }));
    const prompt = String(captured[0]?.messages[0]?.content ?? '');
    expect(prompt).toContain('项目知识内容');
    expect(prompt).toContain('用户笔记内容');
  });
});

describe('SessionService conversation 映射（按主体归属）', () => {
  it('open 带 conversation_id → 本主体可反查 sessionId；close 后映射摘除', async () => {
    const service = new SessionService(makeAdapter([]), auditStub);
    const handle = await service.open({
      userId: 'user:u1',
      model: 'dsh-default',
      metadata: { conversation_id: 'conv-1' },
    });
    // 裸 id 与 user:<id> 两种写法都能命中本主体
    expect(service.getSessionByConversation('conv-1', 'u1')).toBe(handle.sessionId);
    expect(service.getSessionByConversation('conv-1', 'user:u1')).toBe(handle.sessionId);
    await service.close(handle.sessionId);
    expect(service.getSessionByConversation('conv-1', 'u1')).toBeUndefined();
  });

  it('跨主体反查一律视为无映射（不返回别人的 sid）', async () => {
    const service = new SessionService(makeAdapter([]), auditStub);
    await service.open({
      userId: 'user:u1',
      model: 'dsh-default',
      metadata: { conversation_id: 'conv-1' },
    });
    expect(service.getSessionByConversation('conv-1', 'u2')).toBeUndefined();
    expect(service.getSessionByConversation('conv-1', 'user:u2')).toBeUndefined();
    expect(service.getSessionByConversation('conv-1', '')).toBeUndefined();
  });

  it('listHandlesByPrincipal 按主体归一过滤（裸 id / user:<id> 互认）', async () => {
    const service = new SessionService(makeAdapter([]), auditStub);
    await service.open({ userId: 'user:u1', model: 'dsh-default' });
    await service.open({ userId: 'u2', model: 'dsh-default' });
    expect(service.listHandlesByPrincipal('u1')).toHaveLength(1);
    expect(service.listHandlesByPrincipal('user:u1')).toHaveLength(1);
    expect(service.listHandlesByPrincipal('u2')).toHaveLength(1);
    expect(service.listHandlesByPrincipal('user:u2')).toHaveLength(1);
    expect(service.listHandlesByPrincipal('u3')).toHaveLength(0);
  });
});
