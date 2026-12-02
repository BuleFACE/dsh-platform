import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LocalEngineConfig } from './config.js';
import {
  buildBridgeEnv,
  buildPlatformEnv,
  readEngineCredentials,
  resolveLocalEngine,
} from './local-engine-env.js';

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
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-le-env-'));
  tempDirs.push(dir);
  return dir;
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

describe('resolveLocalEngine 路径解析', () => {
  it('相对路径相对 repoRoot 解析为绝对路径，并派生 bin.js / patch.yml', () => {
    const repoRoot = makeRepoRoot();
    const resolved = resolveLocalEngine(makeCfg(), repoRoot, '');
    expect(resolved.repoRoot).toBe(repoRoot);
    expect(resolved.bridgeEntryAbs).toBe(path.join(repoRoot, 'packages', 'engine-bridge', 'dist', 'main.js'));
    expect(resolved.platformEntryAbs).toBe(path.join(repoRoot, 'packages', 'platform-core', 'dist', 'main.js'));
    expect(resolved.binJsAbs).toBe(path.join(repoRoot, 'runtime', 'dsh', 'lib', 'bin.js'));
    expect(resolved.patchYmlAbs).toBe(path.join(repoRoot, 'runtime', 'dsh', 'config', 'patch.yml'));
    expect(resolved.workspaceAbs).toBe(path.join(repoRoot, '.tmp', 'ws'));
    expect(resolved.archiveAbs).toBe(path.join(repoRoot, '.tmp', 'arc'));
    expect(resolved.logDirAbs).toBe(path.join(repoRoot, '.tmp', 'log'));
  });

  it('Node 路径优先取本地段，缺失时回退 coreSpawn.nodePath；空值按 PATH 查找', () => {
    const repoRoot = makeRepoRoot();
    const withFallback = resolveLocalEngine(makeCfg({ nodePath: '' }), repoRoot, path.join(repoRoot, 'tools', 'node.exe'));
    expect(withFallback.nodeExe).toBe(path.join(repoRoot, 'tools', 'node.exe'));
    expect(withFallback.nodeDir).toBe(path.join(repoRoot, 'tools'));

    const direct = resolveLocalEngine(makeCfg({ nodePath: 'custom-node.exe' }), repoRoot, 'fallback-node.exe');
    expect(direct.nodeExe).toBe(path.join(repoRoot, 'custom-node.exe'));

    const bare = resolveLocalEngine(makeCfg({ nodePath: '' }), repoRoot, '');
    expect(bare.nodeExe).toBe('node');
    expect(bare.nodeDir).toBeNull();
  });
});

describe('buildBridgeEnv 桥环境契约', () => {
  it('指向便携 dsh（DSH_BIN/DSH_BIN_ARGS/DSH_PATCH_PATH），端口与存档回调指向门面', () => {
    const repoRoot = makeRepoRoot();
    const resolved = resolveLocalEngine(makeCfg(), repoRoot, '');
    const env = buildBridgeEnv(resolved, { doubaoApiKey: 'sk-test', adminToken: '' });

    expect(env.DSH_BRIDGE_PORT).toBe('8102');
    expect(env.DSH_BIN).toBe('node');
    expect(env.DSH_BIN_ARGS).toBe(`"${resolved.binJsAbs}"`);
    expect(env.DSH_PATCH_PATH).toBe(resolved.patchYmlAbs);
    expect(env.DSH_WORKSPACE_ROOT).toBe(resolved.workspaceAbs);
    expect(env.DSH_ARCHIVE_PLATFORM_URL).toBe('http://127.0.0.1:3112');
    expect(env.DSH_ARCHIVE_INTERNAL_TOKEN).toBe('tok');
    expect(env.DSH_INTERNAL_TOKEN).toBe('tok');
    expect(env.DSH_HOME).toBe(resolved.dshHomeAbs);
    expect(env.DSH_PERMISSION_MODE).toBe('workspace-write');
    expect(env.DSH_BRIDGE_PASSTHROUGH_ENV).toBe('DSH_HOME,DSH_PERMISSION_MODE');
    expect(env.DOUBAO_API_KEY).toBe('sk-test');
    // 临时目录隔离到可写 runtimeTmp，避免 spill EPERM
    expect(env.TEMP).toBe(resolved.runtimeTmpAbs);
    expect(env.TMP).toBe(resolved.runtimeTmpAbs);
    expect(env.TMPDIR).toBe(resolved.runtimeTmpAbs);
  });

  it('未提供密钥时不注入 DOUBAO_API_KEY（不回显、不伪造）', () => {
    const repoRoot = makeRepoRoot();
    const resolved = resolveLocalEngine(makeCfg(), repoRoot, '');
    const env = buildBridgeEnv(resolved, { doubaoApiKey: '', adminToken: '' });
    expect(env.DOUBAO_API_KEY).toBeUndefined();
  });
});

