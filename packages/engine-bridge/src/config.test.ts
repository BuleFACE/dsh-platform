import { describe, expect, it } from 'vitest';
import { loadConfig, parseEngineChannel } from './config.js';

/**
 * 引擎命令 env 契约单测：
 * - DSH_BIN：可执行文件，单元素不分词；缺省 / 空串 / 纯空白 → 'dsh'。
 * - DSH_BIN_ARGS：固定前缀参数，空白分隔 + 引号包裹；非法形态直接抛错。
 * 向后兼容：不设 DSH_BIN_ARGS 时，DSH_BIN=dsh 与改动前逐字段一致。
 */
describe('引擎命令配置（DSH_BIN / DSH_BIN_ARGS）', () => {
  it('缺省环境：dshCommand 为 ["dsh"]，其余字段取内置默认值', () => {
    const config = loadConfig({});
    expect(config.dshCommand).toEqual(['dsh']);
    expect(config.port).toBe(8100);
    expect(config.patchPath).toBe('/opt/dsh/patch.yml');
    expect(config.workspaceRoot).toBe('/workspace');
    expect(config.idleTimeoutMs).toBe(120_000);
    expect(config.maxBodyBytes).toBe(1_048_576);
    expect(config.internalToken).toBe('');
    expect(config.mcp).toBeUndefined();
  });

  it.each([
    ['未设置', undefined],
    ['空串', ''],
    ['纯空白', '   '],
  ])('DSH_BIN %s → 回落默认 dsh（与改动前一致）', (_label, value) => {
    const config = loadConfig({ DSH_BIN: value });
    expect(config.dshCommand).toEqual(['dsh']);
  });

  it('仅设置 DSH_BIN（命令名 / 绝对路径）：单元素原样保留，不带任何前缀参数', () => {
    const byName = loadConfig({ DSH_BIN: 'dsh' });
    expect(byName.dshCommand).toEqual(['dsh']);

    const byPath = loadConfig({ DSH_BIN: '/usr/local/bin/dsh' });
    expect(byPath.dshCommand).toEqual(['/usr/local/bin/dsh']);
  });

  it('DSH_BIN 含空格的 Windows 绝对路径：不做分词，整段作为可执行文件', () => {
    const config = loadConfig({ DSH_BIN: 'C:\\Program Files\\nodejs\\node.exe' });
    expect(config.dshCommand).toEqual(['C:\\Program Files\\nodejs\\node.exe']);
  });

  it('无引号多前缀参数：按空白切分为多个 argv 元素', () => {
    const config = loadConfig({
      DSH_BIN: 'node',
      DSH_BIN_ARGS: '--experimental-modules dist/cli.js --headless',
    });
    expect(config.dshCommand).toEqual([
      'node',
      '--experimental-modules',
      'dist/cli.js',
      '--headless',
    ]);
  });

  it('双引号包裹含空格路径：空格保留在同一参数内，不被切分', () => {
    const config = loadConfig({
      DSH_BIN: 'C:\\Program Files\\nodejs\\node.exe',
      DSH_BIN_ARGS: '"C:\\Program Files\\my app\\dsh 入口.js" --headless',
    });
    expect(config.dshCommand).toEqual([
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files\\my app\\dsh 入口.js',
      '--headless',
    ]);
  });

  it('单引号包裹含空格路径：与双引号同义，内部原样保留', () => {
    const config = loadConfig({
      DSH_BIN: 'node',
      DSH_BIN_ARGS: "'C:\\Program Files\\my app\\entry.js' --profile headless",
    });
    expect(config.dshCommand).toEqual([
      'node',
      'C:\\Program Files\\my app\\entry.js',
      '--profile',
      'headless',
    ]);
  });

  it('双引号内反斜杠转义：\\" 与 \\\\ 按字面字符保留', () => {
    const config = loadConfig({
      DSH_BIN: 'node',
      DSH_BIN_ARGS: '"C:\\Users\\me\\dir with\\"quote\\x" a\\ b',
    });
    expect(config.dshCommand).toEqual([
      'node',
      'C:\\Users\\me\\dir with"quote\\x',
      'a b',
    ]);
  });

  it('混合形态：引号片段、无引号片段、转义空格混排，元素顺序与数量正确', () => {
    const config = loadConfig({
      DSH_BIN: 'C:\\Program Files\\nodejs\\node.exe',
      DSH_BIN_ARGS: '--max-old-space-size=2048 "C:\\Program Files\\my app\\cli.js" -c app.conf',
    });
    expect(config.dshCommand).toEqual([
      'C:\\Program Files\\nodejs\\node.exe',
      '--max-old-space-size=2048',
      'C:\\Program Files\\my app\\cli.js',
      '-c',
      'app.conf',
    ]);
  });

  it('DSH_BIN_ARGS 缺省 / 空串 / 纯空白：无前缀参数，dshCommand 仅含可执行文件', () => {
    for (const args of [undefined, '', '   ']) {
      const config = loadConfig({ DSH_BIN: 'dsh', DSH_BIN_ARGS: args });
      expect(config.dshCommand).toEqual(['dsh']);
    }
  });

  it('未加引号的正斜杠路径（Windows 推荐写法，无空格）：原样保留，不报错', () => {
    const config = loadConfig({ DSH_BIN: 'node', DSH_BIN_ARGS: 'C:/tools/app.js --headless' });
    expect(config.dshCommand).toEqual(['node', 'C:/tools/app.js', '--headless']);
  });

  it.each([
    ['双引号未闭合', '--foo "bar baz'],
    ['单引号未闭合', "--foo 'bar baz"],
    ['末尾悬空反斜杠', 'foo bar\\'],
    ['空双引号片段', '"" --bar'],
    ['空单引号片段', "'' --bar"],
    ['未加引号的 Windows 反斜杠路径', 'C:\\Program Files\\app.js'],
  ])('非法配置（%s）：直接抛错，不静默降级', (_label, rawArgs) => {
    expect(() => loadConfig({ DSH_BIN: 'dsh', DSH_BIN_ARGS: rawArgs })).toThrow(/DSH_BIN_ARGS 非法/);
  });

  it('向后兼容：仅 DSH_BIN=dsh 与缺省环境逐字段一致（除命令外无任何差异）', () => {
    const baseline = loadConfig({});
    const explicit = loadConfig({ DSH_BIN: 'dsh' });
    expect(explicit).toEqual(baseline);
  });
});

