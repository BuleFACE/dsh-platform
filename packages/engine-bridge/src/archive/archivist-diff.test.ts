import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeArchiveConfig } from '../types.js';
import { BridgeArchivist } from './bridge-archivist.js';
import type { ArchiveHook, HookArtifactResult, HookRestoreResult } from './port.js';

class RecordingHook implements ArchiveHook {
  archives: string[] = [];
  uploads: Array<{ sessionId: string; relPath: string; size: number }> = [];
  failArchive = false;
  failUpload = false;
  /** 对端返回 deduplicated=true。 */
  dedupResponse = false;

  async archive(sessionId: string): Promise<void> {
    if (this.failArchive) throw new Error('archive boom');
    this.archives.push(sessionId);
  }

  async restore(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    return { restored: true, generation };
  }

  async uploadArtifact(sessionId: string, relPath: string, data: Buffer): Promise<HookArtifactResult> {
    if (this.failUpload) throw new Error('upload boom');
    this.uploads.push({ sessionId, relPath, size: data.length });
    return { ref: `mock://${relPath}`, deduplicated: this.dedupResponse };
  }
}

function archiveConfig(overrides: Partial<BridgeArchiveConfig> = {}): BridgeArchiveConfig {
  return {
    enabled: true,
    wired: true,
    platformUrl: 'http://platform-core.dsh-platform:3100',
    internalToken: 'unit-token',
    timeoutMs: 8_000,
    maxFileBytes: 10_485_760,
    maxFilesPerTurn: 200,
    excludes: [],
    ...overrides,
  };
}

function makeCwd(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'bridge-diff-'));
}

function posix(rel: string): string {
  return rel.split(path.sep).join('/');
}

describe('产物 diff 检测（基线 ∪ 当前快照）', () => {
  it('新增文件被上传；基线前已存在且未变化的文件不上传', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'before.txt'), 'before');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    archivist.beginTurn('sid-d1', cwd);

    writeFileSync(path.join(cwd, 'report.md'), 'root report');
    mkdirSync(path.join(cwd, 'out'), { recursive: true });
    writeFileSync(path.join(cwd, 'out', 'chart.png'), 'png-bytes');

    await archivist.afterTurn('sid-d1', cwd);

    const rels = hook.uploads.map((u) => u.relPath).sort();
    expect(rels).toContain('report.md');
    expect(rels).toContain(posix(path.join('out', 'chart.png')));
    expect(rels).not.toContain('before.txt');
    expect(archivist.getStatus('sid-d1')).toBe('ok');
  });

  it('内容/大小变化的文件被再次上传；未变化的不重复上传', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'f.txt'), 'aaaa');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    archivist.beginTurn('sid-d2', cwd);

    writeFileSync(path.join(cwd, 'f.txt'), 'bbbbbb');
    await archivist.afterTurn('sid-d2', cwd);

    expect(hook.uploads.map((u) => u.relPath)).toEqual(['f.txt']);

    // 第二轮：文件未再变化，diff 为空，不应再次 POST
    archivist.beginTurn('sid-d2', cwd);
    await archivist.afterTurn('sid-d2', cwd);
    expect(hook.uploads).toHaveLength(1);
  });

  it('重命名按删 + 增处理：新路径上传，旧路径不再出现', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'old-name.txt'), 'content');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    archivist.beginTurn('sid-d3', cwd);

    rmSync(path.join(cwd, 'old-name.txt'));
    writeFileSync(path.join(cwd, 'new-name.txt'), 'content');
    await archivist.afterTurn('sid-d3', cwd);

    const rels = hook.uploads.map((u) => u.relPath);
    expect(rels).toEqual(['new-name.txt']);
  });

  it('无基线（桥重启/惰性登记）时按全量处理，会话根目录产物可被发现', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'report.md'), 'root report');
    mkdirSync(path.join(cwd, 'out'), { recursive: true });
    writeFileSync(path.join(cwd, 'out', 'a.txt'), 'a');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    // 显式不调 beginTurn
    await archivist.afterTurn('sid-d4', cwd);

    const rels = hook.uploads.map((u) => u.relPath).sort();
    expect(rels).toEqual(['out/a.txt', 'report.md']);
  });
});

