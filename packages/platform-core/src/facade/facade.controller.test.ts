import { describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import { MockEngineAdapter, EngineError, type ChatCompletionRequest, type EngineAdapter, type SessionOpenRequest } from '@dsh/shared';
import {
  FacadeController,
  type FacadeAgentQuery,
  type FacadeOrgQuery,
  type FacadePresetQuery,
} from './facade.controller.js';
import { SessionService } from '../session/session.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { OrgConfig } from '../org/org-config.repository.js';
import type { Preset } from '../org/preset.repository.js';

const API_KEY = 'facade-secret-key';

function makeConfig(): PlatformConfig {
  return {
    app: { env: 'local', name: 'dsh-platform' },
    server: { host: '127.0.0.1', port: 3100, basePath: '' },
    logging: { level: 'info' },
    engine: {
      adapter: 'mock',
      resolver: 'static',
      baseUrl: 'http://127.0.0.1:8100',
      schedulerUrl: 'http://127.0.0.1:8200',
      schedulerToken: '',
      timeoutMs: 30000,
      stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 },
      session: { reusePolicy: 'warm-pool' },
      workspaceRoot: '/workspace',
      paths: { openSession: '/v1/sessions', stream: '/v1/sessions/:id/turns', closeSession: '/v1/sessions/:id' },
    },
    facade: {
      basePath: '/v1',
      apiKey: API_KEY,
      toolCallMode: 'passthrough',
      models: [{ id: 'dsh-default', displayName: 'DSH 默认', contextLength: 32768 }],
      warnings: [],
    },
    scheduler: {
      warmPool: { min: 0, max: 8, size: 8 },
      sessionPod: { idleTtlSeconds: 900, maxSessionsPerUser: 4, globalMaxSessions: 8, queueMax: 8 },
    },
    storage: { mongo: { uri: 'mongodb://127.0.0.1:27017/dsh', dbName: 'dsh' } },
    audit: {
      pg: { enabled: false, url: 'postgres://127.0.0.1:5432/dsh', poolMax: 5 },
      ingestToken: '',
      adminToken: '',
      allowNoAuth: false,
      warnings: [],
    },
    c7: { orgId: 'org_demo' },
  } as unknown as PlatformConfig;
}

function makeController(adapter: EngineAdapter) {
  const records: Array<{ status: string; payload?: Record<string, unknown> }> = [];
  const audit = {
    record: async (event: { status: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, payload: event.payload });
    },
  } as unknown as AuditService;
  const sessions = new SessionService(adapter, audit);
  const controller = new FacadeController(makeConfig(), adapter, sessions);
  return { controller, sessions, records };
}

interface ResStub {
  chunks: string[];
  ended: boolean;
  writableEnded: boolean;
  headers: Record<string, string>;
  listeners: Map<string, () => void>;
  setHeader(name: string, value: string): void;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close' | 'finish', fn: () => void): void;
  off(event: 'close' | 'finish', fn: () => void): void;
  emit(event: 'close' | 'finish'): void;
}

function makeRes(): ResStub {
  return {
    chunks: [],
    ended: false,
    writableEnded: false,
    headers: {},
    listeners: new Map(),
    setHeader(name, value) {
      this.headers[name] = value;
    },
    write(chunk) {
      this.chunks.push(chunk);
      return true;
    },
    end() {
      this.ended = true;
      this.writableEnded = true;
    },
    on(event, fn) {
      this.listeners.set(event, fn);
    },
    off(event) {
      this.listeners.delete(event);
    },
    emit(event) {
      this.listeners.get(event)?.();
    },
  };
}

interface ReqStub {
  body: ChatCompletionRequest;
  headers: Record<string, string | undefined>;
  listeners: Map<string, () => void>;
  on(event: 'close' | 'aborted', fn: () => void): void;
  off(event: 'close' | 'aborted', fn: () => void): void;
  emit(event: 'close' | 'aborted'): void;
}

function makeReq(body: ChatCompletionRequest, headers: Record<string, string | undefined>): ReqStub {
  const listeners = new Map<string, () => void>();
  return {
    body,
    headers,
    listeners,
    on(event, fn) {
      listeners.set(event, fn);
    },
    off(event) {
      listeners.delete(event);
    },
    emit(event) {
      listeners.get(event)?.();
    },
  };
}

const BODY: ChatCompletionRequest = {
  model: 'dsh-default',
  messages: [{ role: 'user', content: '你好' }],
};