/**
 * 引擎主通道开关（B30-I14：headless 撤出主路径）。
 * 默认主通道 = SDK 常驻 base 进程；DSH_LEGACY_HEADLESS=1 为显式回退，优先级高于 SDK 开关。
 */
describe('引擎主通道开关（DSH_SDK_HOST_ENABLED / DSH_LEGACY_HEADLESS）', () => {
  it.each([
    ['两开关都不给', {}, 'sdk-host', false, false],
    ['仅给 SDK 开关', { DSH_SDK_HOST_ENABLED: '1' }, 'sdk-host', true, false],
    ['仅给 legacy 回退开关', { DSH_LEGACY_HEADLESS: '1' }, 'legacy-headless', false, true],
    ['两个开关同时给', { DSH_SDK_HOST_ENABLED: '1', DSH_LEGACY_HEADLESS: '1' }, 'legacy-headless', true, true],
  ])('组合 %s → mode=%s（sdkRequested=%s，legacyRequested=%s）', (_label, env, mode, sdk, legacy) => {
    const channel = parseEngineChannel(env as NodeJS.ProcessEnv);
    expect(channel.mode).toBe(mode);
    expect(channel.sdkHostRequested).toBe(sdk);
    expect(channel.legacyHeadlessRequested).toBe(legacy);
  });

  it.each(['1', 'true', 'on', 'TRUE', 'On'])('SDK 开关真值取值 %s → sdkHostRequested=true', (raw) => {
    expect(parseEngineChannel({ DSH_SDK_HOST_ENABLED: raw }).sdkHostRequested).toBe(true);
  });

  it.each(['0', 'false', 'off', 'OFF'])('SDK 开关假值取值 %s → sdkHostRequested=false', (raw) => {
    expect(parseEngineChannel({ DSH_SDK_HOST_ENABLED: raw }).sdkHostRequested).toBe(false);
  });

  it.each(['1', 'true', 'on'])('legacy 开关真值取值 %s → legacyHeadlessRequested=true', (raw) => {
    expect(parseEngineChannel({ DSH_LEGACY_HEADLESS: raw }).legacyHeadlessRequested).toBe(true);
  });

  it.each(['0', 'false', 'off'])('legacy 开关假值取值 %s → legacyHeadlessRequested=false', (raw) => {
    expect(parseEngineChannel({ DSH_LEGACY_HEADLESS: raw }).legacyHeadlessRequested).toBe(false);
  });

  it('未设置 / 空串 / 纯空白 → 两个开关均按 false 解析', () => {
    for (const env of [{}, { DSH_SDK_HOST_ENABLED: '' }, { DSH_LEGACY_HEADLESS: '   ' }]) {
      const channel = parseEngineChannel(env as NodeJS.ProcessEnv);
      expect(channel.sdkHostRequested).toBe(false);
      expect(channel.legacyHeadlessRequested).toBe(false);
      expect(channel.mode).toBe('sdk-host');
    }
  });

  it.each(['yes', '2', 'enable', 'disabled'])('非法开关取值 %s → fail-closed 抛错，不静默降级', (raw) => {
    expect(() => parseEngineChannel({ DSH_SDK_HOST_ENABLED: raw })).toThrow(/DSH_SDK_HOST_ENABLED 非法/);
    expect(() => parseEngineChannel({ DSH_LEGACY_HEADLESS: raw })).toThrow(/DSH_LEGACY_HEADLESS 非法/);
  });

  it('纯函数：不修改入参环境快照，结果与真实 process.env 无关', () => {
    const env: NodeJS.ProcessEnv = {};
    const before = { ...env };
    const channel = parseEngineChannel(env);
    expect(env).toEqual(before);
    expect(channel.mode).toBe('sdk-host');
    // 入参未携带的键不得从真实环境兜底读取：显式传空快照即缺省口径。
    expect(channel.sdkHostRequested).toBe(false);
    expect(channel.legacyHeadlessRequested).toBe(false);
  });

  it('进程级装配决策（main.ts 闸门口径）：默认 env 装配 SDK 常驻宿主；DSH_LEGACY_HEADLESS=1 回退 legacy 不装配', () => {
    // 与 main.ts 闸门同一谓词：parseEngineChannel(process.env).mode === 'sdk-host' 才装配 SdkHost。
    const defaultChannel = parseEngineChannel({});
    expect(defaultChannel.mode === 'sdk-host').toBe(true);
    expect(defaultChannel.mode).toBe('sdk-host');

    const legacyChannel = parseEngineChannel({ DSH_LEGACY_HEADLESS: '1' });
    expect(legacyChannel.mode === 'sdk-host').toBe(false);
    expect(legacyChannel.mode).toBe('legacy-headless');
  });
});
