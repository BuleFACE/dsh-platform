import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalArchiveStore } from './local-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'arch-alias-'));
  const store = new LocalArchiveStore({ root: path.join(root, 'store') });
  return { root, store };
}

async function seed(store: LocalArchiveStore, sid: string, rel: string, content: string) {
  await store.putArtifact(sid, rel, Buffer.from(content, 'utf-8'));
}

/**
 * 缺口 A 回归：平台 sid ↔ 桥会话 id 双 id 映射。
 * 归档产物落在桥会话 id 名下；按平台 sid 回查时经别名解析到桥 id 读存储。
 */
describe('归档 sid 别名解析（缺口 A）', () => {
  it('registry 命中：平台 sid 解析到桥会话 id 后列出清单并下载字节', async () => {
    const { store } = setup();
    await seed(store, 'bridge-uuid', 'report.md', '# 报告\n');
    await seed(store, 'bridge-uuid', 'out/note.txt', 'note\n');

    const service = new WorkspaceArchiveService({
      workspaceRoot: '',
      stateRoot: '',
      store,
      sessionAliasResolver: (sid) => (sid === 'platform-sid' ? 'bridge-uuid' : undefined),
    });

    const list = await service.listArtifacts('platform-sid');
    expect(list.map((a) => a.relPath).sort()).toEqual(['out/note.txt', 'report.md']);

    const report = list.find((a) => a.relPath === 'report.md');
    expect(report).toBeDefined();
    const bytes = await service.readArtifact('platform-sid', report!.checksum);
    expect(bytes?.toString('utf-8')).toBe('# 报告\n');
  });

  it('别名未命中：回退原 sid，既有本地形态行为不变', async () => {
    const { store } = setup();
    await seed(store, 'plain-sid', 'a.txt', 'plain');

    const service = new WorkspaceArchiveService({
      workspaceRoot: '',
      stateRoot: '',
      store,
      sessionAliasResolver: () => undefined,
    });

    const list = await service.listArtifacts('plain-sid');
    expect(list.map((a) => a.relPath)).toEqual(['a.txt']);
  });

  it('清单与下载按同一 checksum 取到一致字节（list/download/zip 同源）', async () => {
    const { store } = setup();
    await seed(store, 'bridge-uuid', 'out/note.txt', 'note-body\n');

    const service = new WorkspaceArchiveService({
      workspaceRoot: '',
      stateRoot: '',
      store,
      sessionAliasResolver: (sid) => (sid === 'platform-sid' ? 'bridge-uuid' : undefined),
    });

    const [meta] = await service.listArtifacts('platform-sid');
    expect(meta).toBeDefined();
    const bytes = await service.readArtifact('platform-sid', meta!.checksum);
    expect(bytes?.length).toBe(meta!.size);
    expect(bytes?.toString('utf-8')).toBe('note-body\n');
  });
});
