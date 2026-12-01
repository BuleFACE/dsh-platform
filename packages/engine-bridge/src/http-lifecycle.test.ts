import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { BridgeConfig, BridgeEventStoreConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { InMemoryEventStore, type CanonicalEventStore } from './events/store.js';

const FAKE_DSH = `
import fs from 'node:fs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv.includes('--version')) { console.log('0.2.1-test'); process.exit(0); }
const scenario = process.env.FAKE_DSH_SCENARIO || 'normal';
const label = process.env.FAKE_DSH_LABEL || '';
console.log(JSON.stringify({ type: 'session', sessionId: 'session-real-123', cwd: '/root' }));
if (scenario === 'hang') { setInterval(() => {}, 1000); }
if (scenario === 'crash') { console.error('boom'); process.exit(3); }
if (scenario === 'slow') {
  console.log(JSON.stringify({ type: 'text', text: 'first-' + label }));
  await sleep(350);
  if (process.env.FAKE_DSH_DONE_FILE) fs.writeFileSync(process.env.FAKE_DSH_DONE_FILE, 'done');
  console.log(JSON.stringify({ type: 'text', text: 'second-' + label }));
  process.exit(0);
}
if (scenario === 'normal') {
  console.log(JSON.stringify({ type: 'status', phase: 'step_start', step: 1 }));
  console.log(JSON.stringify({ type: 'thinking', text: 'thinking-' + label }));
  console.log(JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: '/tmp/x' } }));
  console.log(JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }));
  console.log(JSON.stringify({ type: 'text', text: 'hello-' + label }));
  console.log(JSON.stringify({ type: 'final', text: 'final-' + label }));
  process.exit(0);
}
process.exit(0);
`;

interface BridgeHandle {
  server: Server;
  base: string;
  runner: EngineRunner;
}

async function startBridge(options: {
  eventStore?: BridgeEventStoreConfig;
  store?: CanonicalEventStore;
  internalToken?: string;
  idleTimeoutMs?: number;
} = {}): Promise<BridgeHandle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-lifecycle-'));
  const fakePath = path.join(dir, 'fake-dsh.mjs');
  fs.writeFileSync(fakePath, FAKE_DSH);
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-lifecycle-ws-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: options.internalToken === undefined,
    patchPath: null,
    dshCommand: [process.execPath, fakePath],
    workspaceRoot,
    idleTimeoutMs: options.idleTimeoutMs ?? 5_000,
    maxBodyBytes: 1_048_576,
    internalToken: options.internalToken,
    eventStore: options.eventStore,
  };
  const runner = new EngineRunner(config, undefined, undefined, options.store);
  await runner.init();
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  return { server, base: `http://127.0.0.1:${addr.port}`, runner };
}

async function closeBridge(bridge: BridgeHandle): Promise<void> {
  await new Promise<void>((resolve) => bridge.server.close(() => resolve()));
}

async function postSession(
  base: string,
  env: Record<string, string> = {},
  token?: string,
): Promise<{ sessionId: string; cwd: string }> {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined ? {} : { 'x-internal-token': token }),
    },
    body: JSON.stringify({ env }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { sessionId: string; cwd: string };
}

function turnRequest(
  base: string,
  sessionId: string,
  signal?: AbortSignal,
  token?: string,
): Promise<Response> {
  return fetch(`${base}/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined ? {} : { 'x-internal-token': token }),
    },
    body: JSON.stringify({ input: 'hello' }),
    signal,
  });
}

async function readEvents(
  base: string,
  sessionId: string,
  afterSequence?: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; types: string[] }> {
  const url = `${base}/v1/sessions/${sessionId}/events${
    afterSequence === undefined ? '' : `?afterSequence=${afterSequence}`
  }`;
  const res = await fetch(url, { headers });
  const body = (await res.json()) as {
    events?: Array<{ type?: string }>;
    [key: string]: unknown;
  };
  return {
    status: res.status,
    body,
    types: (body.events ?? []).map((event) => String(event.type)),
  };
}

async function waitForEvents(
  base: string,
  sessionId: string,
  predicate: (types: string[]) => boolean,
  timeoutMs = 5_000,
): Promise<{ status: number; body: Record<string, unknown>; types: string[] }> {
  const deadline = Date.now() + timeoutMs;
  let last: { status: number; body: Record<string, unknown>; types: string[] } | undefined;
  while (Date.now() < deadline) {
    last = await readEvents(base, sessionId);
    if (last.status === 200 && predicate(last.types)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待事件超时: ${last?.types.join(',') ?? 'none'}`);
}

