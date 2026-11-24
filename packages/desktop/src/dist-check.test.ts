import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { missingDistModules, REQUIRED_DIST_MODULES } from './dist-check.js';

const tempDirs: string[] = [];

/**
 * 临时目录清理为尽力而为：本开发环境下 Node 对工作区临时文件的删除可能被
 * 安全软件静默拦截（unlink 不报错但文件仍在），清理失败不影响断言，直接忽略。
 */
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

describe('dist 产物完整性校验', () => {
  it('产物齐全时返回空清单', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dsh-dist-'));
    tempDirs.push(dir);
    for (const moduleName of REQUIRED_DIST_MODULES) writeFileSync(path.join(dir, moduleName), '{}');
    expect(missingDistModules(dir)).toEqual([]);
  });

  it('缺模块时返回缺失清单', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dsh-dist-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'main.js'), '{}');
    const missing = missingDistModules(dir);
    expect(missing).toContain('config.js');
    expect(missing).toContain('preload.js');
    expect(missing).not.toContain('main.js');
  });
});
