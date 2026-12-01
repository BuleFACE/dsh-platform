import { describe, expect, it } from 'vitest';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { CanonicalEventEnvelope, CanonicalEventType, Sensitivity } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { SessionService } from '../session/session.service.js';
import { C7Authorizer } from './authorizer.js';
import { C7Controller } from './c7.controller.js';
import type { C7Config, C7NormalizedEvent, C7SseResponse } from './c7.types.js';
import type { C7Service } from './c7.service.js';
import { C7SessionStore } from './session-store.js';

const TOKEN = 'c7-secret-token';

function c7Config(overrides: Partial<C7Config> = {}): C7Config {
  return {
    enabled: true,
    internalToken: TOKEN,
    orgId: 'org-1',
    nats: {
      url: 'nats://127.0.0.1:4222',
      stream: 'DSH_SESSIONS',
      subjectPrefix: 'dsh.session',
      connectTimeoutMs: 1_000,
      reconnectWaitMs: 10,
      maxReconnectAttempts: 1,
      consumeMaxMessages: 10,
      catchUpTimeoutMs: 1_000,
    },
    maxEventsPerSession: 100,
    maxProjectedEventsPerSession: 100,
    deltaPageSize: 2,
    maxDeltaPageSize: 50,
    heartbeatMs: 0,
    maxFrameChars: 100_000,
    allowedToolNames: [],
    allowedArgumentKeys: [],
    warnings: [],
    ...overrides,
  };
}

function platformConfig(overrides: Partial<C7Config> = {}): PlatformConfig {
  return { c7: c7Config(overrides) } as unknown as PlatformConfig;
}

function sessions(userId = 'user-1'): SessionService {
  return { getHandle: () => ({ userId }) } as unknown as SessionService;
}

let sequenceSeed = 500;

function canonical(
  type: CanonicalEventType,
  sequence: number,
  overrides: Partial<CanonicalEventEnvelope> = {},
): C7NormalizedEvent {
  sequenceSeed += 1;
  return {
    event: {
      eventId: `evt-${sequenceSeed}`,
      schemaVersion: '1.0',
      type,
      occurredAt: '2026-11-30T00:00:00.000Z',
      recordedAt: '2026-11-30T00:00:01.000Z',
      sessionId: 'sess-1',
      threadId: 'thread-1',
      runId: 'run-1',
      orgId: 'org-1',
      principal: { type: 'system', id: 'engine-bridge' },
      sequence,
      traceId: 'trace-secret',
      sensitivity: 'internal' as Sensitivity,
      payloadInline: {},
      producer: 'engine-bridge',
      writerEpoch: 1,
      ...overrides,
    },
    raw: {},
    warnings: [],
  };
}

function text(sequence: number, value: string, overrides: Partial<CanonicalEventEnvelope> = {}): C7NormalizedEvent {
  return canonical('text.delta', sequence, {
    sensitivity: 'sensitive',
    payloadInline: { text: value },
    ...overrides,
  });
}

class FakeResponse implements C7SseResponse {
  readonly headers = new Map<string, string>();
  readonly chunks: string[] = [];
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  flushed = false;
  ended = false;

  setHeader(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }

