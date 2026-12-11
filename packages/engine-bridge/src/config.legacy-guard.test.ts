import { describe, expect, it } from 'vitest';
import {
  evaluateLegacyHeadlessGuard,
  parseEngineChannel,
  LEGACY_HEADLESS_GUARD_GUIDANCE,
} from './config.js';

/**
 * B33-I10（C05）legacy headless 通道守卫单测：
 * - 未设置 / 假值 → 守卫不命中，启动路径与 v31 逐字一致（零行为变化）；
 * - `DSH_LEGACY_HEADLESS=1` → 命中守卫，当前 warn 级别，指引含 SDK 常驻宿主迁移口径；
 * - 非法取值仍由 `parseEngineChannel` fail-closed 抛错，既有口径不变；
 * - 纯函数：不改入参快照、不读真实 `process.env`。
 */
describe('legacy headless 通道守卫（B33-I10 / C05）', () => {
  it.each([
    ['未设置', {}],
    ['0', { DSH_LEGACY_HEADLESS: '0' }],
    ['false', { DSH_LEGACY_HEADLESS: 'false' }],
    ['off', { DSH_LEGACY_HEADLESS: 'off' }],
    ['空串', { DSH_LEGACY_HEADLESS: '' }],
    ['纯空白', { DSH_LEGACY_HEADLESS: '   ' }],
  ])('未请求 legacy → active=false，不触发守卫（%s）', (_label, env) => {
    const decision = evaluateLegacyHeadlessGuard(env as NodeJS.ProcessEnv);
    expect(decision.active).toBe(false);
    expect(decision.guidance).toBe(LEGACY_HEADLESS_GUARD_GUIDANCE);
  });

  it.each(['1', 'true', 'on'])('请求 legacy（%s）→ active=true，级别 warn', (raw) => {
    const decision = evaluateLegacyHeadlessGuard({ DSH_LEGACY_HEADLESS: raw });
    expect(decision.active).toBe(true);
    expect(decision.level).toBe('warn');
  });

  it('迁移指引覆盖 SDK 宿主口径：dsh-sdk-app / DSH_SDK_PROFILE / 顶层 patch 行 / session/resume', () => {
    expect(LEGACY_HEADLESS_GUARD_GUIDANCE).toContain('dsh-sdk-app');
    expect(LEGACY_HEADLESS_GUARD_GUIDANCE).toContain('DSH_SDK_PROFILE');
    expect(LEGACY_HEADLESS_GUARD_GUIDANCE).toContain('进程级顶层 patch 行');
    expect(LEGACY_HEADLESS_GUARD_GUIDANCE).toContain('session/resume');
    // 明确区分预设 profile 名，避免与 DSH_PRESET_PROFILE=headless 混用。
    expect(LEGACY_HEADLESS_GUARD_GUIDANCE).toContain('DSH_PRESET_PROFILE=headless');
  });

  it.each(['yes', '2', 'enable', 'disabled'])('非法取值 %s → 仍 fail-closed 抛错（既有口径不变）', (raw) => {
    expect(() => evaluateLegacyHeadlessGuard({ DSH_LEGACY_HEADLESS: raw })).toThrow(
      /DSH_LEGACY_HEADLESS 非法/,
    );
  });

  it('纯函数：不修改入参环境快照，结果与真实 process.env 无关', () => {
    const env: NodeJS.ProcessEnv = {};
    const before = { ...env };
    const decision = evaluateLegacyHeadlessGuard(env);
    expect(env).toEqual(before);
    expect(decision.active).toBe(false);
  });

  it('守卫谓词与 main.ts 装配闸门同向：默认 / 仅 SDK 开关不命中；仅 legacy 开关命中', () => {
    expect(evaluateLegacyHeadlessGuard({}).active).toBe(false);
    expect(evaluateLegacyHeadlessGuard({ DSH_SDK_HOST_ENABLED: '1' }).active).toBe(false);
    expect(evaluateLegacyHeadlessGuard({ DSH_LEGACY_HEADLESS: '1' }).active).toBe(true);
  });

  it('未命中守卫时通道解析结果与 v31 逐字一致（零行为变化对照）', () => {
    const env: NodeJS.ProcessEnv = {};
    const before = parseEngineChannel(env);
    const decision = evaluateLegacyHeadlessGuard(env);
    expect(decision.active).toBe(false);
    expect(parseEngineChannel(env)).toEqual(before);
  });
});
