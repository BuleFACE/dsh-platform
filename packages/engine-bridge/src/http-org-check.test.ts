import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';

/**
 * L07 · 桥侧组织一致性校验 `ORG_MISMATCH`（契约 v2 §九（二））。
 *
 * 覆盖口径：
 * - org 不符 → 403 `ORG_MISMATCH`，且不进入执行链（`startTurn`/`cancelSession` 未被调用）；
 * - 缺 `X-Org-Id`（兼容窗口）→ 放行并记告警；
 * - 会话未登记归属（legacy/惰性登记）→ 放行并记告警；
 * - org 相符 → 正常执行。
 */

const FAKE_DSH = `
import fs from 'node:fs';
if (process.argv.includes('--version')) { console.log('0.2.1-l07'); process.exit(0); }
console.log(JSON.stringify({ type: 'session', sessionId: 'session-l07', cwd: '/root' }));
console.log(JSON.stringify({ type: 'text', text: 'hello-l07' }));
console.log(JSON.stringify({ type: 'final', text: 'final-l07' }));
process.exit(0);
`;

interface BridgeHandle {
  server: Server;
  base: string;
  runner: EngineRunner;
}

async function startBridge(): Promise<BridgeHandle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-l07-'));
  const fakePath = path.join(dir, 'fake-dsh.mjs');
  fs.writeFileSync(fakePath, FAKE_DSH);
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-l07-ws-'));
  const config: BridgeConfig = {
    port: 0,
    allowInsecureLocal: true,
    patchPath: null,
    dshCommand: [process.execPath, fakePath],
    workspaceRoot,
    idleTimeoutMs: 5_000,
    maxBodyBytes: 1_048_576,
  };
  const runner = new EngineRunner(config);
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

async function openSession(
  base: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ sessionId: string }> {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { sessionId: string };
}

function turnRequest(
  base: string,
  sessionId: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input: 'hello' }),
  });
}

describe('L07 纯口径：runner.checkOrgAffiliation', () => {
  let runner: EngineRunner;

  beforeAll(() => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-l07-unit-'));
    runner = new EngineRunner({
      port: 0,
      patchPath: null,
      dshCommand: ['dsh'],
      workspaceRoot,
      idleTimeoutMs: 1_000,
      maxBodyBytes: 1_048_576,
    });
    runner.openSession({ sessionId: 'org-a-sid', orgId: 'org-a' });
  });

  it('归属一致 → allow(match)', () => {
    expect(runner.checkOrgAffiliation('org-a-sid', 'org-a')).toEqual({
      status: 'allow',
      reason: 'match',
    });
  });

  it('归属不符 → deny(mismatch)', () => {
    expect(runner.checkOrgAffiliation('org-a-sid', 'org-b')).toEqual({
      status: 'deny',
      reason: 'mismatch',
    });
  });

  it('请求未带 orgId → allow(missing-request)，不 fail-closed', () => {
    expect(runner.checkOrgAffiliation('org-a-sid', undefined)).toEqual({
      status: 'allow',
      reason: 'missing-request',
    });
  });

  it('会话未登记归属 → allow(missing-record)，不 fail-closed', () => {
    expect(runner.checkOrgAffiliation('never-registered', 'org-b')).toEqual({
      status: 'allow',
      reason: 'missing-record',
    });
  });
});

describe('L07 HTTP 路由：不符拒绝 / 缺头兼容放行 / 相符执行', () => {
  let bridge: BridgeHandle;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  beforeAll(async () => {
    bridge = await startBridge();
  });

  afterAll(async () => {
    await closeBridge(bridge);
    warnSpy.mockRestore();
  });

  it('建会话时登记归属：X-Org-Id 头为准，落入会话记录', async () => {
    const opened = await openSession(
      bridge.base,
      { orgId: 'body-org' },
      { 'x-org-id': 'org-a' },
    );
    const record = bridge.runner.getSession(opened.sessionId);
    expect(record?.orgId).toBe('org-a');
  });

  it('org 不符 → 403 ORG_MISMATCH，且执行链未被调用（不起子进程）', async () => {
    const opened = await openSession(bridge.base, { orgId: 'org-a' }, { 'x-org-id': 'org-a' });
    const startTurnSpy = vi.spyOn(bridge.runner, 'startTurn');
    const res = await turnRequest(bridge.base, opened.sessionId, { 'x-org-id': 'org-b' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ORG_MISMATCH');
    expect(startTurnSpy).not.toHaveBeenCalled();
    startTurnSpy.mockRestore();
  });

  it('缺 X-Org-Id（兼容窗口）→ 放行并记告警', async () => {
    const opened = await openSession(bridge.base, { orgId: 'org-a' }, { 'x-org-id': 'org-a' });
    warnSpy.mockClear();
    const res = await turnRequest(bridge.base, opened.sessionId);
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string });
    expect(lines.some((line) => line.type === 'final')).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('请求未携带 X-Org-Id，兼容窗口放行'),
    );
  });

  it('org 相符 → 正常执行', async () => {
    const opened = await openSession(bridge.base, { orgId: 'org-a' }, { 'x-org-id': 'org-a' });
    const res = await turnRequest(bridge.base, opened.sessionId, { 'x-org-id': 'org-a' });
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; text?: string });
    expect(lines.some((line) => line.type === 'final')).toBe(true);
  });

  it('cancel 路由：org 不符 → 403 ORG_MISMATCH，cancelSession 未被调用', async () => {
    const opened = await openSession(bridge.base, { orgId: 'org-a' }, { 'x-org-id': 'org-a' });
    const cancelSpy = vi.spyOn(bridge.runner, 'cancelSession');
    const res = await fetch(`${bridge.base}/v1/sessions/${opened.sessionId}/cancel`, {
      method: 'POST',
      headers: { 'x-org-id': 'org-b' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('ORG_MISMATCH');
    expect(cancelSpy).not.toHaveBeenCalled();
    cancelSpy.mockRestore();
  });

  it('DELETE 路由：org 不符 → 403 ORG_MISMATCH，closeSession 未被调用', async () => {
    const opened = await openSession(bridge.base, { orgId: 'org-a' }, { 'x-org-id': 'org-a' });
    const closeSpy = vi.spyOn(bridge.runner, 'closeSession');
    const res = await fetch(`${bridge.base}/v1/sessions/${opened.sessionId}`, {
      method: 'DELETE',
      headers: { 'x-org-id': 'org-b' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('ORG_MISMATCH');
    expect(closeSpy).not.toHaveBeenCalled();
    closeSpy.mockRestore();
  });

  it('会话未登记归属：带 orgId 请求仍走兼容窗口放行', async () => {
    // 未先经 POST /v1/sessions 登记，直接打 turns；惰性登记前归属为空，不得按不符拒绝。
    const warnSpy2 = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await turnRequest(bridge.base, 'l07-lazy-sid', { 'x-org-id': 'org-a' });
    // 惰性会话无在途 run / 目录缺失，执行链可能在后续步骤报错；此处只断言没有被 403 ORG_MISMATCH 拒绝。
    expect(res.status).not.toBe(403);
    expect(warnSpy2).toHaveBeenCalledWith(
      expect.stringContaining('会话未登记组织归属，兼容窗口放行'),
    );
    warnSpy2.mockRestore();
  });
});
