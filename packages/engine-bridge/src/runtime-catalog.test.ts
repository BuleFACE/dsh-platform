/**
 * B32-I12 单测：引擎桥运行时层插件清单（只读）。
 *
 * 覆盖台账判据里桥侧那半：
 *   ① 扫描 `DSH_RUNTIME_DIR/node_modules`（含 `@scope/*`）得到「包名 / 版本 / 校验值」；
 *   ② 校验值 = `package.json` 原始字节的 sha256，同内容必得同值；
 *   ③ 扫不动（未配根、目录不存在）→ `scanned=false` + 空清单，**不**降级成「全部可用」；
 *   ④ `GET /v1/runtime/catalog` 需要 `X-Internal-Token`（与其它 /v1 业务路由同一条边界）；
 *      返回 **JSON 数组**；扫不动时空数组 + `X-DSH-Runtime-Catalog-Scanned: false`；非 GET 405。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { BridgeConfig } from './types.js';
import { EngineRunner } from './runner.js';
import { createServer } from './http-server.js';
import { RUNTIME_CATALOG_PATH, checksumOf, scanRuntimeCatalog } from './runtime-catalog.js';

const TOKEN = 'v1-runtime-catalog-token';

/** 造一个最小运行时层：普通包两个、`@scope` 包一个、坏 `package.json` 一个、`.bin` 噪声一个。 */
function makeRuntimeDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-catalog-'));
  const modules = path.join(root, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });

  const plain = path.join(modules, 'dsh-plugin-todo');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-plugin-todo', version: '1.2.3' }));

  const scopedDir = path.join(modules, '@deepseek-ai', 'dsh-plugin-memory');
  fs.mkdirSync(scopedDir, { recursive: true });
  fs.writeFileSync(path.join(scopedDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-plugin-memory', version: '0.4.0' }));

  const broken = path.join(modules, 'broken-pkg');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'package.json'), '{not json');

  fs.mkdirSync(path.join(modules, '.bin'), { recursive: true });
  fs.writeFileSync(path.join(modules, '.bin', 'dsh'), '#!/bin/sh\n');

  return root;
}

function presetConfig(runtimeDir: string): BridgeConfig['preset'] {
  return { enabled: false, runtimeDir, profile: '', home: '', driverEntry: '', timeoutMs: 60_000 };
}

describe('runtime-catalog · 扫描（B32-I12）', () => {
  let runtimeDir: string;

  beforeAll(() => {
    runtimeDir = makeRuntimeDir();
  });

  it('扫 node_modules 一层 + @scope 一层：包名 / 版本齐，按包名排序，坏包跳过', () => {
    const scan = scanRuntimeCatalog({ runtimeDir });
    expect(scan.scanned).toBe(true);
    expect(scan.runtimeDir).toBe(runtimeDir);
    expect(scan.entries.map((entry) => entry.name)).toEqual([
      '@deepseek-ai/dsh-plugin-memory',
      '@deepseek-ai/dsh-plugin-todo',
    ]);
    expect(scan.entries.map((entry) => entry.version)).toEqual(['0.4.0', '1.2.3']);
    expect(scan.reason).toBeUndefined();
  });

  it('校验值 = package.json 原始字节 sha256，同内容同值、内容变则变', () => {
    const manifestPath = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-plugin-memory', 'package.json');
    const raw = fs.readFileSync(manifestPath);
    const scan = scanRuntimeCatalog({ runtimeDir });
    const entry = scan.entries.find((item) => item.name === '@deepseek-ai/dsh-plugin-memory');
    expect(entry?.checksum).toBe(checksumOf(raw));
    expect(entry?.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(checksumOf(Buffer.from('a'))).not.toBe(checksumOf(Buffer.from('b')));
  });

  it('未配 DSH_RUNTIME_DIR：scanned=false、清单空、reason 点名字段（不冒充「全部可用」）', () => {
    const scan = scanRuntimeCatalog({ runtimeDir: '  ' });
    expect(scan.scanned).toBe(false);
    expect(scan.entries).toEqual([]);
    expect(scan.reason).toContain('DSH_RUNTIME_DIR');
  });

  it('根存在但没有 node_modules：scanned=false、清单空', () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-catalog-empty-'));
    const scan = scanRuntimeCatalog({ runtimeDir: emptyRoot });
    expect(scan.scanned).toBe(false);
    expect(scan.entries).toEqual([]);
  });
});

