/**
 * B30-I17 · 挂载层取 body：**已解析过就直接用**，没解析才读流。
 *
 * 真机症状（I17 首轮）：`curl -H 'content-type: application/json' -d '{"clientId":...}'` 打
 * `/v1/auth/token` 一律 400「clientId 必填」；换 `text/plain` 就进控制器。根因是 Nest 的
 * `express.json()` 在本中间件之前把流读完，这里再读只能读到空串。
 */

import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';

import { MOUNT_MAX_BODY_BYTES, readMountBody } from './mount.module.js';

function fakeReq(init: { body?: unknown; chunks?: string[] }): IncomingMessage {
  const req: Record<string | symbol, unknown> = {};
  if ('body' in init) req.body = init.body;
  req[Symbol.asyncIterator] = async function* iterate() {
    for (const chunk of init.chunks ?? []) yield Buffer.from(chunk, 'utf8');
  };
  return req as unknown as IncomingMessage;
}

describe('I17 · readMountBody', () => {
  it('body 已被 express.json 解析 → 重新序列化，不再读流（流是空的）', async () => {
    const text = await readMountBody(fakeReq({ body: { clientId: 'svc-e2e', clientSecret: 's' } }), 1024);
    expect(JSON.parse(text as string)).toEqual({ clientId: 'svc-e2e', clientSecret: 's' });
  });

  it('空对象 body（{}）也算已解析：回 "{}"，不当下游空 body', async () => {
    expect(await readMountBody(fakeReq({ body: {}, chunks: [] }), 1024)).toBe('{}');
  });

  it('body 是字符串（text/plain 解析成字符串）→ 原样回，不二次 JSON 编码', async () => {
    expect(await readMountBody(fakeReq({ body: 'a=1' }), 1024)).toBe('a=1');
  });

  it('未解析（无 body）→ 读流拼起来', async () => {
    const text = await readMountBody(fakeReq({ chunks: ['{"a":', '1}'] }), 1024);
    expect(text).toBe('{"a":1}');
  });

  it('未解析且超限 → null（调用方回 413）', async () => {
    const big = 'x'.repeat(MOUNT_MAX_BODY_BYTES + 1);
    expect(await readMountBody(fakeReq({ chunks: [big] }), MOUNT_MAX_BODY_BYTES)).toBeNull();
  });

  it('已解析但序列化后超限 → 也是 null（同一把尺子）', async () => {
    const body = { blob: 'y'.repeat(MOUNT_MAX_BODY_BYTES) };
    expect(await readMountBody(fakeReq({ body }), MOUNT_MAX_BODY_BYTES)).toBeNull();
  });
});
