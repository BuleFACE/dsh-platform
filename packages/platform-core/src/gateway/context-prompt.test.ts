/**
 * R1-F（B35-I06）：对话者身份注入上下文的判据测试。
 *
 * 覆盖三层：
 * 1. 纯函数 `renderSpeakerPrompt` / `composeSystemPrompt`（文案、降级、空输入）；
 * 2. `renderContextPrompt` 五块渲染回归（既有四库行为不变）；
 * 3. `SessionService.withContext` 装配行为——尤其"gateway 未配置仍注入对话者"这条必须绿。
 *
 * 身份只进 `messages` 文本（H1）：turn 上不得出现身份字段，也不得进 patch / env / 命令行。
 */
import { describe, expect, it } from 'vitest';
import type { EngineAdapter, EngineEvent, SessionHandle, TurnRequest } from '@dsh/shared';
import { AuditService } from '../audit/audit.service.js';
import type { MergedEntry } from '../fourlib/fourlib.types.js';
import type { ContextView } from './context-view.js';
import { composeSystemPrompt, renderContextPrompt, renderSpeakerPrompt } from './context-prompt.js';
import type { FourLibGateway } from './ports.js';
import { SessionService } from '../session/session.service.js';

const MXID = '@alice:example.org';

// ───────────────────────────── 纯函数层 ─────────────────────────────

describe('renderSpeakerPrompt · 对话者身份段（R1-F）', () => {
  it('显示名与 MXID 同时可读，段落标题固定为【对话者】', () => {
    const prompt = renderSpeakerPrompt({ mxid: MXID, displayName: '爱丽丝' });

    expect(prompt).toContain('【对话者】');
    expect(prompt).toContain('- 显示名: 爱丽丝');
    expect(prompt).toContain(`- MXID: ${MXID}`);
  });

  it('显示名缺失 / 空串 / 纯空白 / 与 MXID 相同，均降级为 MXID 且不抛错', () => {
    for (const displayName of [undefined, '', '   ', MXID]) {
      const prompt = renderSpeakerPrompt(displayName === undefined ? { mxid: MXID } : { mxid: MXID, displayName });
      expect(prompt).toContain(`- 显示名: ${MXID}`);
      expect(prompt).toContain(`- MXID: ${MXID}`);
    }
  });

  it('MXID 为空或纯空白时不注入（返回空串，不产生空 system message）', () => {
    expect(renderSpeakerPrompt({ mxid: '' })).toBe('');
    expect(renderSpeakerPrompt({ mxid: '   ' })).toBe('');
  });
});

describe('composeSystemPrompt · 段拼装', () => {
  it('丢弃空段，对话者段在前、四库块在后，空行分隔', () => {
    const speaker = renderSpeakerPrompt({ mxid: MXID, displayName: '爱丽丝' });
    const context = '【平台四库上下文】\n【知识】\n- kb-1: 项目知识';

    expect(composeSystemPrompt('', speaker, '', context)).toBe(`${speaker}\n\n${context}`);
    expect(composeSystemPrompt('', '')).toBe('');
  });
});

describe('renderContextPrompt · 五块渲染回归（既有四库行为不变）', () => {
  it('记忆 / 知识 / 规则 / 参数 / 冲突五块按固定顺序渲染', () => {
    const entry: MergedEntry = {
      key: 'kb-1',
      status: 'conflict',
      layers: [],
      active: {
        resourceType: 'knowledge',
        scope: 'user',
        scopeId: 'u1',
        key: 'kb-1',
        value: '用户版知识',
        createdAt: '2026-11-23T10:00:00.000Z',
        updatedAt: '2026-11-23T10:00:00.000Z',
      },
    };
    const view: ContextView = {
      context: { userId: 'u1' },
      memory: [{ key: 'm-1', value: '记忆值', scope: 'user', scopeId: 'u1', source: 'mnemon' }],
      knowledge: [entry],
      rules: [
        {
          key: 'r-1',
          status: 'unique',
          layers: [],
          active: { ...entry.active, resourceType: 'rule', key: 'r-1', value: '规则值' },
        },
      ],
      params: [{ key: 'theme', value: 'dark', scope: 'user', scopeId: 'u1' }],
      conflicts: [
        {
          key: 'kb-1',
          layers: [
            { scope: 'user', scopeId: 'u1' },
            { scope: 'project', scopeId: 'p1' },
          ],
        },
      ],
    };

    expect(renderContextPrompt(view)).toBe(
      [
        '【平台四库上下文】',
        '【记忆】\n- m-1: 记忆值',
        '【知识】\n- kb-1: 用户版知识',
        '【规则】\n- r-1: 规则值',
        '【参数】\n- theme: dark',
        '【冲突】\n- kb-1: user / project',
      ].join('\n'),
    );
  });

  it('空视图返回空串（不注入空 system）', () => {
    const empty: ContextView = {
      context: {},
      memory: [],
      knowledge: [],
      rules: [],
      params: [],
      conflicts: [],
    };
    expect(renderContextPrompt(empty)).toBe('');
  });
});

// ───────────────────────────── 会话装配层 ─────────────────────────────

interface AuditRecord {
  action: string;
  status: string;
  payload?: Record<string, unknown>;
}

interface RigOptions {
  gateway?: FourLibGateway;
  /** 模拟适配器在句柄上回带的额外字段（如 displayName） */
  handleExtras?: Record<string, unknown>;
}

