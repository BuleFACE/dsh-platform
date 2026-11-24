/**
 * 四库远端适配器 · 仿真五类用例。
 *
 * 不用纯函数 mock：真实起 `scripts/sim/fourlib-sim.mjs`，通过 HTTP 走契约。
 * 覆盖：正常 / 401 / 5xx / 超时 / 字段缺失。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  FourLibRemoteError,
  RemoteFourLibClient,
} from './remote-fourlib-client.js';
import { RemoteKnowledgePort, RemoteParamPort, RemoteRulePort } from './remote-fourlib-ports.js';

let proc: ChildProcessWithoutNullStreams;
let base: string;

const startSim = async (): Promise<{ port: number }> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('仿真服务启动超时')), 5000);
    const script = [
      join(process.cwd(), 'scripts/sim/fourlib-sim.mjs'),
      join(process.cwd(), '../../scripts/sim/fourlib-sim.mjs'),
    ].find((candidate) => existsSync(candidate));
    if (!script) throw new Error('找不到 scripts/sim/fourlib-sim.mjs');
    proc = spawn(process.execPath, [script], {
      env: { ...process.env, FOURLIB_SIM_PORT: '0', FOURLIB_SIM_TOKEN: 'sim-token' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.on('error', reject);
    proc.stderr.on('data', (chunk) => process.stderr.write(`[sim] ${String(chunk)}`));
    const lines = createInterface({ input: proc.stdout });
    lines.on('line', (line) => {
      if (!line.startsWith('FOULIB_SIM_READY ')) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice('FOULIB_SIM_READY '.length)) as { port: number });
    });
  });

beforeAll(async () => {
  const ready = await startSim();
  base = `http://127.0.0.1:${ready.port}`;
});

afterAll(() => {
  proc?.kill('SIGTERM');
});

const client = (overrides: Partial<ConstructorParameters<typeof RemoteFourLibClient>[0]> = {}) =>
  new RemoteFourLibClient({
    resourceType: 'knowledge',
    endpoint: base,
    token: 'sim-token',
    timeoutMs: 2000,
    limit: 100,
    ...overrides,
  });

const ctx = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };

describe('RemoteFourLibClient · 契约 v1 仿真', () => {
  it('正常：knowledge 返回四层合并条目，knowledge/rule/param 三端口均可用', async () => {
    const knowledge = new RemoteKnowledgePort(client({ resourceType: 'knowledge' }));
    const rule = new RemoteRulePort(client({ resourceType: 'rule' }));
    const param = new RemoteParamPort(client({ resourceType: 'param' }));

    const k = await knowledge.list(ctx);
    expect(k.map((x) => x.active.scope)).toEqual(['platform', 'user', 'assistant', 'project']);
    expect(k.find((x) => x.key === 'knowledge-project-p1')?.active.value).toContain('p1');
    expect((await rule.list(ctx)).length).toBe(4);
    expect((await param.resolve(ctx)).get('max_tokens')?.value).toBe('4096');
  });

  it('401：错误 token 映射 FOURLIB_UNAUTHORIZED，不返回空列表', async () => {
    await expect(client({ token: 'wrong' }).listEntries(ctx)).rejects.toMatchObject({
      code: 'FOURLIB_UNAUTHORIZED',
      status: 401,
    } satisfies Partial<FourLibRemoteError>);
  });

  it('5xx：上游 500 映射 FOURLIB_UPSTREAM_ERROR', async () => {
    await expect(client({ endpoint: `${base}?fail=500` }).listEntries(ctx)).rejects.toMatchObject({
      code: 'FOURLIB_UPSTREAM_ERROR',
      status: 500,
    } satisfies Partial<FourLibRemoteError>);
  });

  it('超时：服务端延迟超过 timeoutMs 映射 FOURLIB_TIMEOUT', async () => {
    await expect(
      client({ endpoint: `${base}?delayMs=4000`, timeoutMs: 300 }).listEntries(ctx),
    ).rejects.toMatchObject({ code: 'FOURLIB_TIMEOUT' } satisfies Partial<FourLibRemoteError>);
  });

  it('字段缺失：响应缺 active.value 映射 FOURLIB_SCHEMA_INVALID', async () => {
    await expect(client({ endpoint: `${base}?schema=missing` }).listEntries(ctx)).rejects.toMatchObject({
      code: 'FOURLIB_SCHEMA_INVALID',
    } satisfies Partial<FourLibRemoteError>);
  });

  it('配置 fail-closed：enabled=true 但 endpoint 为空必须构造失败', () => {
    expect(() => client({ endpoint: '' })).toThrow(/fail-closed/);
  });
});
