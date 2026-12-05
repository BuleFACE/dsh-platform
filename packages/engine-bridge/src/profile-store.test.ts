import { afterEach, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renderProfilePatch, type ProviderRoute, type RenderOrgConfig, type RenderPreset } from './profile-render.js';
import {
  ProfileStore,
  type PersistPatchRequest,
  type ProcessRestarter,
  type ProfileStoreFs,
  type RestartAction,
  type RestartResult,
} from './profile-store.js';
import type { PoolKey } from './sdk-host.js';

const ROUTES: ProviderRoute[] = [
  { route: 'echo', provider: 'echo', models: ['echo-model'] },
];

const ORG: RenderOrgConfig = {
  orgId: 'org-1',
  name: '演示组织',
  responsibilities: '平台运维',
};

function makePreset(overrides: Partial<RenderPreset> = {}): RenderPreset {
  return {
    presetId: 'ps_demo',
    name: '演示管家',
    systemPrompt: '你是演示管家。',
    model: 'echo-model',
    plugins: [],
    ...overrides,
  };
}

function renderRequest(plugins: RenderPreset['plugins'] = []): PersistPatchRequest {
  const result = renderProfilePatch(makePreset({ plugins }), ORG, ROUTES);
  return { result, modelRoute: 'echo' };
}

function makeDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'bridge-profile-store-'));
}

interface RestarterSpy {
  calls: PoolKey[];
  restarter: ProcessRestarter;
}

