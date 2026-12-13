/**
 * 判据 3：四库取数失败 → 降级（保留上一份快照或空串）+ 降级记录，**不抛、不阻断**。
 *
 * 覆盖：端点未配置 / 超时 / 传输错 / 非 2xx / 形状非法 / 来源自身抛错 / 宿主缺服务。
 */
import { describe, expect, it } from 'vitest';
import { apply, type FourlibApplyDeps } from '../src/index.js';
import { createLogger } from '../src/log.js';
import { SnapshotStore } from '../src/snapshot.js';
import { createHttpViewSource, type ViewResult } from '../src/source.js';
import { capturingLogger, makeHost, makeNext, manualTimers, sampleView, scriptedSource } from './helpers.js';

const AGENT = { id: 'agent-1' };

function setup(config: Parameters<typeof apply>[1], deps: FourlibApplyDeps = {}) {
  const { host, entries, handlers } = makeHost();
  const store = new SnapshotStore({ now: () => 0 });
  const logger = capturingLogger();
  apply(host, config, { store, logger, ...deps });
  const handler = handlers['agent/pre-step']?.[0];
  return { host, entries, handlers, store, logger, handler };
}

function textOf(entries: ReturnType<typeof makeHost>['entries']): string {
  const entry = entries[0] as { text: (ctx?: unknown) => string } | undefined;
  if (entry === undefined) throw new Error('context 条目未注册');
  return entry.text(AGENT);
}