describe('HTTP run lifecycle / canonical replay', () => {
  let bridge: BridgeHandle;

  beforeAll(async () => {
    bridge = await startBridge();
  });

  afterAll(async () => {
    await closeBridge(bridge);
  });

  it('HTTP 断连只 detach sink：run 继续执行并落 run.finished，不产生 cancel/error', async () => {
    const doneFile = path.join(os.tmpdir(), `bridge-done-${randomUUID()}.txt`);
    const session = await postSession(bridge.base, {
      FAKE_DSH_SCENARIO: 'slow',
      FAKE_DSH_LABEL: 'abort',
      FAKE_DSH_DONE_FILE: doneFile,
    });

    const controller = new AbortController();
    const response = await turnRequest(bridge.base, session.sessionId, controller.signal);
    expect(response.status).toBe(200);
    const runId = response.headers.get('x-dsh-run-id');
    const turnId = response.headers.get('x-dsh-turn-id');
    expect(runId).toMatch(/^run_/);
    expect(turnId).toMatch(/^turn_/);
    expect(response.headers.get('content-type')).toContain('application/x-ndjson');

    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    controller.abort();
    await reader.cancel().catch(() => undefined);

    await vi.waitFor(() => expect(fs.existsSync(doneFile)).toBe(true), { timeout: 3_000 });
    const events = await waitForEvents(bridge.base, session.sessionId, (types) =>
      types.includes('run.finished'),
    );
    expect(events.types).toContain('run.started');
    expect(events.types).toContain('text.delta');
    expect(events.types).not.toContain('run.cancel.requested');
    expect(events.types).not.toContain('run.error');
    const finished = (events.body.events as Array<{ type: string; payload: { outcome?: string } }>).find(
      (event) => event.type === 'run.finished',
    );
    expect(finished?.payload.outcome).toBe('finished');
    expect(bridge.runner.getRunState(runId!)).toBe('finished');

    // 第一轮未被 kill，空闲后同 session 第二轮可以正常启动（不再 409）。
    const second = await turnRequest(bridge.base, session.sessionId);
    expect(second.status).toBe(200);
    await second.text();
  });

  it('显式 cancel 才进入 cancelling，canonical 序列为 requested + 唯一 finished(cancelled)', async () => {
    const session = await postSession(bridge.base, { FAKE_DSH_SCENARIO: 'hang' });
    const response = await turnRequest(bridge.base, session.sessionId);
    const runId = response.headers.get('x-dsh-run-id')!;
    await vi.waitFor(() => {
      expect(bridge.runner.getActiveRun(session.sessionId)?.state).toBe('running');
    });

    const cancel = await fetch(`${bridge.base}/v1/sessions/${session.sessionId}/cancel`, {
      method: 'POST',
    });
    expect(cancel.status).toBe(202);
    const cancelBody = (await cancel.json()) as { state?: string; runId?: string };
    expect(cancelBody.state).toBe('cancelling');
    expect(cancelBody.runId).toBe(runId);

    await response.text().catch(() => undefined);
    await vi.waitFor(() => expect(bridge.runner.getActiveRun(session.sessionId)).toBeNull());
    expect(bridge.runner.getRunState(runId)).toBe('finished');

    const events = await waitForEvents(bridge.base, session.sessionId, (types) =>
      types.includes('run.finished'),
    );
    expect(events.types).toContain('run.cancel.requested');
    expect(events.types).not.toContain('run.cancel.accepted');
    expect(events.types).not.toContain('run.error');
    expect(events.types.indexOf('run.cancel.requested')).toBeLessThan(
      events.types.indexOf('run.finished'),
    );
    const finished = (events.body.events as Array<{ type: string; payload: { outcome?: string } }>).filter(
      (event) => event.type === 'run.finished',
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload.outcome).toBe('cancelled');
  });

  it('DELETE 会话收尾活动 run：不进入 cancelling，落 run.finished(cancelled) 并释放 supervisor', async () => {
    const session = await postSession(bridge.base, { FAKE_DSH_SCENARIO: 'hang' });
    const response = await turnRequest(bridge.base, session.sessionId);
    const runId = response.headers.get('x-dsh-run-id')!;
    await vi.waitFor(() => {
      expect(bridge.runner.getActiveRun(session.sessionId)?.state).toBe('running');
    });

    const deleted = await fetch(`${bridge.base}/v1/sessions/${session.sessionId}`, { method: 'DELETE' });
    expect(deleted.status).toBe(204);
    await response.text().catch(() => undefined);
    await vi.waitFor(() => expect(bridge.runner.getActiveRun(session.sessionId)).toBeNull());
    expect(bridge.runner.getRunState(runId)).toBe('finished');

    const events = await waitForEvents(bridge.base, session.sessionId, (types) =>
      types.includes('run.finished'),
    );
    expect(events.types).not.toContain('run.cancel.requested');
    const finished = (events.body.events as Array<{ type: string; payload: { outcome?: string } }>).find(
      (event) => event.type === 'run.finished',
    );
    expect(finished?.payload.outcome).toBe('cancelled');
  });

  it('cancel 路由：未知会话 404，无活动 run 409', async () => {
    const unknown = await fetch(`${bridge.base}/v1/sessions/not-opened/cancel`, { method: 'POST' });
    expect(unknown.status).toBe(404);

    const session = await postSession(bridge.base);
    const idle = await fetch(`${bridge.base}/v1/sessions/${session.sessionId}/cancel`, { method: 'POST' });
    expect(idle.status).toBe(409);
    const body = (await idle.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('NO_ACTIVE_RUN');
  });

  it('事件回放：JSON/NDJSON、afterSequence、session 隔离与 404/400', async () => {
    const sessionA = await postSession(bridge.base, { FAKE_DSH_LABEL: 'a' });
    const sessionB = await postSession(bridge.base, { FAKE_DSH_LABEL: 'b' });
    await (await turnRequest(bridge.base, sessionA.sessionId)).text();
    await (await turnRequest(bridge.base, sessionB.sessionId)).text();

    const allA = await readEvents(bridge.base, sessionA.sessionId);
    expect(allA.status).toBe(200);
    expect(allA.types[0]).toBe('run.started');
    expect(allA.types).toContain('text.delta');
    expect(allA.types).toContain('tool.call.started');
    expect(allA.types).toContain('tool.call.finished');
    expect(allA.types).toContain('run.finished');
    const payloadText = JSON.stringify(allA.body);
    expect(payloadText).toContain('hello-a');
    expect(payloadText).not.toContain('hello-b');
    const canonicalA = allA.body.events as Array<{ type: string; sensitivity?: string }>;
    expect(canonicalA.find((event) => event.type === 'text.delta')?.sensitivity).toBe('sensitive');
    expect(canonicalA.find((event) => event.type === 'thinking.delta')?.sensitivity).toBe('restricted');

    const afterZero = await readEvents(bridge.base, sessionA.sessionId, 0);
    const sequences = (afterZero.body.events as Array<{ sequence: number }>).map(
      (event) => event.sequence,
    );
    expect(sequences.length).toBeGreaterThan(0);
    expect(sequences.every((sequence) => sequence > 0)).toBe(true);
    expect(sequences).toEqual([...sequences].sort((left, right) => left - right));

    const ndjsonRes = await fetch(
      `${bridge.base}/v1/sessions/${sessionA.sessionId}/events?format=ndjson`,
    );
    expect(ndjsonRes.status).toBe(200);
    expect(ndjsonRes.headers.get('content-type')).toContain('application/x-ndjson');
    const ndjsonEvents = (await ndjsonRes.text())
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string });
    expect(ndjsonEvents.map((event) => event.type)).toEqual(allA.types);

    const missing = await fetch(`${bridge.base}/v1/sessions/never-existed/events`);
    expect(missing.status).toBe(404);
    const badCursor = await fetch(
      `${bridge.base}/v1/sessions/${sessionA.sessionId}/events?afterSequence=-2`,
    );
    expect(badCursor.status).toBe(400);
  });

  it('legacy memory store 默认回归：正常 turn 的 NDJSON 首行仍为 bridge.session', async () => {
    const session = await postSession(bridge.base, { FAKE_DSH_LABEL: 'legacy' });
    const response = await turnRequest(bridge.base, session.sessionId);
    const lines = (await response.text())
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; text?: string });
    expect(lines[0]?.type).toBe('bridge.session');
    expect(lines.some((line) => line.type === 'final')).toBe(true);
  });
});

