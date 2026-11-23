import { describe, expect, it } from 'vitest';
import { EngineError } from '../engine/errors.js';
import type { EngineAdapter } from '../engine/types.js';
import { MockEngineAdapter } from '../engine/mock-adapter.js';
import { buildModelList, pipeChatCompletion, type SseSink } from './openai.js';

function collector(): SseSink & { chunks: string[]; text: () => string; ended: () => boolean } {
  const chunks: string[] = [];
  let ended = false;
  return {
    chunks,
    write(c: string) {
      chunks.push(c);
    },
    end() {
      ended = true;
    },
    text: () => chunks.join(''),
    ended: () => ended,
  };
}

function parseDataLines(raw: string): unknown[] {
  return raw
    .split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice('data: '.length))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload) as unknown);
}

describe('OpenAI 兼容 facade', () => {
  it('模型列表符合 OpenAI /v1/models 结构', () => {
    const list = buildModelList([{ id: 'dsh-default', displayName: 'DSH 默认', contextLength: 32768 }]);
    expect(list.object).toBe('list');
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ id: 'dsh-default', object: 'model', owned_by: 'dsh' });
  });

  it('流式透传：delta 文本拼装正确并以 [DONE] 结束', async () => {
    const adapter = new MockEngineAdapter({ withToolCall: false, tokens: ['你', '好'] });
    const handle = await adapter.openSession({ userId: 'u1' });
    const sink = collector();

    await pipeChatCompletion(adapter, handle, { model: 'dsh-default', messages: [{ role: 'user', content: 'hi' }] }, sink);

    expect(sink.ended()).toBe(true);
    expect(sink.text().trimEnd().endsWith('data: [DONE]')).toBe(true);

    const chunks = parseDataLines(sink.text()) as Array<{
      object: string;
      choices: Array<{ delta: { content?: string; role?: string }; finish_reason: string | null }>;
    }>;
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');

    const assembled = chunks
      .map((c) => c.choices[0]?.delta.content ?? '')
      .join('')
      .trim();
    expect(assembled).toBe('你好');
    expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true);
  });

  it('tool-call 映射为 delta.tool_calls', async () => {
    const adapter = new MockEngineAdapter({ tokens: ['ok'], withToolCall: true });
    const handle = await adapter.openSession({ userId: 'u1' });
    const sink = collector();

    await pipeChatCompletion(adapter, handle, { model: 'dsh-default', messages: [{ role: 'user', content: 'go' }] }, sink);

    const chunks = parseDataLines(sink.text()) as Array<{
      choices: Array<{ delta: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>;
    }>;
    const toolChunk = chunks.find((c) => c.choices[0]?.delta.tool_calls?.length);
    expect(toolChunk).toBeDefined();
    expect(toolChunk?.choices[0]?.delta.tool_calls?.[0]?.function?.name).toBe('file.read');
    expect(toolChunk?.choices[0]?.delta.tool_calls?.[0]?.function?.arguments).toBe('{"path":"/tmp/mock.txt"}');
  });

  it('suppress 模式：不外显 tool_calls，正文完整，finish_reason=stop，[DONE]', async () => {
    const adapter = new MockEngineAdapter({ tokens: ['ok'], withToolCall: true });
    const handle = await adapter.openSession({ userId: 'u1' });
    const sink = collector();

    await pipeChatCompletion(adapter, handle, { model: 'm', messages: [] }, sink, { toolCallMode: 'suppress' });

    const chunks = parseDataLines(sink.text()) as Array<{
      choices: Array<{ delta: { content?: string; tool_calls?: unknown[] }; finish_reason: string | null }>;
    }>;
    expect(chunks.some((c) => c.choices[0]?.delta.tool_calls?.length)).toBe(false);
    const assembled = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('').trim();
    expect(assembled).toBe('ok');
    const reasons = chunks.map((c) => c.choices[0]?.finish_reason).filter((r): r is string => r !== null);
    expect(reasons).not.toContain('tool_calls');
    expect(reasons[reasons.length - 1]).toBe('stop');
    expect(sink.text().trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('suppress + annotate：正文后附一行轻量工具提示，主体仍完整', async () => {
    const adapter = new MockEngineAdapter({ tokens: ['ok'], withToolCall: true, toolName: 'bash' });
    const handle = await adapter.openSession({ userId: 'u1' });
    const sink = collector();

    await pipeChatCompletion(adapter, handle, { model: 'm', messages: [] }, sink, {
      toolCallMode: 'suppress',
      annotateSuppressedTools: true,
    });

    const chunks = parseDataLines(sink.text()) as Array<{
      choices: Array<{ delta: { content?: string; tool_calls?: unknown[] }; finish_reason: string | null }>;
    }>;
    expect(chunks.some((c) => c.choices[0]?.delta.tool_calls?.length)).toBe(false);
    const content = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
    expect(content).toContain('ok');
    expect(content).toContain('bash');
    expect(content).toContain('引擎内部执行工具');
  });

  it('引擎错误转为 SSE error 帧并仍发送 [DONE]', async () => {
    const adapter = new MockEngineAdapter();
    const sink = collector();
    // 未 open 直接 stream，触发 SESSION_CLOSED
    const fakeHandle = {
      sessionId: 'nope',
      engineRef: 'mock://x',
      userId: 'u1',
      status: 'ready' as const,
      createdAt: new Date().toISOString(),
    };

    await pipeChatCompletion(adapter, fakeHandle, { model: 'm', messages: [] }, sink);

    const raw = sink.text();
    expect(raw).toContain('"error"');
    expect(raw).toContain('SESSION_CLOSED');
    expect(raw.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('IMP-3：流内 error 事件后不再补发 stop finish chunk / [DONE]，finally 仍 end', async () => {
    const handle = {
      sessionId: 's-err',
      engineRef: 'mock://x',
      userId: 'u1',
      status: 'ready' as const,
      createdAt: new Date().toISOString(),
    };
    const stub = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return handle;
      },
      async closeSession() {},
      async *streamTurn() {
        yield {
          type: 'error',
          sessionId: handle.sessionId,
          turnId: 't-1',
          code: 'MISSING_CREDENTIAL',
          message: 'no api key',
          retryable: false,
        } as never;
      },
    } as unknown as EngineAdapter;
    const sink = collector();

    await pipeChatCompletion(stub, handle, { model: 'm', messages: [] }, sink);

    const raw = sink.text();
    expect(raw).toContain('"error"');
    expect(raw).toContain('MISSING_CREDENTIAL');
    expect(raw).not.toContain('[DONE]');
    const chunks = parseDataLines(raw) as Array<{ choices?: Array<{ finish_reason?: string | null }> }>;
    const reasons = chunks.map((c) => c.choices?.[0]?.finish_reason).filter((r): r is string => Boolean(r));
    expect(reasons).not.toContain('stop');
    expect(sink.ended()).toBe(true);
  });

  it('客户端断连：abort 后不补发 error 帧 / finish / [DONE]，finally 仍 end', async () => {
    const adapter = new MockEngineAdapter({ delayMs: 30, withToolCall: false, tokens: ['a', 'b', 'c', 'd', 'e'] });
    const handle = await adapter.openSession({ userId: 'u1' });
    const sink = collector();
    const ac = new AbortController();

    const pending = pipeChatCompletion(adapter, handle, { model: 'm', messages: [] }, sink, {
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await pending.catch(() => undefined);

    // 断连发生在流中途：error 帧、收尾 stop chunk、[DONE] 均不补发；finally 仍 end
    expect(sink.text()).not.toContain('"error":');
    expect(sink.text().trimEnd().endsWith('[DONE]')).toBe(false);
    expect(sink.ended()).toBe(true);
  });

  it('排队满额错误携带 code 与 retry_after', async () => {
    const stub = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return { sessionId: 's1', engineRef: 'mock://x', userId: 'u1', status: 'ready' as const, createdAt: new Date().toISOString() };
      },
      async closeSession() {},
      async *streamTurn() {
        yield { type: 'session.opened', sessionId: 's1', engineRef: 'mock://x' } as never;
        throw new EngineError('POOL_QUEUE_FULL', '引擎实例排队已满，请约 30 秒后重试', true, 30);
      },
    } as unknown as EngineAdapter;
    const handle = await stub.openSession({ userId: 'u1' });
    const sink = collector();

    await pipeChatCompletion(stub, handle, { model: 'm', messages: [] }, sink);

    const chunks = parseDataLines(sink.text()) as Array<{ error: { code?: string; retry_after?: number; message?: string } }>;
    const errChunk = chunks.find((c) => c.error);
    expect(errChunk?.error.code).toBe('POOL_QUEUE_FULL');
    expect(errChunk?.error.retry_after).toBe(30);
    expect(errChunk?.error.message).toContain('30');
  });
});
