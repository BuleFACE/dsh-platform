import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { createArchiveHook } from './archive/http-archive-hook.js';
import { NOOP_ARCHIVE_HOOK } from './archive/port.js';

describe('归档配置解析（契约 §1）', () => {
  it('缺省：enabled=true 但缺地址/令牌，wired=false，createArchiveHook 回落 NOOP', () => {
    const config = loadConfig({});
    expect(config.archive?.enabled).toBe(true);
    expect(config.archive?.wired).toBe(false);
    expect(createArchiveHook(config)).toBe(NOOP_ARCHIVE_HOOK);
  });

  it.each(['false', '0', 'off', 'FALSE'])('DSH_ARCHIVE_ENABLED=%s 显式关闭，回落 NOOP', (value) => {
    const config = loadConfig({ DSH_ARCHIVE_ENABLED: value });
    expect(config.archive?.enabled).toBe(false);
    expect(createArchiveHook(config)).toBe(NOOP_ARCHIVE_HOOK);
  });

  it('令牌回落 DSH_INTERNAL_TOKEN；DSH_ARCHIVE_INTERNAL_TOKEN 优先', () => {
    const fallback = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
      DSH_INTERNAL_TOKEN: 'fallback-token',
    });
    expect(fallback.archive?.internalToken).toBe('fallback-token');

    const prior = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
      DSH_ARCHIVE_INTERNAL_TOKEN: 'prior-token',
      DSH_INTERNAL_TOKEN: 'fallback-token',
    });
    expect(prior.archive?.internalToken).toBe('prior-token');
  });

  it('非 http(s) 协议视为未接线并标记 url-scheme', () => {
    const config = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'ftp://platform-core:3100',
      DSH_ARCHIVE_INTERNAL_TOKEN: 't',
    });
    expect(config.archive?.wired).toBe(false);
    expect(config.archive?.unwiredReason).toContain('url-scheme');
    expect(createArchiveHook(config)).toBe(NOOP_ARCHIVE_HOOK);
  });

  it('平台地址去尾斜杠；已接线时钩子为真实 HTTP 实现（非 NOOP）', () => {
    const config = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100/',
      DSH_ARCHIVE_INTERNAL_TOKEN: 'tok',
    });
    expect(config.archive?.wired).toBe(true);
    expect(config.archive?.platformUrl).toBe('http://platform-core.dsh-platform:3100');
    expect(createArchiveHook(config)).not.toBe(NOOP_ARCHIVE_HOOK);
  });

  it('上限、超时与额外忽略项按 env 解析', () => {
    const config = loadConfig({
      DSH_ARCHIVE_PLATFORM_URL: 'http://platform-core.dsh-platform:3100',
      DSH_ARCHIVE_INTERNAL_TOKEN: 'tok',
      DSH_ARCHIVE_TIMEOUT_MS: '1234',
      DSH_ARCHIVE_MAX_FILE_BYTES: '2048',
      DSH_ARCHIVE_MAX_FILES_PER_TURN: '5',
      DSH_ARCHIVE_EXCLUDE: 'vendor, secret.dat',
    });
    expect(config.archive?.timeoutMs).toBe(1234);
    expect(config.archive?.maxFileBytes).toBe(2048);
    expect(config.archive?.maxFilesPerTurn).toBe(5);
    expect(config.archive?.excludes).toEqual(['vendor', 'secret.dat']);
  });
});