function rig(options: RigOptions = {}) {
  const captured: TurnRequest[] = [];
  const audits: AuditRecord[] = [];
  const handle = {
    sessionId: 's-speaker',
    engineRef: 'mock://s-speaker',
    userId: MXID,
    status: 'ready',
    createdAt: '2026-12-12T00:00:00.000Z',
    ...(options.handleExtras ?? {}),
  } as unknown as SessionHandle;
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return handle;
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, turn: TurnRequest): AsyncIterable<EngineEvent> {
      captured.push(turn);
      yield { type: 'stream.done', sessionId: handle.sessionId, turnId: 't-1', text: 'ok', finishReason: 'stop' };
    },
  } as unknown as EngineAdapter;
  const audit = {
    record: async (event: { action: string; status: string; payload?: Record<string, unknown> }) => {
      audits.push({ action: event.action, status: event.status, payload: event.payload });
    },
  } as unknown as AuditService;
  const service = new SessionService(adapter, audit, undefined, options.gateway);
  return { service, captured, audits };
}

function knowledgeEntry(value: string): MergedEntry {
  return {
    key: 'kb-project-p1',
    status: 'unique',
    layers: [],
    active: {
      resourceType: 'knowledge',
      scope: 'project',
      scopeId: 'p1',
      key: 'kb-project-p1',
      value,
      createdAt: '2026-11-23T10:00:00.000Z',
      updatedAt: '2026-11-23T10:00:00.000Z',
    },
  };
}

function gatewayWithKnowledge(entries: MergedEntry[]): FourLibGateway {
  return {
    memory: { add: async () => undefined, recall: async () => [] },
    knowledge: { list: async () => entries },
    rule: { list: async () => [] },
    param: { resolve: async () => new Map() },
  } as FourLibGateway;
}

async function streamOnce(service: SessionService, content = '你好'): Promise<void> {
  const handle = await service.open({ userId: MXID, model: 'dsh-default' });
  await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content }] }));
}

describe('SessionService · 对话者身份注入（R1-F）', () => {
  it('gateway 未配置时仍然注入【对话者】：不因可选四库网关而缺失身份', async () => {
    const { service, captured, audits } = rig();
    await streamOnce(service);

    const turn = captured[0];
    expect(turn).toBeDefined();
    expect(turn?.messages[0]?.role).toBe('system');
    const system = String(turn?.messages[0]?.content);
    expect(system).toContain('【对话者】');
    expect(system).toContain(MXID);
    // 无四库网关 → 没有四库块，但对话照常往下走
    expect(system).not.toContain('【平台四库上下文】');
    expect(turn?.messages).toHaveLength(2);
    expect(turn?.messages[1]).toMatchObject({ role: 'user', content: '你好' });
    // 无 gateway 时不落 gateway.context 审计（既有口径不变）
    expect(audits.find((a) => a.action === 'gateway.context')).toBeUndefined();
  });

  it('配置 gateway 时对话者与四库合成为同一条 system message，四库注入行为不变', async () => {
    const { service, captured, audits } = rig({ gateway: gatewayWithKnowledge([knowledgeEntry('项目知识')]) });
    await streamOnce(service);

    const system = String(captured[0]?.messages[0]?.content);
    expect(captured[0]?.messages[0]?.role).toBe('system');
    expect(system).toContain('【对话者】');
    expect(system).toContain(MXID);
    expect(system).toContain('【平台四库上下文】');
    expect(system).toContain('kb-project-p1');
    expect(system).toContain('项目知识');
    // 对话者段在前，四库块在后
    expect(system.indexOf('【对话者】')).toBeLessThan(system.indexOf('【平台四库上下文】'));

    const contextAudit = audits.find((a) => a.action === 'gateway.context');
    expect(contextAudit?.status).toBe('success');
    expect(contextAudit?.payload?.knowledge).toBe(1);
  });

  it('四库检索失败不阻断对话，且仍保留【对话者】身份', async () => {
    const failingGateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => Promise.reject(new Error('FOURLIB_UNAUTHORIZED')) },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const { service, captured, audits } = rig({ gateway: failingGateway });
    await streamOnce(service);

    const system = String(captured[0]?.messages[0]?.content);
    expect(system).toContain('【对话者】');
    expect(system).toContain(MXID);
    expect(system).not.toContain('【平台四库上下文】');
    expect(audits.find((a) => a.action === 'gateway.context')?.status).toBe('failure');
  });

  it('显示名缺失时降级为 MXID，不阻断对话', async () => {
    const { service, captured } = rig({ gateway: gatewayWithKnowledge([]) });
    await streamOnce(service);

    const system = String(captured[0]?.messages[0]?.content);
    expect(system).toContain(`- 显示名: ${MXID}`);
    expect(system).toContain(`- MXID: ${MXID}`);
  });

  it('句柄回带显示名时，显示名与 MXID 都进入 system 文本', async () => {
    const { service, captured } = rig({ handleExtras: { displayName: '爱丽丝' } });
    await streamOnce(service);

    const system = String(captured[0]?.messages[0]?.content);
    expect(system).toContain('- 显示名: 爱丽丝');
    expect(system).toContain(`- MXID: ${MXID}`);
  });

  it('H1：身份只进 messages 文本，不进 turn 其它字段 / patch', async () => {
    const { service, captured } = rig({ gateway: gatewayWithKnowledge([knowledgeEntry('项目知识')]) });
    await streamOnce(service);

    const turn = captured[0] as TurnRequest;
    // turn 顶层只有 messages（未合成 patch 时不带 patch），不得冒出 userId / mxid / org 等字段
    for (const key of Object.keys(turn)) {
      expect(['messages', 'patch', 'turnId', 'tools', 'maxTokens', 'temperature']).toContain(key);
      expect(key).not.toBe('userId');
      expect(key).not.toBe('mxid');
      expect(key).not.toBe('orgId');
    }
    expect(turn.patch).toBeUndefined();
    // 身份仅出现在 messages 文本里
    expect(JSON.stringify(turn.messages)).toContain(MXID);
    expect(JSON.stringify({ ...turn, messages: [] })).not.toContain(MXID);
  });
});
