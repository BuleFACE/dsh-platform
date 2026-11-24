import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseEnvFile, toBool, toInt } from './config.js';

const tempDirs: string[] = [];

/**
 * 临时目录清理为尽力而为：本开发环境下 Node 对工作区临时文件的删除可能被
 * 安全软件静默拦截（unlink 不报错但文件仍在），清理失败不影响断言，直接忽略。
 */
function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // 清理失败留待系统/人工回收，不阻断测试结果
  }
}

function makePackageDir(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-desktop-cfg-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

describe('parseEnvFile', () => {
  it('跳过注释/空行，去除引号', () => {
    const parsed = parseEnvFile('# 注释\nFOO=bar\nQUX="baz"\nQUUX=\'123\'\n\n');
    expect(parsed).toEqual({ FOO: 'bar', QUX: 'baz', QUUX: '123' });
  });
});

describe('toBool / toInt', () => {
  it('布尔解析识别常见真值，空值回退', () => {
    expect(toBool('yes', false)).toBe(true);
    expect(toBool('false', true)).toBe(false);
    expect(toBool(undefined, true)).toBe(true);
  });

  it('整数解析非法值回退', () => {
    expect(toInt('3000', 1000)).toBe(3000);
    expect(toInt('abc', 1000)).toBe(1000);
    expect(toInt(undefined, 1000)).toBe(1000);
  });
});

describe('loadConfig 三层解析', () => {
  it('默认文件缺失时回退代码兜底值（回环地址 + 相对路径）', () => {
    const dir = makePackageDir({});
    const cfg = loadConfig({ packageDir: dir, env: {} });
    expect(cfg.portalUrl).toBe('http://127.0.0.1:3080');
    expect(cfg.coreUrl).toBe('http://127.0.0.1:3100');
    expect(cfg.autoStartCore).toBe(false);
    expect(cfg.coreSpawn.entry).toBe('packages/platform-core/dist/main.js');
    expect(cfg.coreSpawn.port).toBe(3110);
  });

  it('进程环境变量覆盖默认文件与本地 env 文件', () => {
    const dir = makePackageDir({
      'config/desktop.default.env': 'DSH_DESKTOP_PORTAL_URL=http://127.0.0.1:3080\nDSH_DESKTOP_CORE_PORT=3110\n',
      'desktop.local.env': 'DSH_DESKTOP_CORE_URL=http://127.0.0.1:3100\nDSH_DESKTOP_CORE_PORT=3120\n',
    });
    const cfg = loadConfig({
      packageDir: dir,
      env: { DSH_DESKTOP_CORE_PORT: '3130', DSH_DESKTOP_AUTO_START_CORE: '1' },
    });
    expect(cfg.coreSpawn.port).toBe(3130);
    expect(cfg.autoStartCore).toBe(true);
    // 本地文件覆盖默认文件
    expect(cfg.coreUrl).toBe('http://127.0.0.1:3100');
  });

  it('本地 env 文件覆盖提交默认文件，进程环境变量优先', () => {
    const dir = makePackageDir({
      'config/desktop.default.env': 'DSH_DESKTOP_POLL_INTERVAL_MS=1000\n',
      'desktop.local.env': 'DSH_DESKTOP_POLL_INTERVAL_MS=2000\n',
    });
    const fromFile = loadConfig({ packageDir: dir, env: {} });
    expect(fromFile.pollIntervalMs).toBe(2000);
    const fromEnv = loadConfig({ packageDir: dir, env: { DSH_DESKTOP_POLL_INTERVAL_MS: '3000' } });
    expect(fromEnv.pollIntervalMs).toBe(3000);
  });

  it('仓库根按 packages/desktop 上溯两级解析', () => {
    const dir = makePackageDir({});
    const cfg = loadConfig({ packageDir: dir, env: {} });
    expect(cfg.coreSpawn.repoRoot).toBe(path.resolve(dir, '..', '..'));
  });

  it('argv --smoke 与环境变量均可开启自检模式', () => {
    const dir = makePackageDir({});
    const byArg = loadConfig({ packageDir: dir, env: {}, argv: ['--smoke'] });
    expect(byArg.smoke).toBe(true);
    const byEnv = loadConfig({ packageDir: dir, env: { DSH_DESKTOP_SMOKE: 'yes' } });
    expect(byEnv.smoke).toBe(true);
  });
});