describe('失败降级：不抛异常、不阻断 turn、留记录', () => {
  const failures: Array<{ reason: string; result: ViewResult }> = [
    { reason: 'timeout', result: { ok: false, reason: 'timeout', detail: '800ms' } },
    { reason: 'transport_error', result: { ok: false, reason: 'transport_error', detail: 'TypeError' } },
    { reason: 'http_error', result: { ok: false, reason: 'http_error', detail: '503' } },
    { reason: 'shape_invalid', result: { ok: false, reason: 'shape_invalid', detail: 'no_known_block' } },
  ];

  for (const failure of failures) {
    it(`${failure.reason}：首轮注入空串、开后仍放行、记录原因`, async () => {
      const { entries, logger, handler } = setup(
        { viewUrl: 'http://platform.test/v1/fourlib/context', token: 't' },
        { source: scriptedSource([failure.result]) },
      );
      expect(handler).toBeDefined();

      const decision = await handler?.({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext({ kind: 'enter' }));
      expect(decision).toEqual({ kind: 'enter' });
      expect(textOf(entries)).toBe('');
      expect(logger.records.map((record) => record.reason)).toContain(failure.reason);
    });
  }

  it('失败保留上一份快照（首轮成功后第二轮超时，仍注入第一轮内容）', async () => {
    const { entries, logger, handler } = setup(
      { viewUrl: 'http://platform.test/v1/fourlib/context', token: 't' },
      {
        source: scriptedSource([
          { ok: true, view: sampleView() },
          { ok: false, reason: 'timeout', detail: '800ms' },
        ]),
      },
    );

    await handler?.({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext());
    const afterFirst = textOf(entries);
    expect(afterFirst).toContain('【平台四库上下文】');

    await handler?.({ agent: AGENT, messages: [], turn: 2, step: 1 }, makeNext());
    expect(textOf(entries)).toBe(afterFirst);
    expect(logger.records.some((record) => record.reason === 'timeout')).toBe(true);
    // 降级记录带"仍在生效的上一份快照"计数，便于对账
    expect(logger.records.at(-1)?.counts?.rules).toBe(1);
  });

  it('来源自身抛错也被吞掉，turn 照常继续', async () => {
    const throwing = {
      async load(): Promise<ViewResult> {
        throw new Error('boom');
      },
    };
    const { logger, handler } = setup(
      { viewUrl: 'http://platform.test/v1/fourlib/context', token: 't' },
      { source: throwing },
    );

    const decision = await handler?.({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext({ kind: 'enter' }));
    expect(decision).toEqual({ kind: 'enter' });
    expect(logger.records.some((record) => record.reason === 'transport_error')).toBe(true);
  });

  it('端点未配置：注册照做、不取数、只记一次降级、turn 照常', async () => {
    const { entries, logger, handler } = setup({}, { source: scriptedSource([{ ok: true, view: sampleView() }]) });

    expect(logger.records.map((record) => record.reason)).toEqual(['not_configured']);
    const before = logger.records.length;
    const decision = await handler?.({ agent: AGENT, messages: [], turn: 1, step: 1 }, makeNext({ kind: 'enter' }));
    expect(decision).toEqual({ kind: 'enter' });
    expect(logger.records.length).toBe(before); // 不每轮刷日志
    expect(textOf(entries)).toBe('');
  });

  it('宿主没有 systemPrompt：记 context_register_failed，不抛，pre-step 仍注册', () => {
    const host = { on: () => () => {} };
    const logger = capturingLogger();
    expect(() =>
      apply(host, { viewUrl: 'http://platform.test/v1/fourlib/context' }, { logger, source: scriptedSource([{ ok: true, view: sampleView() }]) }),
    ).not.toThrow();
    expect(logger.records.some((record) => record.reason === 'context_register_failed')).toBe(true);
  });

  it('宿主没有 on：记 hook_register_failed，不抛', () => {
    const { host } = makeHost();
    const logger = capturingLogger();
    const hostWithoutOn = { systemPrompt: host.systemPrompt };
    expect(() =>
      apply(hostWithoutOn, { viewUrl: 'http://platform.test/v1/fourlib/context' }, { logger, source: scriptedSource([{ ok: true, view: sampleView() }]) }),
    ).not.toThrow();
    expect(logger.records.some((record) => record.reason === 'hook_register_failed')).toBe(true);
  });

  it('context 注册抛错：被吞掉，进程不炸，pre-step 仍可用', async () => {
    const logger = capturingLogger();
    const handlers: Record<string, Array<(payload: unknown, next: () => Promise<unknown>) => Promise<unknown>>> = {};
    const host = {
      systemPrompt: {
        context: () => {
          throw new Error('service exploded');
        },
      },
      on: (event: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
        (handlers[event] ??= []).push(handler);
        return () => {};
      },
    };
    expect(() =>
      apply(host, { viewUrl: 'http://platform.test/v1/fourlib/context' }, { logger, source: scriptedSource([{ ok: true, view: sampleView() }]) }),
    ).not.toThrow();
    expect(logger.records.some((record) => record.reason === 'context_register_failed')).toBe(true);
    const decision = await handlers['agent/pre-step']?.[0]?.(
      { agent: AGENT, messages: [], turn: 1, step: 1 },
      makeNext({ kind: 'enter' }),
    );
    expect(decision).toEqual({ kind: 'enter' });
  });

  it('降级记录脱敏：orgId / token 明文一律打码后才落日志', () => {
    const lines: string[] = [];
    const logger = createLogger((line) => {
      lines.push(line);
    });

    logger.degrade({
      reason: 'http_error',
      detail: '401 (org_01JABCDEF / Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789)',
      counts: { rules: 0 },
    });

    const joined = lines.join('\n');
    expect(lines).toHaveLength(1);
    expect(joined).not.toContain('org_01JABCDEF');
    expect(joined).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    // 结构与原因保留，便于对账
    expect(JSON.parse(joined)).toMatchObject({ event: 'fourlib-context.degrade', reason: 'http_error' });
  });
});

describe('timeout：卡死的 fetch 会被 abort（可注入假 timer）', () => {
  it('假 timer 触发后 load() 返回 timeout，不抛', async () => {
    const timers = manualTimers();
    const fetchImpl = ((
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })) as unknown as typeof fetch;

    const source = createHttpViewSource({ viewUrl: 'http://platform.test/v1/fourlib/context', timeoutMs: 5, fetchImpl, timers });
    const pending = source.load();
    expect(timers.pending()).toBe(1);
    timers.fire();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout', detail: '5ms' });
  });

  it('正常返回：非 2xx 记 http_error，2xx 且形状合法则解析成视图', async () => {
    const notOk = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(createHttpViewSource({ viewUrl: 'http://x', fetchImpl: notOk }).load()).resolves.toEqual({
      ok: false,
      reason: 'http_error',
      detail: '503',
    });

    const ok = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ rules: [{ key: 'r-1', value: '规则正文' }] }),
    })) as unknown as typeof fetch;
    const result = await createHttpViewSource({ viewUrl: 'http://x', fetchImpl: ok }).load();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.view.rules[0]).toEqual({ key: 'r-1', value: '规则正文', status: 'unique', scopes: [] });
  });
});
