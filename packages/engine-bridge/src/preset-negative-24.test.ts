/**
 * 24 批 3-5 · 预设负向健壮性用例：空/畸形/超长 preset id 必须在入口被白名单拦截（400 语义），
 * 不得进入子进程 argv；显式指定不存在的 driver 路径按 failed 回落而非 ENOENT 崩溃。
 */
import { describe, expect, it } from 'vitest';
import { PRESET_ID_RE, createDriverPresetClient } from './preset.js';

describe('3-5 预设负向健壮性', () => {
  it('空串 id 被白名单拒绝', () => {
    expect(PRESET_ID_RE.test('')).toBe(false);
  });

  it('畸形 id（路径穿越/空格/unicode）被拒绝', () => {
    for (const bad of ['../evil', 'a b', 'a/b', '中文', '-lead', 'a'.repeat(64) + '￥']) {
      expect(PRESET_ID_RE.test(bad)).toBe(false);
    }
  });

  it('超长 id（>64）被拒绝，合法长度放行', () => {
    expect(PRESET_ID_RE.test('x'.repeat(65))).toBe(false);
    expect(PRESET_ID_RE.test('x'.repeat(64))).toBe(true);
  });

  it('driver 入口显式不存在 → mount 回落 failed（不 spawn、不抛 ENOENT）', async () => {
    const client = createDriverPresetClient(
      {
        enabled: true,
        runtimeDir: process.cwd(),
        profile: 'headless',
        home: '',
        driverEntry: './definitely-missing-driver.mjs',
        timeoutMs: 1000,
      } as never,
      { spawnImpl: () => { throw new Error('spawn 不应被调用'); } },
    );
    const out = await client.mount({ sessionId: 's1', presetId: 'p1', resume: false, cwd: process.cwd() });
    expect(out.mounted).toBe(false);
    expect(out.status).toBe('failed');
    expect(String(out.detail)).toContain('未定位');
  });
});