function fakeRestarter(action: RestartAction = 'restarted'): RestarterSpy {
  const calls: PoolKey[] = [];
  const restarter: ProcessRestarter = (key) => {
    calls.push({ ...key });
    const result: RestartResult = { action, poolKey: key };
    return result;
  };
  return { calls, restarter };
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ProfileStore · 增量落盘', () => {
  it('文件不存在：首落盘写入受管区段，记 revision 并按池键触发重启', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const spy = fakeRestarter();
    const store = new ProfileStore({ restarter: spy.restarter, now: () => Date.now() });
    const request = renderRequest([
      {
        name: 'memory',
        package: '@deepseek-ai/dsh-mcp-client',
        config: { transport: 'streamable-http', url: 'https://mem.local' },
      },
    ]);

    const outcome = await store.persist(request, patchPath);

    expect(outcome.status).toBe('created');
    expect(outcome.poolKey).toEqual({ profile: '演示管家@echo', modelRoute: 'echo' });
    expect(outcome.activation).toBe('restart-required');
    expect(outcome.restart?.action).toBe('restarted');
    expect(spy.calls).toEqual([{ profile: '演示管家@echo', modelRoute: 'echo' }]);

    const text = readFileSync(patchPath, 'utf8');
    expect(text).toContain('# dsh-store: begin profile="演示管家@echo"');
    expect(text).toContain(`revision="${outcome.revision}"`);
    expect(text).toContain('# dsh-store: end profile="演示管家@echo"');
    expect(text).toContain('- id: "mcp-memory"');
    // revision 即渲染产物的 sha256，可核验。
    expect(outcome.revision).toBe(createHash('sha256').update(request.result.patchYamlText, 'utf8').digest('hex'));
    expect(store.readRevision(patchPath, '演示管家@echo')).toBe(outcome.revision);
  });

  it('已有手写段：落盘后注释、无关插件行、空行逐字保留，仅受管区段被写入', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const handWritten = [
      '# 手工维护的头部注释',
      '- id: hand-written-entry',
      '  name: "@dsh/manual"',
      '  config:',
      '    enabled: true',
      '',
      '# 尾部注释',
      '',
    ].join('\n');
    writeFileSync(patchPath, handWritten, 'utf8');

    const store = new ProfileStore({ restarter: fakeRestarter().restarter });
    const outcome = await store.persist(renderRequest(), patchPath);

    expect(outcome.status).toBe('written');
    const text = readFileSync(patchPath, 'utf8');
    for (const kept of [
      '# 手工维护的头部注释',
      '- id: hand-written-entry',
      '  name: "@dsh/manual"',
      '  config:',
      '    enabled: true',
      '# 尾部注释',
    ]) {
      expect(text).toContain(kept);
    }
    // 手写条目只出现一次，未被复制进受管区段。
    expect(text.split('hand-written-entry')).toHaveLength(2);
  });

  it('幂等：同输入二次落盘无 diff、不触发重启', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const spy = fakeRestarter();
    const store = new ProfileStore({ restarter: spy.restarter });
    const request = renderRequest();

    const first = await store.persist(request, patchPath);
    const before = readFileSync(patchPath, 'utf8');
    const second = await store.persist(request, patchPath);

    expect(first.status).toBe('created');
    expect(second.status).toBe('up-to-date');
    expect(second.revision).toBe(first.revision);
    expect(second.restart).toBeNull();
    expect(readFileSync(patchPath, 'utf8')).toBe(before);
    expect(spy.calls).toHaveLength(1);
  });

  it('产物变更：替换本预设受管区段，旧插件行退场、新手插件行进入，手写段保留', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const spy = fakeRestarter();
    const store = new ProfileStore({ restarter: spy.restarter });

    const first = renderRequest([
      {
        name: 'memory',
        package: '@deepseek-ai/dsh-mcp-client',
        config: { transport: 'streamable-http', url: 'https://mem.local' },
      },
    ]);
    await store.persist(first, patchPath);

    const second = renderRequest([
      {
        name: 'kb',
        package: '@deepseek-ai/dsh-mcp-client',
        config: { transport: 'streamable-http', url: 'https://kb.local' },
      },
    ]);
    const outcome = await store.persist(second, patchPath);

    expect(outcome.status).toBe('written');
    expect(spy.calls).toHaveLength(2);
    const text = readFileSync(patchPath, 'utf8');
    expect(text).not.toContain('"mcp-memory"');
    expect(text).toContain('"mcp-kb"');
    expect(store.readRevision(patchPath, '演示管家@echo')).toBe(outcome.revision);
  });

  it('池内无该键：记 not-in-pool，不自造旁路拉起', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const spy = fakeRestarter('not-in-pool');
    const store = new ProfileStore({ restarter: spy.restarter });

    const outcome = await store.persist(renderRequest(), patchPath);

    expect(outcome.status).toBe('created');
    expect(outcome.restart?.action).toBe('not-in-pool');
    expect(spy.calls).toEqual([{ profile: '演示管家@echo', modelRoute: 'echo' }]);
  });

  it('未注入 restarter：落盘成功，restart 为 null（接线归 I13）', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const store = new ProfileStore();

    const outcome = await store.persist(renderRequest(), patchPath);

    expect(outcome.status).toBe('created');
    expect(outcome.restart).toBeNull();
  });

  it('入参非法：profileName 或 modelRoute 为空抛 INVALID_ARGUMENT', async () => {
    const store = new ProfileStore();
    await expect(
      store.persist({ result: { profileName: ' ', patchYamlText: 'x' }, modelRoute: 'echo' }, 'x.yml'),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      store.persist({ result: { profileName: 'p@r', patchYamlText: 'x' }, modelRoute: ' ' }, 'x.yml'),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('ProfileStore · 失败安全', () => {
  it('rename 异常：原文件逐字保留、临时文件清理、备份已留，抛 PERSIST_FAILED', async () => {
    const dir = makeDir();
    dirs.push(dir);
    const patchPath = path.join(dir, 'cordis.patch.yml');
    const original = '# 原有手写内容\n- id: hand-written-entry\n  name: "@dsh/manual"\n';
    writeFileSync(patchPath, original, 'utf8');

    const failingFs: ProfileStoreFs = {
      exists: (p) => existsSync(p),
      read: (p) => readFileSync(p, 'utf8'),
      writeTmp: (p, c) => writeFileSync(p, c, 'utf8'),
      rename: () => {
        throw new Error('rename boom');
      },
      backup: (target, backupPath) => copyFileSync(target, backupPath),
      ensureDir: (dirValue) => mkdirSync(dirValue, { recursive: true }),
      remove: (p) => rmSync(p, { force: true }),
    };
    const store = new ProfileStore({ fs: failingFs });

    await expect(store.persist(renderRequest(), patchPath)).rejects.toMatchObject({
      code: 'PERSIST_FAILED',
    });

    // 原文件未被破坏；备份已在写前留下；目录内无残留临时文件。
    expect(readFileSync(patchPath, 'utf8')).toBe(original);
    expect(readFileSync(`${patchPath}.bak`, 'utf8')).toBe(original);
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toHaveLength(0);
  });
});
