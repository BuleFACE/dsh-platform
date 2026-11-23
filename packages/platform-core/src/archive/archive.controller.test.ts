import { describe, expect, it } from 'vitest';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalArchiveStore } from './local-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import { ArchiveController } from './archive.controller.js';

function setup(token = '') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'arch-ctrl-'));
  const workspaceRoot = path.join(root, 'workspace');
  const stateRoot = path.join(root, 'state');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  const store = new LocalArchiveStore({ root: path.join(root, 'store') });
  const service = new WorkspaceArchiveService({
    workspaceRoot,
    stateRoot,
    store,
    maxArchiveBytes: 200 * 1024 * 1024,
    retainedGenerations: 10,
  });
  const controller = new ArchiveController(service, token);
  return { controller, service, workspaceRoot, stateRoot };
}

describe('ArchiveController 内部端点', () => {
  it('POST archive 触发归档并返回代次/manifest 摘要', async () => {
    const h = setup();
    mkdirSync(path.join(h.workspaceRoot, 'sid-c', 'work'), { recursive: true });
    writeFileSync(path.join(h.workspaceRoot, 'sid-c', 'work', 'a.txt'), 'hello');

    const result = await h.controller.archive(undefined, { sessionId: 'sid-c' });
    expect(result.generation).toBe(1);
    expect(result.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(result.status).toBe('ok');
  });

  it('配置内部 token 后：缺头/错头 401，正确头放行', async () => {
    const h = setup('internal-secret');
    mkdirSync(path.join(h.workspaceRoot, 'sid-t', 'work'), { recursive: true });
    writeFileSync(path.join(h.workspaceRoot, 'sid-t', 'work', 'a.txt'), 'x');

    await expect(h.controller.archive(undefined, { sessionId: 'sid-t' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(h.controller.archive('wrong', { sessionId: 'sid-t' })).rejects.toBeInstanceOf(UnauthorizedException);
    const ok = await h.controller.archive('internal-secret', { sessionId: 'sid-t' });
    expect(ok.generation).toBe(1);
  });

  it('POST restore 恢复最新完整代；POST artifacts 上传产物并去重', async () => {
    const h = setup();
    mkdirSync(path.join(h.workspaceRoot, 'sid-r', 'work'), { recursive: true });
    writeFileSync(path.join(h.workspaceRoot, 'sid-r', 'work', 'a.txt'), 'v1');
    await h.controller.archive(undefined, { sessionId: 'sid-r' });

    const restored = await h.controller.restore(undefined, { sessionId: 'sid-r' });
    expect(restored.restored).toBe(true);
    expect(restored.generation).toBe(1);

    const body = { sessionId: 'sid-r', relPath: 'out/a.txt', dataBase64: Buffer.from('artifact-body').toString('base64') };
    const first = await h.controller.uploadArtifact(undefined, body);
    expect(first.ref).toMatch(/^file:\/\//);
    const second = await h.controller.uploadArtifact(undefined, body);
    expect(second.deduplicated).toBe(true);
    expect(second.ref).toBe(first.ref);
  });

  it('缺 sessionId / relPath / dataBase64 返回 400', async () => {
    const h = setup();
    await expect(h.controller.archive(undefined, {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.controller.restore(undefined, { sessionId: '' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      h.controller.uploadArtifact(undefined, { sessionId: 'sid-x', relPath: 'a.txt' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
