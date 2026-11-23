import { describe, expect, it, vi } from 'vitest';
import { assertMinioStoreBootstrap } from './archive.module.js';

describe('IMP-10：MinIO secretRef-only 启动守卫', () => {
  it('非 local 环境 secretRef-only 直接拒启', () => {
    expect(() =>
      assertMinioStoreBootstrap({ accessKey: '', secretKey: '', secretRef: 'dsh-minio-creds' }, 'prod'),
    ).toThrow(/secretRef/);
  });

  it('local 环境 secretRef-only 放行并打 WARN 占位', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() =>
      assertMinioStoreBootstrap({ accessKey: '', secretKey: '', secretRef: 'dsh-minio-creds' }, 'local'),
    ).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('内联 AK/SK 齐备时放行，不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() =>
      assertMinioStoreBootstrap({ accessKey: 'ak', secretKey: 'sk', secretRef: '' }, 'prod'),
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