  flushHeaders(): void {
    this.flushed = true;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): this {
    this.ended = true;
    return this;
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  get body(): string {
    return this.chunks.join('');
  }

  ids(): number[] {
    return this.chunks
      .filter((chunk) => chunk.startsWith('id: '))
      .map((chunk) => Number(chunk.slice(4).split('\n')[0]));
  }
}

function setup(config = platformConfig()) {
  const store = new C7SessionStore({ maxEventsPerSession: 100, maxProjectedEventsPerSession: 100 });
  const authorizer = new C7Authorizer(config, sessions());
  const service = { enabled: config.c7.enabled } as unknown as C7Service;
  const controller = new C7Controller(config, authorizer, store, service);
  return { config, store, controller };
}

describe('C7Controller AG-UI 出口', () => {
  it('C7 关闭时所有入口 404', async () => {
    const { controller } = setup(platformConfig({ enabled: false }));
    await expect(controller.snapshot(TOKEN, 'sess-1')).rejects.toThrow(NotFoundException);
    await expect(controller.events(TOKEN, 'sess-1', '0', undefined, undefined)).rejects.toThrow(NotFoundException);
  });

  it('token/owner 校验 fail-closed', async () => {
    const { controller } = setup();
    await expect(controller.snapshot(undefined, 'sess-1')).rejects.toThrow(UnauthorizedException);
    await expect(controller.snapshot('wrong', 'sess-1')).rejects.toThrow(UnauthorizedException);

    const config = platformConfig();
    const noHandle = { getHandle: () => undefined } as unknown as SessionService;
    const controllerNoHandle = new C7Controller(
      config,
      new C7Authorizer(config, noHandle),
      new C7SessionStore({ maxEventsPerSession: 10, maxProjectedEventsPerSession: 10 }),
      { enabled: true } as unknown as C7Service,
    );
    await expect(controllerNoHandle.snapshot(TOKEN, 'sess-1')).rejects.toThrow(NotFoundException);

    const anonConfig = platformConfig();
    const anonController = new C7Controller(
      anonConfig,
      new C7Authorizer(anonConfig, sessions('anonymous')),
      new C7SessionStore({ maxEventsPerSession: 10, maxProjectedEventsPerSession: 10 }),
      { enabled: true } as unknown as C7Service,
    );
    await expect(anonController.snapshot(TOKEN, 'sess-1')).rejects.toThrow(ForbiddenException);
  });

  it('snapshot 返回投影 cursor 与用户可见 state，不泄漏 trace/org/principal', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));
    const snapshot = await controller.snapshot(TOKEN, 'sess-1');
    expect(snapshot.cursor).toBe(3);
    expect(snapshot.state.runStatus).toBe('running');
    expect(JSON.stringify(snapshot)).not.toContain('trace-secret');
    expect(JSON.stringify(snapshot)).not.toContain('org-1');
    expect(JSON.stringify(snapshot)).not.toContain('engine-bridge');
  });

  it('events 按 cursor 分页并输出官方字段；非法 cursor/limit 返回 400', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));

    const page1 = await controller.events(TOKEN, 'sess-1', undefined, '0', '2');
    expect(page1.events.map((event) => event.type)).toEqual(['RUN_STARTED']);
    expect(page1.cursor).toBe(1);
    expect(page1.nextAfterSequence).toBe(0);
    expect(page1.hasMore).toBe(true);

    const page2 = await controller.events(TOKEN, 'sess-1', undefined, String(page1.cursor), '2');
    expect(page2.events.map((event) => event.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(page2.cursor).toBe(3);
    expect(page2.nextAfterSequence).toBe(1);
    expect(page2.hasMore).toBe(false);
    const serialized = JSON.stringify(page2);
    expect(serialized).not.toContain('"content"');
    expect(serialized).not.toContain('trace-secret');

    await expect(controller.events(TOKEN, 'sess-1', undefined, 'abc', undefined)).rejects.toThrow(BadRequestException);
    await expect(controller.events(TOKEN, 'sess-1', 'abc', undefined, undefined)).rejects.toThrow(BadRequestException);
    await expect(controller.events(TOKEN, 'sess-1', undefined, '0', '0')).rejects.toThrow(BadRequestException);
    await expect(controller.events(TOKEN, 'sess-1', undefined, '-1', undefined)).rejects.toThrow(BadRequestException);
  });

  it('afterSequence 只按 canonical 序号过滤，不与 projection cursor 混用', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));

    const page = await controller.events(TOKEN, 'sess-1', '0', undefined, '10');
    expect(page.events.map((event) => event.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(page.nextAfterSequence).toBe(1);
    expect(page.cursor).toBe(3);

    const empty = await controller.events(TOKEN, 'sess-1', '1', undefined, '10');
    expect(empty.events).toHaveLength(0);
    expect(empty.nextAfterSequence).toBe(1);
  });

  it('同时给 afterCursor/afterSequence 时校验一致，不一致返回 400', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));

    const matched = await controller.events(TOKEN, 'sess-1', '0', '1', '10');
    expect(matched.events.map((event) => event.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);

    await expect(controller.events(TOKEN, 'sess-1', '0', '2', '10')).rejects.toThrow(BadRequestException);
    try {
      await controller.events(TOKEN, 'sess-1', '0', '2', '10');
    } catch (error) {
      expect((error as BadRequestException).getResponse()).toMatchObject({
        error: { code: 'CURSOR_SEQUENCE_MISMATCH' },
      });
    }
  });

  it('SSE 设置正确头部，先发 snapshot，再转 live；断连只退订不取消 run', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    const response = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', undefined, undefined, response);

    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(response.flushed).toBe(true);
    expect(response.ids()).toEqual([0]);
    expect(response.body).toContain('STATE_SNAPSHOT');

    store.ingest(canonical('run.started', 0));
    expect(response.ids()).toEqual([0, 1]);
    expect(response.body).toContain('RUN_STARTED');

    const beforeClose = response.chunks.length;
    response.emit('close');
    store.ingest(text(1, 'after disconnect'));
    expect(response.chunks).toHaveLength(beforeClose);
    expect(store.snapshot('sess-1').canonicalSequence).toBe(1);
    expect(store.snapshot('sess-1').state.runStatus).toBe('running');
  });

  it('Last-Event-ID 重连只补 backlog，不重复不丢失；继续 live', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));

    const response = new FakeResponse();
    await controller.stream(TOKEN, '1', 'sess-1', undefined, undefined, response);
    expect(response.ids()).toEqual([2, 3]);
    const replay = response.body;
    expect(replay.match(/TEXT_MESSAGE_START/g)).toHaveLength(1);

    store.ingest(text(2, ' again'));
    expect(response.ids()).toEqual([2, 3, 4]);
    response.emit('close');

    const next = new FakeResponse();
    await controller.stream(TOKEN, '4', 'sess-1', undefined, undefined, next);
    expect(next.ids()).toEqual([]);
    store.ingest(text(3, ' next'));
    expect(next.ids()).toEqual([5]);
    next.emit('close');
  });

  it('显式 afterCursor/afterSequence 分别恢复，冲突时 400；Last-Event-ID 只作 cursor', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'hello'));

    const byCursor = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', undefined, '2', byCursor);
    expect(byCursor.ids()).toEqual([3]);
    byCursor.emit('close');

    const bySequence = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', '0', undefined, bySequence);
    expect(bySequence.ids()).toEqual([2, 3]);
    bySequence.emit('close');

    const matched = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', '0', '1', matched);
    expect(matched.ids()).toEqual([2, 3]);
    matched.emit('close');

    await expect(
      controller.stream(TOKEN, undefined, 'sess-1', '0', '2', new FakeResponse()),
    ).rejects.toThrow(BadRequestException);
    // Last-Event-ID 非法时不 400，回退全量 snapshot。
    const invalidHeader = new FakeResponse();
    await controller.stream(TOKEN, 'not-a-cursor', 'sess-1', undefined, undefined, invalidHeader);
    expect(invalidHeader.body).toContain('STATE_SNAPSHOT');
    invalidHeader.emit('close');
  });

  it('cursor 过期/缺口时改发全量 snapshot；不伪造 active run', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(2, 'gap-after'));
    expect((await controller.snapshot(TOKEN, 'sess-1')).resyncRequired).toBe(true);

    const response = new FakeResponse();
    await controller.stream(TOKEN, '1', 'sess-1', undefined, undefined, response);
    expect(response.ids()).toEqual([1]);
    expect(response.body).toContain('STATE_SNAPSHOT');
    expect(response.body).not.toContain('RUN_STARTED');
    response.emit('close');
  });

  it('敏感 canary 在 snapshot/events/SSE 中零泄漏，restricted 不出站', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(1, 'api_key=sk-live-ABCDEFGH12345678'));
    store.ingest(text(2, 'top-secret-cot', { sensitivity: 'restricted' }));

    const snapshot = JSON.stringify(await controller.snapshot(TOKEN, 'sess-1'));
    const events = JSON.stringify(await controller.events(TOKEN, 'sess-1', undefined, '0', '50'));
    const response = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', undefined, undefined, response);
    response.emit('close');

    for (const body of [snapshot, events, response.body]) {
      expect(body).not.toContain('sk-live-ABCDEFGH12345678');
      expect(body).not.toContain('top-secret-cot');
      expect(body).not.toContain('trace-secret');
    }
    expect(events).toContain('[REDACTED]');
  });

  it('无 cursor 的 SSE 首帧先发全量 STATE_SNAPSHOT，不重放历史', async () => {
    const { controller, store } = setup();
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(text(2, 'gap-after'));
    const response = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', undefined, undefined, response);
    expect(response.ids()).toEqual([1]);
    expect(response.body).toContain('STATE_SNAPSHOT');
    expect(response.body).not.toContain('RUN_STARTED');
    expect(response.body).not.toContain('TEXT_MESSAGE');
    response.emit('close');
  });

  it('SSE 单帧超限时发当前 snapshot 并关闭连接，不静默丢弃后推进 cursor', async () => {
    const { controller, store } = setup(platformConfig({ maxFrameChars: 1_000 }));
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));

    const response = new FakeResponse();
    await controller.stream(TOKEN, undefined, 'sess-1', undefined, undefined, response);
    expect(response.ended).toBe(false);

    store.ingest(text(1, 'x'.repeat(5_000)));
    expect(response.ended).toBe(true);
    const lastChunk = response.chunks[response.chunks.length - 1]!;
    expect(lastChunk).toContain('STATE_SNAPSHOT');
    expect(lastChunk).not.toContain('xxxxxxxx');
    expect(response.ids()[response.ids().length - 1]).toBe(store.snapshot('sess-1').cursor);

    const chunksAfterClose = response.chunks.length;
    store.ingest(text(2, 'after-close'));
    expect(response.chunks).toHaveLength(chunksAfterClose);
  });
});