describe('buildPlatformEnv 门面环境契约', () => {
  it('resolver=static + adapter=dsh-bridge + baseUrl=桥地址，scheduler URL 显式置空', () => {
    const repoRoot = makeRepoRoot();
    const resolved = resolveLocalEngine(makeCfg(), repoRoot, '');
    const env = buildPlatformEnv(resolved, { doubaoApiKey: '', adminToken: 'adm-token' });

    expect(env.DSH_ENV).toBe('local');
    expect(env.DSH__SERVER__HOST).toBe('127.0.0.1');
    expect(env.DSH__SERVER__PORT).toBe('3112');
    expect(env.DSH__ENGINE__ADAPTER).toBe('dsh-bridge');
    expect(env.DSH__ENGINE__RESOLVER).toBe('static');
    expect(env.DSH__ENGINE__BASEURL).toBe('http://127.0.0.1:8102');
    expect(env.DSH__ENGINE__SCHEDULERURL).toBe('');
    expect(env.DSH__ENGINE__WORKSPACEROOT).toBe(resolved.workspaceAbs);
    expect(env.DSH__ARCHIVE__INTERNALTOKEN).toBe('tok');
    expect(env.DSH__ARCHIVE__STORE__LOCALPATH).toBe(resolved.archiveAbs);
    expect(env.DSH__ARCHIVE__WORKSPACEROOT).toBe(resolved.workspaceAbs);
    expect(env.DSH__ARCHIVE__STATEROOT).toBe(resolved.dshHomeAbs);
    expect(env.DSH__FACADE__APIKEY).toBe('tok');
    expect(env.DSH__AUDIT__ADMINTOKEN).toBe('adm-token');
    expect(env.TEMP).toBe(resolved.runtimeTmpAbs);
  });

  it('无管理员令牌时不注入审计令牌', () => {
    const repoRoot = makeRepoRoot();
    const resolved = resolveLocalEngine(makeCfg(), repoRoot, '');
    const env = buildPlatformEnv(resolved, { doubaoApiKey: '', adminToken: '' });
    expect(env.DSH__AUDIT__ADMINTOKEN).toBeUndefined();
  });
});

describe('readEngineCredentials 本地凭据文件读取', () => {
  it('从 config/engine.local.env 与 admin.local.env 读取，文件缺失返回空串', () => {
    const repoRoot = makeRepoRoot();
    expect(readEngineCredentials(repoRoot)).toEqual({ doubaoApiKey: '', adminToken: '' });

    mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
    writeFileSync(path.join(repoRoot, 'config', 'engine.local.env'), 'DOUBAO_API_KEY=sk-from-file\n', 'utf8');
    writeFileSync(path.join(repoRoot, 'config', 'admin.local.env'), 'DSH__AUDIT__ADMINTOKEN=adm-from-file\n', 'utf8');
    const cred = readEngineCredentials(repoRoot);
    expect(cred.doubaoApiKey).toBe('sk-from-file');
    expect(cred.adminToken).toBe('adm-from-file');
  });
});
