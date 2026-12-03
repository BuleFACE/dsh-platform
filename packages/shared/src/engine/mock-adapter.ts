import { EngineError } from './errors.js';
import type {
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  SessionHandle,
  SessionOpenRequest,
  ToolCallRequest,
  ToolCallResult,
  TurnRequest,
} from './types.js';

export interface MockAdapterOptions {
  /** 每个 token 之间的间隔，0 表示同步吐出（单测用） */
  delayMs?: number;
  /** 是否在首轮触发一次工具调用，用于验证 tool-call 原语 */
  withToolCall?: boolean;
  tokens?: string[];
  toolName?: string;
}

/**
 * 缺省演示 token 序列。**纯 mock 文案**，与引擎运行形态无关（19 批清理项 1）：
 * 原文案含「headless 引擎」字样，易被误读为演示经过了真实引擎进程；此处改为中性表述。
 * headless 在本仓的真实含义是 base 引擎 CLI 的一个运行 profile（`--profile headless`，
 * 由 engine-bridge runner 追加），详见 packages/engine-bridge/src/runner.ts。
 */
const DEFAULT_TOKENS = ['收到', '，', '这是', 'mock', '适配器', '返回', '的', '演示', '文本', '。'];

/**
 * Mock 引擎适配器：不依赖任何外部进程，用于本地 facade 冒烟与单测。
 * 行为与真实 dsh-bridge 适配器保持一致的事件序列：
 * session.opened → stream.delta* → (tool.call/tool.result) → stream.done
 */
export class MockEngineAdapter implements EngineAdapter {
  readonly kind = 'mock';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    toolCall: true,
    cancel: true,
    resume: false,
    multiTurn: true,
  };

  private readonly sessions = new Map<string, SessionHandle>();
  private readonly opts: Required<Omit<MockAdapterOptions, 'tokens' | 'toolName'>> & {
    tokens: string[];
    toolName: string;
  };
  private seq = 0;

  constructor(options: MockAdapterOptions = {}) {
    this.opts = {
      delayMs: options.delayMs ?? 0,
      withToolCall: options.withToolCall ?? true,
      tokens: options.tokens ?? DEFAULT_TOKENS,
      toolName: options.toolName ?? 'file.read',
    };
  }

  async openSession(request: SessionOpenRequest): Promise<SessionHandle> {
    if (!request.userId) {
      throw new EngineError('PROTOCOL_ERROR', 'userId 必填', false);
    }
    // 主体三元组：语义=所有者，不是调用者（B29-I04）。principalType 给了就必须带 principalId。
    if (request.principalType && !request.principalId) {
      throw new EngineError('PROTOCOL_ERROR', 'principalType 已给出时 principalId 不能为空', false);
    }
    const sessionId = request.sessionId ?? `mock-${++this.seq}`;
    const handle: SessionHandle = {
      sessionId,
      engineRef: `mock://engine/${sessionId}`,
      userId: request.userId,
      projectId: request.projectId,
      // 三元组原样搬运：有就带、没有就不带；后续 I05 落绑定/审计、I08 透传桥侧。
      ...(request.principalType !== undefined ? { principalType: request.principalType } : {}),
      ...(request.principalId !== undefined ? { principalId: request.principalId } : {}),
      ...(request.executorId !== undefined ? { executorId: request.executorId } : {}),
      status: 'ready',
      createdAt: new Date().toISOString(),
    };
    this.sessions.set(sessionId, handle);
    return handle;
  }

  async closeSession(handle: SessionHandle, _reason = 'client-request'): Promise<void> {
    if (!this.sessions.has(handle.sessionId)) {
      throw new EngineError('SESSION_NOT_FOUND', `会话 ${handle.sessionId} 不存在`, false);
    }
    this.sessions.delete(handle.sessionId);
  }

  async *streamTurn(
    handle: SessionHandle,
    turn: TurnRequest,
    signal?: AbortSignal,
  ): AsyncIterable<EngineEvent> {
    if (!this.sessions.has(handle.sessionId)) {
      throw new EngineError('SESSION_CLOSED', `会话 ${handle.sessionId} 已关闭`, false);
    }
    const turnId = turn.turnId ?? `turn-${++this.seq}`;
    yield {
      type: 'session.opened',
      sessionId: handle.sessionId,
      engineRef: handle.engineRef,
      at: new Date().toISOString(),
    };

    for (let i = 0; i < this.opts.tokens.length; i += 1) {
      if (this.opts.delayMs > 0) {
        await new Promise((r) => setTimeout(r, this.opts.delayMs));
      }
      if (signal?.aborted) {
        throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
      }
      yield {
        type: 'stream.delta',
        sessionId: handle.sessionId,
        turnId,
        index: i,
        text: this.opts.tokens[i] ?? '',
      };
    }

    if (this.opts.withToolCall) {
      const call: ToolCallRequest = {
        toolCallId: `${turnId}-tool-1`,
        name: this.opts.toolName,
        arguments: { path: '/tmp/mock.txt' },
      };
      yield { type: 'tool.call', sessionId: handle.sessionId, turnId, call };
      const result: ToolCallResult = {
        toolCallId: call.toolCallId,
        name: call.name,
        ok: true,
        content: 'mock tool ok',
        durationMs: 3,
      };
      yield { type: 'tool.result', sessionId: handle.sessionId, turnId, result };
    }

    yield {
      type: 'stream.done',
      sessionId: handle.sessionId,
      turnId,
      text: this.opts.tokens.join(''),
      finishReason: this.opts.withToolCall ? 'tool_calls' : 'stop',
      usage: { promptTokens: 12, completionTokens: this.opts.tokens.length, totalTokens: 12 + this.opts.tokens.length },
    };
  }

  async executeTool(handle: SessionHandle, call: ToolCallRequest): Promise<ToolCallResult> {
    if (!this.sessions.has(handle.sessionId)) {
      throw new EngineError('SESSION_CLOSED', `会话 ${handle.sessionId} 已关闭`, false);
    }
    return {
      toolCallId: call.toolCallId,
      name: call.name,
      ok: true,
      content: `mock tool ${call.name} ok`,
    };
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string; checkedAt: string }> {
    return { ok: true, detail: 'mock', checkedAt: new Date().toISOString() };
  }
}