describe('GET /v1/runtime/catalog（B32-I12）', () => {
  let runtimeDir: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    runtimeDir = makeRuntimeDir();
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-catalog-ws-'));
    const config: BridgeConfig = {
      port: 0,
      allowInsecureLocal: true,
      patchPath: null,
      dshCommand: ['dsh'],
      workspaceRoot,
      idleTimeoutMs: 1_000,
      maxBodyBytes: 1_048_576,
      internalToken: TOKEN,
      preset: presetConfig(runtimeDir),
    };
    server = createServer(new EngineRunner(config), config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen 未拿到端口');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('带内部令牌：200，响应体是 JSON 数组（含包名/版本/校验值）', async () => {
    const res = await fetch(`${base}${RUNTIME_CATALOG_PATH}`, { headers: { 'x-internal-token': TOKEN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-dsh-runtime-catalog-scanned')).toBe('true');
    const body = (await res.json()) as unknown;
    expect(Array.isArray(body)).toBe(true);
    const entries = body as Array<{ name?: string; version?: string; checksum?: string }>;
    expect(entries.map((entry) => entry.name)).toContain('@deepseek-ai/dsh-plugin-todo');
    expect(entries[0]?.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('缺令牌 / 错令牌：401（与其它 /v1 业务路由同一条边界，fail-closed）', async () => {
    const missing = await fetch(`${base}${RUNTIME_CATALOG_PATH}`);
    expect(missing.status).toBe(401);
    const wrong = await fetch(`${base}${RUNTIME_CATALOG_PATH}`, { headers: { 'x-internal-token': 'nope' } });
    expect(wrong.status).toBe(401);
  });

  it('非 GET：405 METHOD_NOT_ALLOWED', async () => {
    const res = await fetch(`${base}${RUNTIME_CATALOG_PATH}`, {
      method: 'POST',
      headers: { 'x-internal-token': TOKEN },
    });
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('METHOD_NOT_ALLOWED');
  });
});

describe('GET /v1/runtime/catalog · 扫不动时降级（B32-I12）', () => {
  let server: Server;
  let base: string;
  let savedRuntimeDir: string | undefined;

  beforeAll(async () => {
    // 桥在 preset.runtimeDir 为空时回落到进程环境；这里显式摘掉，确保「未配根」是真的未配。
    savedRuntimeDir = process.env.DSH_RUNTIME_DIR;
    delete process.env.DSH_RUNTIME_DIR;
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-catalog-degraded-ws-'));
    const config: BridgeConfig = {
      port: 0,
      allowInsecureLocal: true,
      patchPath: null,
      dshCommand: ['dsh'],
      workspaceRoot,
      idleTimeoutMs: 1_000,
      maxBodyBytes: 1_048_576,
      internalToken: TOKEN,
      preset: presetConfig(''),
    };
    server = createServer(new EngineRunner(config), config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen 未拿到端口');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedRuntimeDir === undefined) delete process.env.DSH_RUNTIME_DIR;
    else process.env.DSH_RUNTIME_DIR = savedRuntimeDir;
  });

  it('未配运行时根：200 + 空数组 + X-DSH-Runtime-Catalog-Scanned: false', async () => {
    const res = await fetch(`${base}${RUNTIME_CATALOG_PATH}`, { headers: { 'x-internal-token': TOKEN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dsh-runtime-catalog-scanned')).toBe('false');
    expect(await res.json()).toEqual([]);
  });
});
