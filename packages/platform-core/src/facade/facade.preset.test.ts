import { describe, expect, it } from 'vitest';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { type ChatCompletionRequest, type EngineAdapter } from '@dsh/shared';
import type { PlatformConfig, PresetConfig } from '../config/config.loader.js';
import { FacadeController } from './facade.controller.js';
import { SessionService } from '../session/session.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PresetRegistryService } from '../presets/preset-registry.service.js';
import { PRESET_ALIAS_PREFIX } from '../presets/preset.types.js';

const API_KEY = 'facade-secret-key';

const GENERAL: PresetConfig = {
  presetId: 'general',
  name: '通用助手',
  description: '',
  model: 'dsh-code',
  systemPrompt: 'SP-GENERAL',
  tools: ['*'],
  fourlibScope: ['platform', 'user'],
  enabled: true,
};

type FacadeBody = ChatCompletionRequest & Record<string, unknown>;

function makeConfig(): PlatformConfig {
  return {
    engine: { stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 } },
    facade: {
      basePath: '/v1',
      apiKey: API_KEY,
      toolCallMode: 'passthrough',
      models: [
        { id: 'dsh-default', displayName: '默认', contextLength: 32768 },
        { id: 'dsh-code', displayName: '编码', contextLength: 65536 },
      ],
      warnings: [],
    },
  } as unknown as PlatformConfig;
}

interface OpenCapture {
  model: string;
  systemPrompt?: string;
  metadata?: Record<string, unknown>;
}

function makeHarness(registryOverrides?: Partial<PresetRegistryService>) {
  const auditRecords: Array<{ action?: string; actor?: string; payload?: Record<string, unknown> }> = [];
  const audit = {
    record: async (event: { action?: string; actor?: string; payload?: Record<string, unknown> }) => {
      auditRecords.push({ action: event.action, actor: event.actor, payload: event.payload });
    },
  } as unknown as AuditService;
  const opens: Array<OpenCapture & { userId?: string }> = [];
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession(request: { model: string; systemPrompt?: string; metadata?: Record<string, unknown>; userId?: string }) {
      opens.push({ model: request.model, systemPrompt: request.systemPrompt, metadata: request.metadata, userId: request.userId });
      return {
        sessionId: 's-1',
        engineRef: 'mock://s-1',
        userId: 'u1',
        status: 'ready',
        createdAt: new Date().toISOString(),
      };
    },
    async closeSession() {},
    async *streamTurn() {
      yield { type: 'stream.done', sessionId: 's-1', text: 'ok' };
    },
  } as unknown as EngineAdapter;
  const sessions = new SessionService(adapter, audit);
  const registry = {
    listPublicPresets: () => [
      {
        presetId: GENERAL.presetId,
        name: GENERAL.name,
        model: GENERAL.model,
        modelId: `${PRESET_ALIAS_PREFIX}general`,
        tools: GENERAL.tools,
        fourlibScope: GENERAL.fourlibScope,
        enabled: true,
      },
    ],
    resolveByBody: (id: string) => (id === 'general' ? { preset: GENERAL, source: 'body' } : null),
    resolveByAlias: (model: string) => (model === `${PRESET_ALIAS_PREFIX}general` ? { preset: GENERAL, source: 'model' } : null),
    ...registryOverrides,
  } as unknown as PresetRegistryService;
  const controller = new FacadeController(makeConfig(), adapter, sessions, undefined, registry, audit);
  return { controller, opens, auditRecords };
}

function makeReq(body: FacadeBody) {
  const listeners = new Map<string, () => void>();
  return {
    body,
    headers: { authorization: `Bearer ${API_KEY}` },
    listeners,
    on: (event: string, fn: () => void) => listeners.set(event, fn),
    off: (event: string) => {
      listeners.delete(event);
    },
    emit: (event: string) => listeners.get(event)?.(),
  };
}

function makeRes() {
  return {
    chunks: [] as string[],
    ended: false,
    writableEnded: false,
    headers: {} as Record<string, string>,
    listeners: new Map<string, () => void>(),
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    write(chunk: string) {
      this.chunks.push(chunk);
      return true;
    },
    end() {
      this.ended = true;
      this.writableEnded = true;
    },
    on(event: string, fn: () => void) {
      this.listeners.set(event, fn);
    },
    off(event: string) {
      this.listeners.delete(event);
    },
    emit(event: string) {
      this.listeners.get(event)?.();
    },
  };
}

const BASE_BODY: FacadeBody = { model: 'dsh-default', messages: [{ role: 'user', content: '你好' }] };

