import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { BridgeArchivist } from './bridge-archivist.js';
import { NOOP_ARCHIVE_HOOK, type ArchiveHook, type HookArtifactResult } from './port.js';
import { EngineRunner } from '../runner.js';
import { createServer } from '../http-server.js';
import type { BridgeConfig } from '../types.js';

class StubHook implements ArchiveHook {
  archives: string[] = [];
  restores: Array<{ sessionId: string; generation?: number }> = [];
  uploads: Array<{ sessionId: string; relPath: string; size: number }> = [];
  failArchive = false;

  async archive(sessionId: string): Promise<void> {
    if (this.failArchive) throw new Error('archive boom');
    this.archives.push(sessionId);
  }

  async restore(sessionId: string, generation?: number) {
    this.restores.push({ sessionId, generation });
    return { restored: true, generation: generation ?? 7 };
  }

  async uploadArtifact(sessionId: string, relPath: string, data: Buffer): Promise<HookArtifactResult> {
    this.uploads.push({ sessionId, relPath, size: data.length });
    return { ref: `mock://${relPath}`, deduplicated: false };
  }
}

const BRIDGE_TOKEN = 'bridge-internal-secret';

function makeConfig(workspaceRoot: string): BridgeConfig {
  return {
    port: 0,
    patchPath: null,
    dshCommand: ['dsh'],
    workspaceRoot,
    idleTimeoutMs: 800,
    maxBodyBytes: 1_048_576,
    internalToken: BRIDGE_TOKEN,
  };
}

describe('BridgeArchivist 三动作编排', () => {
  it('turn 末：触发归档并遍历 out/ 上传全部产物，work/ 不上传', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'bridge-arch-'));
    mkdirSync(path.join(cwd, 'out', 'sub'), { recursive: true });
    writeFileSync(path.join(cwd, 'out', 'f1.txt'), 'one');
    writeFileSync(path.join(cwd, 'out', 'sub', 'f2.txt'), 'two-two');
    mkdirSync(path.join(cwd, 'work'), { recursive: true });
    writeFileSync(path.join(cwd, 'work', 'private.txt'), 'private');

    const hook = new StubHook();
    const archivist = new BridgeArchivist(hook);
    await archivist.afterTurn('sid-1', cwd);

    expect(hook.archives).toEqual(['sid-1']);
    expect(hook.uploads.map((u) => u.relPath).sort()).toEqual(['f1.txt', path.join('sub', 'f2.txt').split(path.sep).join('/')]);
    expect(hook.uploads.every((u) => u.relPath !== path.join('work', 'private.txt'))).toBe(true);
    expect(archivist.getStatus('sid-1')).toBe('ok');
  });

  it('归档钩子失败不阻断：状态置 failing，产物上传仍继续', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'bridge-arch-'));
    mkdirSync(path.join(cwd, 'out'), { recursive: true });
    writeFileSync(path.join(cwd, 'out', 'f.txt'), 'data');

    const hook = new StubHook();
    hook.failArchive = true;
    const archivist = new BridgeArchivist(hook);

    await expect(archivist.afterTurn('sid-2', cwd)).resolves.toBeUndefined();
    expect(archivist.getStatus('sid-2')).toBe('failing');
    expect(hook.uploads).toHaveLength(1);
  });

  it('restore 透传钩子结果；失败转 failing 状态且不抛异常', async () => {
    const hook = new StubHook();
    const archivist = new BridgeArchivist(hook);

    const ok = await archivist.restore('sid-3', 3);
    expect(ok).toMatchObject({ restored: true, generation: 3 });
    expect(archivist.getStatus('sid-3')).toBe('ok');

    const failingHook: ArchiveHook = {
      async archive(): Promise<void> {},
      async restore(): Promise<{ restored: boolean; message: string }> {
        throw new Error('restore boom');
      },
      async uploadArtifact(): Promise<null> {
        return null;
      },
    };
    const failing = new BridgeArchivist(failingHook);
    const result = await failing.restore('sid-4');
    expect(result.restored).toBe(false);
    expect(failing.getStatus('sid-4')).toBe('failing');
  });

  it('NOOP_ARCHIVE_HOOK 三动作均为空操作，不抛异常', async () => {
    const archivist = new BridgeArchivist(NOOP_ARCHIVE_HOOK);
    await archivist.afterTurn('sid-noop', mkdtempSync(path.join(os.tmpdir(), 'bridge-noop-')));
    const restored = await archivist.restore('sid-noop');
    expect(restored.restored).toBe(false);
  });
});

describe('桥内部存档端点', () => {
  let server: Server;
  let base: string;

  afterAll(async () => {
    await server.close();
  });

  it('POST /internal/sessions/:sid/restore 与 GET archive-status 转发到归档钩子', async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), 'bridge-ws-'));
    const hook = new StubHook();
    const archivist = new BridgeArchivist(hook);
    const runner = new EngineRunner(makeConfig(workspaceRoot), archivist);
    server = createServer(runner, makeConfig(workspaceRoot));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('listen 未拿到端口');
    base = `http://127.0.0.1:${addr.port}`;

    const restore = await fetch(`${base}/internal/sessions/sid-9/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-token': BRIDGE_TOKEN },
      body: JSON.stringify({ generation: 5 }),
    });
    expect(restore.status).toBe(200);
    const restoreBody = await restore.json();
    expect(restoreBody).toMatchObject({ sessionId: 'sid-9', restored: true, generation: 5 });
    expect(hook.restores).toContainEqual({ sessionId: 'sid-9', generation: 5 });

    const status = await fetch(`${base}/internal/sessions/sid-9/archive-status`, {
      headers: { 'x-internal-token': BRIDGE_TOKEN },
    });
    expect(status.status).toBe(200);
    const statusBody = await status.json();
    expect(statusBody).toMatchObject({ sessionId: 'sid-9', status: 'ok' });
  });
});