describe('固定忽略规则（契约 §3）', () => {
  it.each([
    ['.git/config', '.git 目录'],
    ['.dsh/state.json', '.dsh 目录'],
    ['.cache/temp.bin', '.cache 目录'],
    ['node_modules/pkg/index.js', 'node_modules 目录'],
    ['.hidden/inner.txt', '隐藏目录'],
    ['.env', '隐藏文件'],
    ['app.log', '*.log'],
    ['app.tmp', '*.tmp'],
    ['app.temp', '*.temp'],
    ['app.swp', '*.swp'],
    ['app.lock.tmp', '*.lock.tmp'],
    ['backup~', '*~'],
    ['.DS_Store', '.DS_Store'],
  ])('忽略 %s（%s）', async (rel) => {
    const cwd = makeCwd();
    const abs = path.join(cwd, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, 'ignored');
    writeFileSync(path.join(cwd, 'keep.md'), 'keep');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    await archivist.afterTurn('sid-ign', cwd);

    const rels = hook.uploads.map((u) => u.relPath);
    expect(rels).toEqual(['keep.md']);
  });

  it('DSH_ARCHIVE_EXCLUDE 追加忽略目录段与文件名', async () => {
    const cwd = makeCwd();
    mkdirSync(path.join(cwd, 'vendor'), { recursive: true });
    writeFileSync(path.join(cwd, 'vendor', 'x.js'), 'x');
    writeFileSync(path.join(cwd, 'secret.dat'), 's');
    writeFileSync(path.join(cwd, 'keep.md'), 'keep');

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig({ excludes: ['vendor', 'secret.dat'] }));
    await archivist.afterTurn('sid-exc', cwd);

    expect(hook.uploads.map((u) => u.relPath)).toEqual(['keep.md']);
  });

  it('符号链接不上传（创建失败时跳过该断言）', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'real.txt'), 'real');
    const link = path.join(cwd, 'link.txt');
    let created = false;
    try {
      symlinkSync(path.join(cwd, 'real.txt'), link);
      created = existsSync(link);
    } catch {
      created = false;
    }
    if (!created) return;

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    await archivist.afterTurn('sid-link', cwd);

    const rels = hook.uploads.map((u) => u.relPath);
    expect(rels).not.toContain('link.txt');
  });
});

describe('文件大小与单 turn 数量上限', () => {
  it('超过 maxFileBytes 的文件跳过，其余照常上传', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'small.txt'), 'ok');
    writeFileSync(path.join(cwd, 'big.bin'), Buffer.alloc(2_048, 0x61));

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig({ maxFileBytes: 1_024 }));
    await archivist.afterTurn('sid-size', cwd);

    const rels = hook.uploads.map((u) => u.relPath);
    expect(rels).toEqual(['small.txt']);
  });

  it('超过 maxFilesPerTurn 的部分截断丢弃，已达上限内的文件照常上传', async () => {
    const cwd = makeCwd();
    for (const name of ['f1.txt', 'f2.txt', 'f3.txt']) {
      writeFileSync(path.join(cwd, name), name);
    }

    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig({ maxFilesPerTurn: 2 }));
    await archivist.afterTurn('sid-cap', cwd);

    expect(hook.uploads).toHaveLength(2);
  });
});

describe('checksum 本地去重（Pod 生命周期内）', () => {
  it('同一内容两条路径只 POST 一次；第二轮同内容不再 POST', async () => {
    const cwd = makeCwd();
    const hook = new RecordingHook();
    const archivist = new BridgeArchivist(hook, archiveConfig());
    archivist.beginTurn('sid-dedup', cwd);

    writeFileSync(path.join(cwd, 'a.txt'), 'same-content');
    writeFileSync(path.join(cwd, 'b.txt'), 'same-content');
    await archivist.afterTurn('sid-dedup', cwd);
    expect(hook.uploads).toHaveLength(1);

    // 第二轮：再写一份相同内容到 c.txt，本地 checksum 集合命中，不再 POST
    archivist.beginTurn('sid-dedup', cwd);
    writeFileSync(path.join(cwd, 'c.txt'), 'same-content');
    await archivist.afterTurn('sid-dedup', cwd);
    expect(hook.uploads).toHaveLength(1);
  });

  it('对端返回 deduplicated=true 时 checksum 同样记入本地集合', async () => {
    const cwd = makeCwd();
    const hook = new RecordingHook();
    hook.dedupResponse = true;
    const archivist = new BridgeArchivist(hook, archiveConfig());
    archivist.beginTurn('sid-dedup2', cwd);

    writeFileSync(path.join(cwd, 'a.txt'), 'dup-content');
    await archivist.afterTurn('sid-dedup2', cwd);
    expect(hook.uploads).toHaveLength(1);

    archivist.beginTurn('sid-dedup2', cwd);
    writeFileSync(path.join(cwd, 'b.txt'), 'dup-content');
    await archivist.afterTurn('sid-dedup2', cwd);
    expect(hook.uploads).toHaveLength(1);
  });
});

describe('钩子失败隔离（契约 §4）', () => {
  it('archive 抛错不阻断；单文件上传失败不中断其余文件；afterTurn 不抛异常，状态置 failing', async () => {
    const cwd = makeCwd();
    writeFileSync(path.join(cwd, 'ok1.txt'), 'one');
    writeFileSync(path.join(cwd, 'ok2.txt'), 'two-two');

    const hook = new RecordingHook();
    hook.failArchive = true;
    // 第一个文件失败，第二个成功
    let first = true;
    const originalUpload = hook.uploadArtifact.bind(hook);
    hook.uploadArtifact = async (sessionId, relPath, data) => {
      if (first) {
        first = false;
        throw new Error('upload boom');
      }
      return originalUpload(sessionId, relPath, data);
    };

    const archivist = new BridgeArchivist(hook, archiveConfig());
    await expect(archivist.afterTurn('sid-fail', cwd)).resolves.toBeUndefined();
    expect(archivist.getStatus('sid-fail')).toBe('failing');
    // 两个文件都被尝试（第一个失败、第二个成功）
    expect(hook.uploads).toHaveLength(1);
  });
});
