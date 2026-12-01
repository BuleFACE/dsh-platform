import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { createBridgeMcpRuntime, type BridgeMcpRuntime } from './mcp/mcp-runtime.js';

const INTERNAL = 'probe-token-123';

const FAKE_DSH = `
import fs from 'node:fs';
const scenario = process.env.FAKE_DSH_SCENARIO || 'events';
const argvOut = process.env.FAKE_DSH_ARGV_OUT;
if (argvOut) fs.writeFileSync(argvOut, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes('--version')) { console.log('0.2.1-test'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (scenario === 'crash') { console.error('boom-stderr'); process.exit(3); }
if (scenario === 'hang') { setInterval(() => {}, 1000); }
else {
  const lines = [
    '{"type":"session","sessionId":"session-real-123","cwd":"/root"}',
    '{"type":"status","phase":"turn_start","turn":1}',
    '{"type":"final","text":"ok"}'
  ];
  for (const l of lines) { console.log(l); await sleep(10); }
  process.exit(0);
}
`;

interface BridgeHandle {
  server: Server;
  base: string;
  runner: EngineRunner;
  runtime: BridgeMcpRuntime;
  patchStateDir: string;
  workspaceRoot: string;
}

async function startBridge(): Promise<BridgeHandle> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-bind-'));
  const fakePath = path.join(workspaceRoot, 'fake-dsh.mjs');
  fs.writeFileSync(fakePath, FAKE_DSH, 'utf-8');
  const patchStateDir = path.join(workspaceRoot, 'mcp-patches');
  const config: BridgeConfig = {
    port: 0,
    patchPath: null,
    dshCommand: [process.execPath, fakePath],
    workspaceRoot,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 1_048_576,
    internalToken: INTERNAL,
    mcp: {
      hmacSecret: 'test-secret',
      endpointWhitelist: ['mcp-hub'],
      tokenRefNamespaceWhitelist: ['mcp:hub:'],
      derivedTokenTtlMs: 60_000,
      platformToolAllowlist: ['*'],
      patchStateDir,
    },
  };
  const runner = new EngineRunner(config);
  const runtime = createBridgeMcpRuntime(config.mcp!, {
    has: (sid) => runner.getSession(sid) !== undefined,
    isBusy: (sid) => runner.hasActiveTurn(sid),
  });
  runner.attachMcpRuntime(runtime);
  await runner.init();
  const server = createServer(runner, config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
  return { server, base: `http://127.0.0.1:${addr.port}`, runner, runtime, patchStateDir, workspaceRoot };
}

async function req(
  base: string,
  method: string,
  urlPath: string,
  body?: unknown,
  token: string | null = INTERNAL,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token !== null) headers['X-Internal-Token'] = token;
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function openSession(base: string, env: Record<string, string> = {}) {
  const r = await req(base, 'POST', '/v1/sessions', { env });
  return r.json as { sessionId: string; cwd: string };
}

async function postTurn(base: string, sid: string) {
  await req(base, 'POST', `/v1/sessions/${sid}/turns`, { input: '测试一轮' });
}

async function issueDerived(base: string, sid: string, over: Record<string, unknown> = {}) {
  const main = await req(base, 'POST', '/internal/mcp/main-tokens', { userId: 'u1' });
  const dt = await req(base, 'POST', '/internal/mcp/derived-tokens', {
    mainTokenId: (main.json as { tokenId: string }).tokenId,
    userId: 'u1',
    pluginId: 'p-dsh',
    sessionId: sid,
    server: 'mcp-hub',
    allowedTools: ['search', 'read'],
    ttlMs: 60_000,
    ...over,
  });
  return dt.json as { tokenId: string; plaintext: string };
}

async function signFragment(
  base: string,
  over: Record<string, unknown> = {},
) {
  const fragment = {
    endpoint: 'mcp-hub',
    tokenRef: 'mcp:hub:weknora-key',
    allowedTools: ['search', 'read'],
    lazy: true,
    timeout: 5000,
    nonce: randomBytes(12).toString('hex'),
    expiresAt: Date.now() + 60_000,
    principal: 'u1',
    ...over,
  };
  const r = await req(base, 'POST', '/internal/mcp/fragment/sign', { pluginId: 'p-dsh', fragment });
  return r.json as { pluginId: string; fragment: typeof fragment; signature: string };
}

