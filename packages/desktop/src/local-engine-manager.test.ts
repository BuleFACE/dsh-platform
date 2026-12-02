import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LocalEngineConfig } from './config.js';
import { ShellLogger } from './logger.js';
import { LocalEngineManager } from './local-engine-manager.js';

const tempDirs: string[] = [];

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // 清理失败留待系统/人工回收，不阻断测试结果
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

function makeRepoRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-le-mgr-'));
  tempDirs.push(dir);
  return dir;
}

function makeLogger(repoRoot: string): ShellLogger {
  const logDir = path.join(repoRoot, '.tmp', 'local-engine-test');
  return new ShellLogger(path.join(logDir, 'test.log'));
}

function makeCfg(over: Partial<LocalEngineConfig> = {}): LocalEngineConfig {
  return {
    enabled: true,
    host: '127.0.0.1',
    bridgePort: 8102,
    platformPort: 3112,
    nodePath: '',
    bridgeEntry: 'packages/engine-bridge/dist/main.js',
    platformEntry: 'packages/platform-core/dist/main.js',
    runtimeRoot: 'runtime/dsh',
    dshHome: 'runtime/.dsh-home',
    runtimeTmp: 'runtime/.tmp',
    workspaceDir: '.tmp/ws',
    archiveDir: '.tmp/arc',
    logDir: '.tmp/log',
    token: 'tok',
    ...over,
  };
}

/** 在临时仓库内造齐入口/运行时文件，使前置存在性校验通过（不真正启动服务）。 */
function touchPrereq(repoRoot: string, cfg: LocalEngineConfig): void {
  const files = [
    cfg.bridgeEntry,
    cfg.platformEntry,
    path.join(cfg.runtimeRoot, 'lib', 'bin.js'),
    path.join(cfg.runtimeRoot, 'config', 'patch.yml'),
  ];
  for (const rel of files) {
    const full = path.join(repoRoot, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, '{}', 'utf8');
  }
}

describe('LocalEngineManager.ensureStarted 分支', () => {
  it('platform 已可达 → 判定外部实例，整栈跳过拉起，托管表为空', async () => {
    const repoRoot = makeRepoRoot();
    const manager = new LocalEngineManager();
    const outcome = await manager.ensureStarted(makeCfg(), repoRoot, '', true, 30_000, makeLogger(repoRoot));
    expect(outcome.spawned).toBe(false);
    expect(outcome.reason).toContain('外部实例');
    expect(manager.ownedPids).toEqual([]);
  });

  it('前置入口/运行时缺失 → 不拉进程，返回中文缺失原因，托管表为空', async () => {
    const repoRoot = makeRepoRoot();
    const manager = new LocalEngineManager();
    const outcome = await manager.ensureStarted(makeCfg(), repoRoot, '', false, 30_000, makeLogger(repoRoot));
    expect(outcome.spawned).toBe(false);
    expect(outcome.reason).toContain('前置缺失');
    expect(manager.ownedPids).toEqual([]);
  });

  it('前置齐备但缺少 DOUBAO_API_KEY → 不拉进程，托管表为空', async () => {
    const repoRoot = makeRepoRoot();
    const cfg = makeCfg();
    touchPrereq(repoRoot, cfg);
    const manager = new LocalEngineManager();
    const outcome = await manager.ensureStarted(cfg, repoRoot, '', false, 30_000, makeLogger(repoRoot));
    expect(outcome.spawned).toBe(false);
    expect(outcome.reason).toContain('DOUBAO_API_KEY');
    expect(manager.ownedPids).toEqual([]);
  });
});

describe('LocalEngineManager.stopOwned 回收路径', () => {
  it('托管表为空时停止为空操作，不抛错', async () => {
    const repoRoot = makeRepoRoot();
    const manager = new LocalEngineManager();
    await expect(manager.stopOwned(makeLogger(repoRoot))).resolves.toBeUndefined();
    expect(manager.ownedPids).toEqual([]);
  });
});
