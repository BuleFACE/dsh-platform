import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';

interface BridgeHandle {
  server: Server;
  base: string;
  runner: EngineRunner;
}

async function startBridge(): Promise<BridgeHandle> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-resume-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: true,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listen 未拿到端口');
  return { server, base: `http://127.0.0.1:${address.port}`, runner };
}

async function closeBridge(bridge: BridgeHandle): Promise<void> {
  await new Promise<void>((resolve) => bridge.server.close(() => resolve()));
}

function postSession(base: string, body: unknown): Promise<Response> {
  return fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /v1/sessions · resume 透传（B32-I07）', () => {
  let bridge: BridgeHandle;

  beforeAll(async () => {
    bridge = await startBridge();
  });

  afterAll(async () => {
    await closeBridge(bridge);
  });

  it('省略 resume：响应体与现网逐字一致，仅 sessionId/cwd 两键', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-omit-1' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['cwd', 'sessionId']);
    expect(body).not.toHaveProperty('resumed');
    expect(body).not.toHaveProperty('eventCount');
  });

  it('resume=true：响应带 resumed=true 与 eventCount（数字）', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-true-1', resume: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resumed).toBe(true);
    expect(typeof body.eventCount).toBe('number');
  });

  it('resume="true"：字符串真值按 true 接受', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-str-true-1', resume: 'true' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resumed).toBe(true);
    expect(typeof body.eventCount).toBe('number');
  });

  it('resume=false：不追加 resumed/eventCount，响应保持现网形状', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-false-1', resume: false });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['cwd', 'sessionId']);
    expect(body).not.toHaveProperty('resumed');
    expect(body).not.toHaveProperty('eventCount');
  });

  it('resume="false"：字符串假值按 false 接受，不追加字段', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-str-false-1', resume: 'false' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['cwd', 'sessionId']);
    expect(body).not.toHaveProperty('resumed');
  });

  it('resume=1（数字）：400 INVALID_RESUME，不静默降级', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-num-1', resume: 1 });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('INVALID_RESUME');
  });

  it('resume="yes"（非布尔字面量字符串）：400 INVALID_RESUME', async () => {
    const res = await postSession(bridge.base, { sessionId: 'resume-yes-1', resume: 'yes' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('INVALID_RESUME');
  });

  it('resume 透传给 runner.openSession；eventCount 读回该会话已落事件条数', async () => {
    const openSpy = vi.spyOn(bridge.runner, 'openSession');
    const sid = 'resume-count-1';

    // 先以非续接方式登记会话（无事件）。
    const first = await postSession(bridge.base, { sessionId: sid });
    expect(first.status).toBe(200);

    // 直接向内存事件存储注入两条 canonical 事件，模拟历史会话已落事件。
    const store = bridge.runner.getEventStore();
    await store.append({ eventId: 'evt-1', sessionId: sid, runId: 'run-count-1', type: 'run.started', payload: {} });
    await store.append({ eventId: 'evt-2', sessionId: sid, runId: 'run-count-1', type: 'text.delta', payload: {} });

    openSpy.mockClear();
    const res = await postSession(bridge.base, { sessionId: sid, resume: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.eventCount).toBe(2);
    expect(body.resumed).toBe(true);

    const call = openSpy.mock.calls[0];
    expect(call?.[0].sessionId).toBe(sid);
    expect(call?.[0].resume).toBe(true);
    openSpy.mockRestore();
  });
});
