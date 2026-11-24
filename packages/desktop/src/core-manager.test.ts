import { describe, expect, it } from 'vitest';
import { matchesIdentity, parseNewPid } from './core-manager.js';

describe('parseNewPid 启动器 PID 解析', () => {
  it('解析标准 NEW_PID=<pid> 行', () => {
    expect(parseNewPid('NEW_PID=12345')).toBe(12345);
    expect(parseNewPid('日志前缀 NEW_PID= 6789 后缀')).toBe(6789);
  });

  it('非法/缺失返回 null', () => {
    expect(parseNewPid('NEW_PID=abc')).toBeNull();
    expect(parseNewPid('pid=12345')).toBeNull();
    expect(parseNewPid('')).toBeNull();
  });
});

describe('matchesIdentity PID 身份校验', () => {
  const entry = 'packages/platform-core/dist/main.js';

  it('进程名与命令行入口均匹配 → 允许终止', () => {
    expect(matchesIdentity('node.exe', 'node packages/platform-core/dist/main.js', entry)).toBe(true);
    expect(matchesIdentity('node', 'repo/packages/platform-core/dist/main.js', entry)).toBe(true);
  });

  it('进程名不符 → 拒绝（fail-safe）', () => {
    expect(matchesIdentity('powershell.exe', 'node packages/platform-core/dist/main.js', entry)).toBe(false);
  });

  it('命令行不含入口标记 → 拒绝，避免 PID 复用误杀', () => {
    expect(matchesIdentity('node.exe', 'node packages/portal/server.js', entry)).toBe(false);
  });

  it('入口标记为空 → 拒绝', () => {
    expect(matchesIdentity('node.exe', 'node anything.js', '')).toBe(false);
  });
});
