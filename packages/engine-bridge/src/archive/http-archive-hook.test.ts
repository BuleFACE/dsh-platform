import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpArchiveHook } from './http-archive-hook.js';
import type { BridgeArchiveConfig } from '../types.js';

const TOKEN = 'unit-secret-token-9f3';
const ARTIFACT = Buffer.from('hello-artifact');
const ARTIFACT_B64 = ARTIFACT.toString('base64');

interface CapturedRequest {
  path: string;
  method: string;
  token?: string;
  body: unknown;
}

let server: http.Server;
let base: string;
let captured: CapturedRequest[];
let replyWith: { status: number; body?: unknown; delayMs?: number };

beforeAll(async () => {
  captured = [];
  replyWith = { status: 200, body: {} };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      captured.push({
        path: req.url ?? '',
        method: req.method ?? '',
        token: typeof req.headers['x-internal-token'] === 'string' ? req.headers['x-internal-token'] : undefined,
        body,
      });
      const send = (): void => {
        res.writeHead(replyWith.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(replyWith.body ?? {}));
      };
      if (replyWith.delayMs !== undefined) setTimeout(send, replyWith.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function makeConfig(overrides: Partial<BridgeArchiveConfig> = {}): BridgeArchiveConfig {
  return {
    enabled: true,
    wired: true,
    platformUrl: base,
    internalToken: TOKEN,
    timeoutMs: 8_000,
    maxFileBytes: 10_485_760,
    maxFilesPerTurn: 200,
    excludes: [],
    ...overrides,
  };
}

function makeHook(logs: string[], overrides: Partial<BridgeArchiveConfig> = {}): HttpArchiveHook {
  return new HttpArchiveHook(makeConfig(overrides), { logger: { warn: (msg) => logs.push(msg) } });
}

describe('HttpArchiveHook 出站契约（§2）', () => {
  it('archive：POST 内部端点，带 X-Internal-Token 与会话 id', async () => {
    const logs: string[] = [];
    const hook = makeHook(logs);
    replyWith = { status: 200, body: { generation: 3, checksum: 'cs', status: 'ok' } };

    await expect(hook.archive('sid-h1')).resolves.toBeUndefined();

    const req = captured[captured.length - 1];
    expect(req?.method).toBe('POST');
    expect(req?.path).toBe('/internal/workspace/archive');
    expect(req?.token).toBe(TOKEN);
    expect(req?.body).toEqual({ sessionId: 'sid-h1' });
  });

  it('uploadArtifact：请求体含 relPath 与 base64 内容，响应 ref/checksum/deduplicated 透传', async () => {
    const logs: string[] = [];
    const hook = makeHook(logs);
    replyWith = {
      status: 200,
      body: { ref: 'ref-1', checksum: 'cs-1', size: ARTIFACT.length, deduplicated: false },
    };

    const result = await hook.uploadArtifact('sid-h2', 'report.md', ARTIFACT);

    const req = captured[captured.length - 1];
    expect(req?.path).toBe('/internal/workspace/artifacts');
    expect(req?.token).toBe(TOKEN);
    const body = req?.body as { sessionId: string; relPath: string; dataBase64: string };
    expect(body.sessionId).toBe('sid-h2');
    expect(body.relPath).toBe('report.md');
    expect(Buffer.from(body.dataBase64, 'base64').equals(ARTIFACT)).toBe(true);
    expect(result).toMatchObject({ ref: 'ref-1', checksum: 'cs-1', deduplicated: false });
  });

  it('restore：generation 非空时带进请求体', async () => {
    const logs: string[] = [];
    const hook = makeHook(logs);
    replyWith = { status: 200, body: { restored: true, generation: 5, filesRestored: 2 } };

    const result = await hook.restore('sid-h3', 5);
    const req = captured[captured.length - 1];
    expect(req?.path).toBe('/internal/workspace/restore');
    expect(req?.body).toEqual({ sessionId: 'sid-h3', generation: 5 });
    expect(result).toMatchObject({ restored: true, generation: 5 });
  });

  it('非 2xx：钩子内记脱敏 warn 后抛出；日志不含令牌与 base64 内容', async () => {
    const logs: string[] = [];
    const hook = makeHook(logs);
    replyWith = { status: 500, body: { error: 'boom' } };

    await expect(hook.uploadArtifact('sid-h4', 'report.md', ARTIFACT)).rejects.toThrow('HTTP 500');

    const text = logs.join('\n');
    expect(text).toContain('HTTP 500');
    expect(text).toContain('report.md');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(ARTIFACT_B64);
    expect(text).not.toContain('hello-artifact');
  });

  it('超时：AbortController 中止请求，钩子内记 warn 后抛出；日志不含令牌', async () => {
    const logs: string[] = [];
    const hook = makeHook(logs, { timeoutMs: 100 });
    replyWith = { status: 200, body: {}, delayMs: 400 };

    await expect(hook.archive('sid-h5')).rejects.toThrow();
    const text = logs.join('\n');
    expect(text).not.toContain(TOKEN);
  });
});