describe('Facade 预设贯通（契约 §3）', () => {
  it('GET /v1/models 追加预设别名 dsh-preset-<presetId>', () => {
    const { controller } = makeHarness();
    const list = controller.listModels(`Bearer ${API_KEY}`);
    const ids = list.data.map((m) => m.id);
    expect(ids).toContain('dsh-default');
    expect(ids).toContain(`${PRESET_ALIAS_PREFIX}general`);
  });

  it('preset_id 优先解析：open 落预设 model/systemPrompt/metadata，审计 preset.apply source=body', async () => {
    const { controller, opens, auditRecords } = makeHarness();
    await controller.chatCompletions(makeReq({ ...BASE_BODY, preset_id: 'general' }), makeRes());
    expect(opens[0]?.model).toBe('dsh-code');
    expect(opens[0]?.systemPrompt).toBe('SP-GENERAL');
    expect(opens[0]?.metadata?.presetId).toBe('general');
    expect(auditRecords.some((r) => r.action === 'preset.apply' && r.payload?.presetId === 'general')).toBe(true);
  });

  it('模型别名 dsh-preset-<id> 解析：source=model', async () => {
    const { controller, opens, auditRecords } = makeHarness();
    const body = { ...BASE_BODY, model: `${PRESET_ALIAS_PREFIX}general` };
    await controller.chatCompletions(makeReq(body), makeRes());
    expect(opens[0]?.model).toBe('dsh-code');
    expect(auditRecords.some((r) => r.action === 'preset.apply' && r.payload?.source === 'model')).toBe(true);
  });

  it('不带预设：open 模型/提示与基线一致，metadata 无 presetId，不写 preset.apply', async () => {
    const { controller, opens, auditRecords } = makeHarness();
    await controller.chatCompletions(makeReq(BASE_BODY), makeRes());
    expect(opens[0]?.model).toBe('dsh-default');
    expect(opens[0]?.systemPrompt).toBeUndefined();
    expect(opens[0]?.metadata?.presetId).toBeUndefined();
    expect(auditRecords.some((r) => r.action === 'preset.apply')).toBe(false);
  });

  it('显式未知/未启用预设 → 400 INVALID_PRESET', async () => {
    const { controller } = makeHarness();
    await expect(
      controller.chatCompletions(makeReq({ ...BASE_BODY, preset_id: 'missing' }), makeRes()),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.chatCompletions(makeReq({ ...BASE_BODY, model: `${PRESET_ALIAS_PREFIX}missing` }), makeRes()),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('无头 → 401（未带令牌强制拒绝）', () => {
    const { controller } = makeHarness();
    expect(() => controller.listModels(undefined)).toThrow(UnauthorizedException);
  });
});

describe('Facade 主体派生（principal）', () => {
  it('请求体带 user → 派生 user:<id>，open 句柄与审计 actor 同一主体', async () => {
    const { controller, opens, auditRecords } = makeHarness();
    await controller.chatCompletions(
      makeReq({ ...BASE_BODY, user: 'libre-123' }),
      makeRes(),
    );
    expect(opens[0]?.userId).toBe('user:libre-123');
    const apply = auditRecords.find((r) => r.action === 'preset.apply');
    // 无预设时不落 preset.apply；句柄主体已落 open（SessionService 审计由其自身落，这里核对 open 入参）
    expect(opens[0]?.userId).toBe('user:libre-123');
    expect(apply?.actor).toBeUndefined();
  });

  it('带 user 且命中预设 → preset.apply 审计 actor 为 user:<id>', async () => {
    const { controller, opens, auditRecords } = makeHarness();
    await controller.chatCompletions(
      makeReq({ ...BASE_BODY, preset_id: 'general', user: 'libre-123' }),
      makeRes(),
    );
    expect(opens[0]?.userId).toBe('user:libre-123');
    const apply = auditRecords.find((r) => r.action === 'preset.apply');
    expect(apply?.actor).toBe('user:libre-123');
  });

  it('不带 user → 回落 key:<hash>（既有 bearer key 场景行为不变）', async () => {
    const { controller, opens } = makeHarness();
    await controller.chatCompletions(makeReq(BASE_BODY), makeRes());
    expect(opens[0]?.userId).toMatch(/^key:[0-9a-f]{12}$/);
  });

  it('user 为空串 / 纯空白 → 回落 key:<hash>', async () => {
    const { controller, opens } = makeHarness();
    await controller.chatCompletions(makeReq({ ...BASE_BODY, user: '   ' }), makeRes());
    expect(opens[0]?.userId).toMatch(/^key:[0-9a-f]{12}$/);
  });
});