describe('FacadeController Bearer 鉴权（I-11）', () => {
  it('无头 → models 401', () => {
    const { controller } = makeController(new MockEngineAdapter());
    expect(() => controller.listModels(undefined)).toThrow(UnauthorizedException);
  });

  it('错误 key → 401', () => {
    const { controller } = makeController(new MockEngineAdapter());
    expect(() => controller.listModels(`Bearer wrong-key`)).toThrow(UnauthorizedException);
  });

  it('格式错误（Basic scheme / 缺 token / 多段）→ 401', () => {
    const { controller } = makeController(new MockEngineAdapter());
    expect(() => controller.listModels(`Basic ${API_KEY}`)).toThrow(UnauthorizedException);
    expect(() => controller.listModels(`Bearer`)).toThrow(UnauthorizedException);
    expect(() => controller.listModels(`Bearer ${API_KEY} extra`)).toThrow(UnauthorizedException);
  });

  it('scheme 大小写不敏感：bearer 小写也能通过', () => {
    const { controller } = makeController(new MockEngineAdapter());
    const list = controller.listModels(`bearer ${API_KEY}`);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]?.id).toBe('dsh-default');
  });

  it('正确 key：chat/completions 走通 SSE，含 delta 与 [DONE]', async () => {
    const adapter = new MockEngineAdapter({ tokens: ['你', '好'] });
    const { controller } = makeController(adapter);
    const req = makeReq(BODY, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    const raw = res.chunks.join('');
    expect(raw).toContain('chat.completion.chunk');
    expect(raw.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(res.ended).toBe(true);
  });

  it('chat/completions 无头 → 401，不写 SSE 头', async () => {
    const { controller } = makeController(new MockEngineAdapter());
    const req = makeReq(BODY, {});
    const res = makeRes();
    await expect(controller.chatCompletions(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.chunks).toHaveLength(0);
    expect(res.ended).toBe(false);
  });
});

describe('FacadeController 断连中止（I-12）', () => {
  it('客户端断连（res close 且未写完）：中止引擎流，不补发 error 帧 / [DONE]，listener 被解绑', async () => {
    const adapter = new MockEngineAdapter({ delayMs: 15, tokens: ['a', 'b', 'c', 'd'] });
    const { controller } = makeController(adapter);
    const req = makeReq(BODY, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    const pending = controller.chatCompletions(req, res);
    // 等待首批 delta 出站后模拟客户端断连：响应 close 且 writableEnded=false
    await new Promise((r) => setTimeout(r, 30));
    res.writableEnded = false;
    res.emit('close');
    await pending;

    const raw = res.chunks.join('');
    expect(raw).not.toContain('"error"');
    expect(raw.trimEnd().endsWith('[DONE]')).toBe(false);
    // finally 已解绑 close/aborted 监听
    expect(req.listeners.size).toBe(0);
    expect(res.listeners.size).toBe(0);
    expect(res.ended).toBe(true);
  });

  it('BLK-2：body.user 被忽略，句柄/审计 principal 为服务端派生的 key:<hash12>', async () => {
    const crypto = await import('node:crypto');
    class CapturingAdapter extends MockEngineAdapter {
      opened: string[] = [];
      override async openSession(request: { userId: string }) {
        this.opened.push(request.userId);
        return super.openSession(request);
      }
    }
    const adapter = new CapturingAdapter({ tokens: ['好'], withToolCall: false });
    const { controller } = makeController(adapter);
    const body: ChatCompletionRequest = { ...BODY, user: 'forged-u-123' };
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    const expectedHash = crypto.createHash('sha256').update(API_KEY).digest('hex').slice(0, 12);
    expect(adapter.opened).not.toContain('forged-u-123');
    expect(adapter.opened).toEqual([`key:${expectedHash}`]);
  });
});

describe('FacadeController 收尾关闭失败（CR-001）', () => {
  it('桥 close 抛错：门面不静默吞掉——落 session.close failure 审计，不向 SSE 补写错误帧，控制器不抛', async () => {
    class FailingCloseAdapter extends MockEngineAdapter {
      override async closeSession() {
        throw new EngineError('ENGINE_UNAVAILABLE', '桥关闭返回 500', true);
      }
    }
    const records: Array<{ action: string; status: string; payload?: Record<string, unknown> }> = [];
    const audit = {
      record: async (event: { action: string; status: string; payload?: Record<string, unknown> }) => {
        records.push({ action: event.action, status: event.status, payload: event.payload });
      },
    } as unknown as AuditService;
    const adapter = new FailingCloseAdapter({ tokens: ['好'] });
    const sessions = new SessionService(adapter, audit);
    const controller = new FacadeController(makeConfig(), adapter, sessions);

    const req = makeReq(BODY, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    // 收尾失败不向上抛出、不阻断已结束的响应
    await expect(controller.chatCompletions(req, res)).resolves.toBeUndefined();

    const closeFailure = records.find((r) => r.action === 'session.close' && r.status === 'failure');
    expect(closeFailure).toBeDefined();
    // 出站流不携带底层关闭异常原文
    expect(res.chunks.join('')).not.toContain('ENGINE_UNAVAILABLE');
    expect(res.ended).toBe(true);
  });
});

describe('FacadeController I05 预设随会话打开下发', () => {
  class OpenCapturingAdapter extends MockEngineAdapter {
    opened: SessionOpenRequest[] = [];
    override async openSession(request: SessionOpenRequest) {
      this.opened.push(request);
      return super.openSession(request);
    }
  }

  function makePreset(presetId = 'ps_demo'): Preset {
    return {
      presetId,
      name: '演示预设',
      orgId: null,
      version: 1,
      manifest: {
        systemPrompt: '你是演示助手',
        model: 'qwen3-flash-next',
        mcp: [{ server: 'http://127.0.0.1:8300/mcp', tools: ['demo_tool'] }],
      },
      status: 'published',
      publishedAt: '2026-12-05T00:00:00.000Z',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
  }

  function makeOrg(): OrgConfig {
    return {
      orgId: 'org_demo',
      name: '演示组织',
      parentOrgId: null,
      responsibilities: '负责演示',
      members: [],
      subscriptions: [],
      schedules: [],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
  }

  function makeAudit(): AuditService {
    return { record: async () => undefined } as unknown as AuditService;
  }

  function makeSubject(
    adapter: OpenCapturingAdapter,
    presetQuery?: FacadePresetQuery,
    orgQuery?: FacadeOrgQuery,
    agentQuery?: FacadeAgentQuery,
  ): FacadeController {
    return new FacadeController(
      makeConfig(),
      adapter,
      new SessionService(adapter, makeAudit()),
      undefined,
      undefined,
      presetQuery,
      orgQuery,
      agentQuery,
    );
  }

  it('有预设：合成的 systemPrompt/model/plugins 随会话打开请求下发', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const preset = makePreset();
    const controller = makeSubject(adapter, { get: async () => preset }, { get: async () => makeOrg() });
    const body = { ...BODY, metadata: { agentPreset: preset.presetId } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    expect(adapter.opened).toHaveLength(1);
    const open = adapter.opened[0]!;
    // 合成模型覆盖请求体模型
    expect(open.model).toBe('qwen3-flash-next');
    // systemPrompt = 预设人格段 + 组织段
    expect(open.systemPrompt).toContain('你是演示助手');
    expect(open.systemPrompt).toContain('演示组织');
    // 插件（合成 mcp[]）与审计元信息随 metadata 下发
    expect(open.metadata?.agentPreset).toBe(preset.presetId);
    expect(open.metadata?.plugins).toEqual([
      expect.objectContaining({ server: 'http://127.0.0.1:8300/mcp', tools: ['demo_tool'] }),
    ]);
    expect(open.metadata?.presetMeta).toMatchObject({ presetId: preset.presetId, presetVersion: 1 });
    expect(res.ended).toBe(true);
  });

  it('无预设：open 请求与基线逐字一致（不挂 systemPrompt/plugins，model 取 body.model）', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const controller = makeSubject(adapter);
    const req = makeReq(BODY, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    expect(adapter.opened).toHaveLength(1);
    const open = adapter.opened[0]!;
    expect(open.model).toBe(BODY.model);
    expect(open.systemPrompt).toBeUndefined();
    expect(open.metadata).toBeUndefined();
  });

  it('预设不存在：按无预设降级，open 请求不挂合成结果，对话不中断', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const controller = makeSubject(
      adapter,
      { get: async () => null },
      { get: async () => makeOrg() },
    );
    const body = { ...BODY, metadata: { agentPreset: 'ps_missing' } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    expect(adapter.opened).toHaveLength(1);
    const open = adapter.opened[0]!;
    expect(open.model).toBe(BODY.model);
    expect(open.systemPrompt).toBeUndefined();
    expect(open.metadata).toBeUndefined();
    expect(res.ended).toBe(true);
  });

  it('agentPreset 为空串 / 非字符串：视为未传，按基线处理', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const preset = makePreset();
    const controller = makeSubject(adapter, { get: async () => preset }, { get: async () => makeOrg() });
    const body = { ...BODY, metadata: { agentPreset: '   ' } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    const open = adapter.opened[0]!;
    expect(open.model).toBe(BODY.model);
    expect(open.systemPrompt).toBeUndefined();
    expect(open.metadata).toBeUndefined();
  });

  it('B30-I24：agentId 绑定预设 → 门面解析成 presetId，open 下传解析后的 presetId', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const preset = makePreset();
    const agentCalls: string[] = [];
    const agentQuery: FacadeAgentQuery = {
      getAgentPreset: async (agentId) => {
        agentCalls.push(agentId);
        return { presetId: preset.presetId };
      },
    };
    const controller = makeSubject(
      adapter,
      { get: async () => preset },
      { get: async () => makeOrg() },
      agentQuery,
    );
    const body = { ...BODY, metadata: { agentPreset: 'agt_01J9DEMO' } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    expect(agentCalls).toEqual(['agt_01J9DEMO']);
    const open = adapter.opened[0]!;
    // 下传桥的必须是解析后的 presetId，不能把 agt_ agentId 透下去
    expect(open.metadata?.agentPreset).toBe(preset.presetId);
    expect(open.metadata?.agentPreset).not.toMatch(/^agt_/);
    expect(open.systemPrompt).toContain('你是演示助手');
    expect(res.ended).toBe(true);
  });

  it('B30-I24 判据 5：两个不同绑定的 agent 各开一轮 → 下传桥两个不同的 presetId', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const binding = new Map<string, string>([
      ['agt_01J9AAAA', 'ps_A'],
      ['agt_01J9BBBB', 'ps_B'],
    ]);
    const agentQuery: FacadeAgentQuery = {
      getAgentPreset: async (agentId) => ({ presetId: binding.get(agentId) ?? null }),
    };
    const controller = makeSubject(
      adapter,
      { get: async (presetId) => makePreset(presetId) },
      { get: async () => makeOrg() },
      agentQuery,
    );

    const bodyA = { ...BODY, metadata: { agentPreset: 'agt_01J9AAAA' } } as ChatCompletionRequest;
    await controller.chatCompletions(makeReq(bodyA, { authorization: `Bearer ${API_KEY}` }), makeRes());
    const bodyB = { ...BODY, metadata: { agentPreset: 'agt_01J9BBBB' } } as ChatCompletionRequest;
    await controller.chatCompletions(makeReq(bodyB, { authorization: `Bearer ${API_KEY}` }), makeRes());

    expect(adapter.opened).toHaveLength(2);
    const first = adapter.opened[0]!.metadata?.agentPreset;
    const second = adapter.opened[1]!.metadata?.agentPreset;
    // 两条都已是 presetId（ps_ 开头、不带 agt_），且两绑定得到两个不同值
    expect(first).toBe('ps_A');
    expect(second).toBe('ps_B');
    expect(first).not.toBe(second);
    expect(first).not.toMatch(/^agt_/);
    expect(second).not.toMatch(/^agt_/);
  });

  it('B30-I24：agentId 不存在 / 未绑定 → 按无预设降级，open 不挂合成元信息', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const agentQuery: FacadeAgentQuery = {
      getAgentPreset: async () => null,
    };
    const controller = makeSubject(adapter, undefined, undefined, agentQuery);
    const body = { ...BODY, metadata: { agentPreset: 'agt_missing' } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    const open = adapter.opened[0]!;
    expect(open.model).toBe(BODY.model);
    expect(open.systemPrompt).toBeUndefined();
    expect(open.metadata).toBeUndefined();
    expect(res.ended).toBe(true);
  });

  it('B30-I24：非 agt_ 前缀的值按 presetId 原样透传，不查 agent 绑定', async () => {
    const adapter = new OpenCapturingAdapter({ tokens: ['好'] });
    const preset = makePreset();
    const agentCalls: string[] = [];
    const agentQuery: FacadeAgentQuery = {
      getAgentPreset: async (agentId) => {
        agentCalls.push(agentId);
        return null;
      },
    };
    const controller = makeSubject(
      adapter,
      { get: async () => preset },
      { get: async () => makeOrg() },
      agentQuery,
    );
    const body = { ...BODY, metadata: { agentPreset: 'ps_direct' } } as ChatCompletionRequest;
    const req = makeReq(body, { authorization: `Bearer ${API_KEY}` });
    const res = makeRes();

    await controller.chatCompletions(req, res);

    expect(agentCalls).toHaveLength(0);
    const open = adapter.opened[0]!;
    expect(open.metadata?.agentPreset).toBe('ps_direct');
    expect(res.ended).toBe(true);
  });
});
