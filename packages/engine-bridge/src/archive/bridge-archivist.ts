import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ArchiveHook, HookRestoreResult } from './port.js';

/** 桥内会话存档状态口径与 platform-core 对齐：idle | ok | failing。 */
export type BridgeArchiveStatus = 'idle' | 'ok' | 'failing';

/**
 * 桥内归档协调器：把三动作（turn 末归档 / 恢复 / out/ 产物上传）编排到注入的 ArchiveHook。
 *
 * 失败口径：所有异常在本层兜底捕获，只记日志与内部状态，不改变 turn 结果、不上抛；
 * 异步动作由 runner 在 turn 结束后 fire-and-forget 触发，不阻塞响应。
 */
export class BridgeArchivist {
  private readonly statuses = new Map<string, BridgeArchiveStatus>();

  constructor(private readonly hook: ArchiveHook) {}

  /** turn 末编排：先归档，再遍历 out/ 上传产物；两步相互独立，单步失败不影响另一步。 */
  async afterTurn(sessionId: string, cwd: string): Promise<void> {
    try {
      await this.hook.archive(sessionId);
      this.statuses.set(sessionId, 'ok');
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      console.warn(`[bridge-archive] archive 失败 ${sessionId}: ${msg(error)}`);
    }

    try {
      await this.uploadOutArtifacts(sessionId, cwd);
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      console.warn(`[bridge-archive] out/ 产物上传失败 ${sessionId}: ${msg(error)}`);
    }
  }

  /** 恢复动作（供分配链路经内部端点调用）；失败转 failing 状态并返回业务结果，不抛 5xx。 */
  async restore(sessionId: string, generation?: number): Promise<HookRestoreResult> {
    try {
      const result = await this.hook.restore(sessionId, generation);
      this.statuses.set(sessionId, result.restored ? 'ok' : 'failing');
      return result;
    } catch (error) {
      this.statuses.set(sessionId, 'failing');
      return { restored: false, message: msg(error) };
    }
  }

  getStatus(sessionId: string): BridgeArchiveStatus {
    return this.statuses.get(sessionId) ?? 'idle';
  }

  /** 遍历 <cwd>/out/ 全部文件，逐个调钩子上传；目录缺失视为无产物。 */
  private async uploadOutArtifacts(sessionId: string, cwd: string): Promise<void> {
    const outDir = path.join(cwd, 'out');
    if (!existsSync(outDir)) return;
    for (const absFile of walkFiles(outDir)) {
      const relPath = path.relative(outDir, absFile).split(path.sep).join('/');
      const data = readFileSync(absFile);
      await this.hook.uploadArtifact(sessionId, relPath, data);
    }
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as Array<{
      name: string;
      isDirectory(): boolean;
      isFile(): boolean;
    }>;
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs));
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
