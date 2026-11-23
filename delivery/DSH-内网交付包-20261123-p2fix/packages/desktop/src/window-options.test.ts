import { describe, expect, it } from 'vitest';
import { DEFAULT_SHELL_CONFIG, buildWindowOptions } from './window-options.js';

describe('desktop 外壳窗口选项', () => {
  it('默认配置生成合规的安全基线', () => {
    const options = buildWindowOptions();
    expect(options.width).toBe(DEFAULT_SHELL_CONFIG.width);
    expect(options.webPreferences.nodeIntegration).toBe(false);
    expect(options.webPreferences.contextIsolation).toBe(true);
    expect(options.webPreferences.sandbox).toBe(true);
  });

  it('支持自定义尺寸', () => {
    const options = buildWindowOptions({ ...DEFAULT_SHELL_CONFIG, width: 1600, title: '测试' });
    expect(options.width).toBe(1600);
    expect(options.title).toBe('测试');
  });
});