describe('事件回放授权边界', () => {
  let bridge: BridgeHandle;

  beforeAll(async () => {
    bridge = await startBridge({ internalToken: 'secret-token' });
  });

  afterAll(async () => {
    await closeBridge(bridge);
  });

  it('配置 internal token 时 replay 缺少令牌 401，携带后 200', async () => {
    const session = await postSession(bridge.base, {}, 'secret-token');
    await (await turnRequest(bridge.base, session.sessionId, undefined, 'secret-token')).text();

    const denied = await fetch(`${bridge.base}/v1/sessions/${session.sessionId}/events`);
    expect(denied.status).toBe(401);

    const allowed = await fetch(`${bridge.base}/v1/sessions/${session.sessionId}/events`, {
      headers: { 'x-internal-token': 'secret-token' },
    });
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as { events?: Array<{ type: string }> };
    expect(body.events?.some((event) => event.type === 'run.finished')).toBe(true);
  });
});

describe('canonical 终态写入失败语义', () => {
  it('run.finished 写失败时 HTTP 以 EVENT_STORE_FAILURE 结束，supervisor failed，replay 不含成功终态', async () => {
    const memory = new InMemoryEventStore();
    const append = memory.append.bind(memory);
    vi.spyOn(memory, 'append').mockImplementation(async (event) => {
      if (event.type === 'run.finished') throw new Error('injected terminal failure');
      return append(event);
    });
    const bridge = await startBridge({ store: memory });

    try {
      const session = await postSession(bridge.base, { FAKE_DSH_LABEL: 'store-fail' });
      const response = await turnRequest(bridge.base, session.sessionId);
      const runId = response.headers.get('x-dsh-run-id');
      expect(runId).toBeTruthy();

      const lines = (await response.text())
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { type: string; code?: string });
      expect(
        lines.some((line) => line.type === 'error' && line.code === 'EVENT_STORE_FAILURE'),
      ).toBe(true);
      expect(lines.some((line) => line.type === 'final')).toBe(true);

      const replay = await readEvents(bridge.base, session.sessionId);
      expect(replay.status).toBe(200);
      expect(replay.types).not.toContain('run.finished');
      expect(replay.types).toContain('run.error');

      await vi.waitFor(() => {
        expect(bridge.runner.getRunState(runId as string)).toBe('failed');
      });
    } finally {
      await closeBridge(bridge);
    }
  });
});
