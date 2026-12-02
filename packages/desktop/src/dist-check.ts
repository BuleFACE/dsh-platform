import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 编译产物完整性校验（P0 弹窗收口 ①）。
 * 启动 Electron 前必须确认 dist 下主进程所需模块齐全；
 * 缺任何一个都在进 Electron 之前以中文报错退出，避免模块加载阶段 require 缺失
 * 触发 Electron 默认的英文 “A javascript error occurred in the main process” 对话框。
 */

export const REQUIRED_DIST_MODULES = [
  'config.js',
  'health.js',
  'core-manager.js',
  'local-engine-env.js',
  'local-engine-manager.js',
  'status-view.js',
  'wait-page.js',
  'window-options.js',
  'menu.js',
  'logger.js',
  'preload.js',
  'shared.js',
  'dist-check.js',
  'main.js',
] as const;

/** 返回缺失的模块文件名清单（齐全时返回空数组）。 */
export function missingDistModules(distDir: string): string[] {
  return REQUIRED_DIST_MODULES.filter((moduleName) => !existsSync(path.join(distDir, moduleName)));
}
