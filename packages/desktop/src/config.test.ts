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

describe('loadConfig 本地引擎段（localEngine）', () => {
  it('默认禁用且端口/路径为非冲突兜底值；不配置时行为与现状一致', () => {
    const dir = makePackageDir({});
    const cfg = loadConfig({ packageDir: dir, env: {} });
    expect(cfg.localEngine.enabled).toBe(false);
    expect(cfg.localEngine.host).toBe('127.0.0.1');
    expect(cfg.localEngine.bridgePort).toBe(8102);
    expect(cfg.localEngine.platformPort).toBe(3112);
    expect(cfg.localEngine.bridgeEntry).toBe('packages/engine-bridge/dist/main.js');
    expect(cfg.localEngine.platformEntry).toBe('packages/platform-core/dist/main.js');
    expect(cfg.localEngine.runtimeRoot).toBe('runtime/dsh');
    expect(cfg.localEngine.workspaceDir).toBe('.tmp/desktop-shell/local-engine/workspace');
    expect(cfg.localEngine.archiveDir).toBe('.tmp/desktop-shell/local-engine/archive-store');
    expect(cfg.localEngine.logDir).toBe('.tmp/desktop-shell/local-engine');
  });

  it('三层优先级：进程 env > 本地 env 文件 > 提交默认文件', () => {
    const dir = makePackageDir({
      'config/desktop.default.env':
        'DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT=8102\nDSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT=3112\n',
      'desktop.local.env': 'DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT=8103\nDSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT=3113\n',
    });
    const fromFile = loadConfig({ packageDir: dir, env: {} });
    expect(fromFile.localEngine.bridgePort).toBe(8103);
    expect(fromFile.localEngine.platformPort).toBe(3113);
    const fromEnv = loadConfig({
      packageDir: dir,
      env: { DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT: '8105', DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT: '3115' },
    });
    expect(fromEnv.localEngine.bridgePort).toBe(8105);
    expect(fromEnv.localEngine.platformPort).toBe(3115);
  });

  it('进程环境变量可启用本地引擎并覆盖主机/令牌', () => {
    const dir = makePackageDir({});
    const cfg = loadConfig({
      packageDir: dir,
      env: {
        DSH_DESKTOP_LOCAL_ENGINE_ENABLED: 'yes',
        DSH_DESKTOP_LOCAL_ENGINE_HOST: '127.0.0.1',
        DSH_DESKTOP_LOCAL_ENGINE_TOKEN: 'local-test-token',
      },
    });
    expect(cfg.localEngine.enabled).toBe(true);
    expect(cfg.localEngine.token).toBe('local-test-token');
  });

  it('非法端口回退默认值，不抛出', () => {
    const dir = makePackageDir({});
    const cfg = loadConfig({
      packageDir: dir,
      env: { DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT: 'abc', DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT: '-3' },
    });
    expect(cfg.localEngine.bridgePort).toBe(8102);
    expect(cfg.localEngine.platformPort).toBe(3112);
  });
});

describe('loadConfig 打包态（app.isPackaged）', () => {
  it('repoRoot 退化为用户目录，自管引擎入口/启动器/Node 路径置空，强制不自拉', () => {
    const pkgDir = makePackageDir({});
    const userDir = makePackageDir({});
    const cfg = loadConfig({
      packageDir: pkgDir,
      env: { DSH_DESKTOP_AUTO_START_CORE: '1' },
      packaged: true,
      userDataDir: userDir,
    });
    expect(cfg.packaged).toBe(true);
    expect(cfg.userDataDir).toBe(userDir);
    expect(cfg.coreSpawn.repoRoot).toBe(userDir);
    expect(cfg.autoStartCore).toBe(false);
    expect(cfg.coreSpawn.entry).toBe('');
    expect(cfg.coreSpawn.launcherCmd).toBe('');
    expect(cfg.coreSpawn.nodePath).toBe('');
    expect(cfg.coreSpawn.logDir).toBe(path.join(userDir, 'logs', 'core'));
    // 打包态本地引擎段强制禁用，入口/运行时根置空，目录退到用户目录
    expect(cfg.localEngine.enabled).toBe(false);
    expect(cfg.localEngine.bridgeEntry).toBe('');
    expect(cfg.localEngine.platformEntry).toBe('');
    expect(cfg.localEngine.nodePath).toBe('');
    expect(cfg.localEngine.runtimeRoot).toBe('');
    expect(cfg.localEngine.logDir).toBe(path.join(userDir, 'logs', 'local-engine'));
  });

  it('打包态本地覆盖文件从用户目录读取，默认文件仍从包目录读取', () => {
    const pkgDir = makePackageDir({
      'config/desktop.default.env': 'DSH_DESKTOP_PORTAL_URL=http://127.0.0.1:3080\n',
    });
    const userDir = makePackageDir({
      'desktop.local.env': 'DSH_DESKTOP_CORE_URL=http://127.0.0.1:3100\n',
    });
    const cfg = loadConfig({ packageDir: pkgDir, env: {}, packaged: true, userDataDir: userDir });
    expect(cfg.portalUrl).toBe('http://127.0.0.1:3080');
    expect(cfg.coreUrl).toBe('http://127.0.0.1:3100');
  });

  it('打包态门户/服务地址仍可被进程环境变量覆盖', () => {
    const pkgDir = makePackageDir({});
    const userDir = makePackageDir({});
    const cfg = loadConfig({
      packageDir: pkgDir,
      env: { DSH_DESKTOP_PORTAL_URL: 'http://portal.intranet:3080', DSH_DESKTOP_CORE_URL: 'http://core.intranet:3100' },
      packaged: true,
      userDataDir: userDir,
    });
    expect(cfg.portalUrl).toBe('http://portal.intranet:3080');
    expect(cfg.coreUrl).toBe('http://core.intranet:3100');
  });
});
