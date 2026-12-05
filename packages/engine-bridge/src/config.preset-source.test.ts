import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('预设源配置解析（B30-I22）', () => {
  it('缺省：地址/令牌均空，wired=false，原因同时标 platform-url 与 internal-token', () => {
    const config = loadConfig({});
    expect(config.presetSource?.wired).toBe(false);
    expect(config.presetSource?.unwiredReason).toBe('platform-url,internal-token');
    expect(config.presetSource?.platformUrl).toBe('');
    expect(config.presetSource?.internalToken).toBe('');
  });

  it('地址优先 DSH_PRESET_SOURCE_URL；缺省回落 DSH_ARCHIVE_PLATFORM_URL', () => {
    const fallback = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
      DSH_INTERNAL_TOKEN: 'tok',
    });
    expect(fallback.presetSource?.platformUrl).toBe('http://platform-core.dsh-platform:3100');

    const prior = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://preset-source:3100',
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
      DSH_INTERNAL_TOKEN: 'tok',
    });
    expect(prior.presetSource?.platformUrl).toBe('http://preset-source:3100');
  });

  it('平台地址去尾斜杠；非 http(s) 协议判未接线并标 url-scheme', () => {
    const trimmed = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://platform-core:3100/',
      DSH_INTERNAL_TOKEN: 'tok',
    });
    expect(trimmed.presetSource?.platformUrl).toBe('http://platform-core:3100');
    expect(trimmed.presetSource?.wired).toBe(true);

    const badScheme = loadConfig({
      DSH_PRESET_SOURCE_URL: 'ftp://platform-core:3100',
      DSH_INTERNAL_TOKEN: 'tok',
    });
    expect(badScheme.presetSource?.wired).toBe(false);
    expect(badScheme.presetSource?.unwiredReason).toContain('url-scheme');
  });

  it('有地址缺令牌判未接线并标 internal-token；令牌纯空白按空处理', () => {
    const noToken = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://platform-core:3100',
    });
    expect(noToken.presetSource?.wired).toBe(false);
    expect(noToken.presetSource?.unwiredReason).toBe('internal-token');

    const blankToken = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://platform-core:3100',
      DSH_INTERNAL_TOKEN: '   ',
    });
    expect(blankToken.presetSource?.wired).toBe(false);
    expect(blankToken.presetSource?.internalToken).toBe('');
  });

  it('超时按 DSH_PRESET_SOURCE_TIMEOUT_MS 解析，缺省 5000ms；合法接线时令牌透传', () => {
    const config = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://platform-core:3100',
      DSH_INTERNAL_TOKEN: 'tok',
      DSH_PRESET_SOURCE_TIMEOUT_MS: '1234',
    });
    expect(config.presetSource?.wired).toBe(true);
    expect(config.presetSource?.timeoutMs).toBe(1234);
    expect(config.presetSource?.internalToken).toBe('tok');

    const defaultTimeout = loadConfig({
      DSH_PRESET_SOURCE_URL: 'http://platform-core:3100',
      DSH_INTERNAL_TOKEN: 'tok',
    });
    expect(defaultTimeout.presetSource?.timeoutMs).toBe(5_000);
  });
});