describe('M2.4 桥内 MCP 绑定链（真机语义本地集成）', () => {
  let bridge: BridgeHandle;

  beforeAll(async () => {
    bridge = await startBridge();
  });

  afterAll(async () => {
    await bridge.server.close();
  });

  it('未绑定不生效：GET bind 404，首轮 turn argv 不带会话 patch', async () => {
    const argvOut = path.join(bridge.workspaceRoot, 't1-argv.json');
    const sid = (await openSession(bridge.base, { FAKE_DSH_ARGV_OUT: argvOut })).sessionId;
    const inspect = await req(bridge.base, 'GET', `/v1/sessions/${sid}/bind`);
    expect(inspect.status).toBe(404);

    await postTurn(bridge.base, sid);
    const argv = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
    expect(argv).not.toContain('--patch');
    expect(fs.existsSync(path.join(bridge.patchStateDir, sid))).toBe(false);
  });

  it('绑定成功 → 下一轮生效：第二轮 argv 带合成 patch，补丁含白名单与 tokenRef，无明文', async () => {
    const argvOut = path.join(bridge.workspaceRoot, 't2-argv.json');
    const sid = (await openSession(bridge.base, { FAKE_DSH_ARGV_OUT: argvOut })).sessionId;

    // 第一轮（绑定前）：无会话 patch
    await postTurn(bridge.base, sid);
    const argvBefore = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
    expect(argvBefore).not.toContain('--patch');

    // 绑定
    const dt = await issueDerived(bridge.base, sid);
    const signed = await signFragment(bridge.base);
    const bind = await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [{ pluginId: 'p-dsh', fragment: signed, token: dt.plaintext }],
    });
    expect(bind.status).toBe(200);
    const body = bind.json as { patchGeneration: number; plugins: Array<{ allowedTools: string[]; tokenId: string }> };
    expect(body.patchGeneration).toBe(1);
    expect(body.plugins[0]?.allowedTools).toEqual(['read', 'search']);
    expect(JSON.stringify(body)).not.toContain(dt.plaintext);

    // 第二轮（绑定后）：合成 patch 落盘并进入 argv
    await postTurn(bridge.base, sid);
    const argvAfter = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
    expect(argvAfter).toContain('--patch');
    const patchFile = argvAfter[argvAfter.indexOf('--patch') + 1] as string;
    expect(patchFile).toBe(path.join(bridge.patchStateDir, sid, 'patch.yml'));
    const patchYaml = fs.readFileSync(patchFile, 'utf-8');
    expect(patchYaml).toContain('dsh-mcp-client');
    expect(patchYaml).toContain('mcp:hub:weknora-key');
    expect(patchYaml).toContain('search');
    expect(patchYaml).not.toContain(dt.plaintext);

    const inspect = await req(bridge.base, 'GET', `/v1/sessions/${sid}/bind`);
    expect(inspect.status).toBe(200);
  });

  it('越权拒绝：请求工具不在三级交集 → 403 FORBIDDEN_TOOL，绑定记录不变', async () => {
    const sid = (await openSession(bridge.base)).sessionId;
    const dt = await issueDerived(bridge.base, sid);
    const signed = await signFragment(bridge.base);
    const first = await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [{ pluginId: 'p-dsh', fragment: signed, token: dt.plaintext }],
    });
    expect(first.status).toBe(200);

    const dt2 = await issueDerived(bridge.base, sid);
    const signed2 = await signFragment(bridge.base);
    const forbid = await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [
        { pluginId: 'p-dsh', fragment: signed2, token: dt2.plaintext, requestedTools: ['upload'] },
      ],
    });
    expect(forbid.status).toBe(403);
    expect((forbid.json?.error as { code: string }).code).toBe('FORBIDDEN_TOOL');

    const inspect = await req(bridge.base, 'GET', `/v1/sessions/${sid}/bind`);
    expect((inspect.json as { patchGeneration: number }).patchGeneration).toBe(1);
  });

  it('重放拒绝：同一片段 nonce 二次绑定 → 403 FORBIDDEN_POLICY', async () => {
    const sid = (await openSession(bridge.base)).sessionId;
    const dt = await issueDerived(bridge.base, sid);
    const signed = await signFragment(bridge.base);
    await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [{ pluginId: 'p-dsh', fragment: signed, token: dt.plaintext }],
    });

    const dt2 = await issueDerived(bridge.base, sid);
    const replay = await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [{ pluginId: 'p-dsh', fragment: signed, token: dt2.plaintext }],
    });
    expect(replay.status).toBe(403);
    expect((replay.json?.error as { code: string }).code).toBe('FORBIDDEN_POLICY');
  });

  it('会话不存在 → 404 SESSION_NOT_FOUND；未带内部令牌 → 401', async () => {
    const dt = await issueDerived(bridge.base, 'session-ghost');
    const signed = await signFragment(bridge.base);
    const missing = await req(bridge.base, 'POST', '/v1/sessions/session-ghost/bind', {
      principal: 'u1',
      entries: [{ pluginId: 'p-dsh', fragment: signed, token: dt.plaintext }],
    });
    expect(missing.status).toBe(404);
    expect((missing.json?.error as { code: string }).code).toBe('SESSION_NOT_FOUND');

    const noToken = await req(
      bridge.base,
      'POST',
      '/v1/sessions/session-ghost/bind',
      { principal: 'u1', entries: [] },
      null,
    );
    expect(noToken.status).toBe(401);
  });

  it('在途忙锁 → 409 SESSION_BUSY', async () => {
    const sid = (await openSession(bridge.base, { FAKE_DSH_SCENARIO: 'hang' })).sessionId;
    // 起一个挂住的 turn（hang 场景）
    const turnRes = fetch(`${bridge.base}/v1/sessions/${sid}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': INTERNAL },
      body: JSON.stringify({ input: '挂住一轮' }),
    });
    await new Promise((r) => setTimeout(r, 150));

    const busy = await req(bridge.base, 'POST', `/v1/sessions/${sid}/bind`, {
      principal: 'u1',
      entries: [],
    });
    expect(busy.status).toBe(409);
    expect((busy.json?.error as { code: string }).code).toBe('SESSION_BUSY');

    await bridge.runner.closeSession(sid);
    await turnRes.then(() => undefined).catch(() => undefined);
  }, 15_000);
});
