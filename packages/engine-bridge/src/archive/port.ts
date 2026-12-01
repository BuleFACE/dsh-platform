/**
 * 桥侧存档钩子端口（内部三动作，不进对外契约）。
 *
 * 段 1 选择“注入端口”而非桥内 HTTP 客户端：
 * - bridge Pod 内保持零外部运行时依赖，不硬编码平台内网地址；
 * - 钩子实现可在单测中替换为 stub，失败隔离在钩子内部，不回流 turn 流；
 * - 段 2 接平台内部端点 / MinIO 时，新增实现注入即可，runner/HTTP 层不变。
 */

/** 产物上传结果；noop/未启用实现返回 null。 */
export interface HookArtifactResult {
  ref: string;
  deduplicated: boolean;
  /** 对端/本地计算的 sha256（hex），供 Pod 生命周期内本地去重。 */
  checksum?: string;
}

export interface HookRestoreResult {
  restored: boolean;
  generation?: number;
  message?: string;
}

export interface ArchiveHook {
  /** turn 末异步归档；失败由实现方记录，不得上抛阻断 turn。 */
  archive(sessionId: string): Promise<void>;
  /** 恢复会话工作区（供分配链路调用）。 */
  restore(sessionId: string, generation?: number): Promise<HookRestoreResult>;
  /** 上传会话工作区产物；内容去重由对端存储与桥内 checksum 集合共同负责。 */
  uploadArtifact(sessionId: string, relPath: string, data: Buffer): Promise<HookArtifactResult | null>;
}

/** 默认空实现：段 1 未接线平台存档后端时，三动作均为空操作。 */
export const NOOP_ARCHIVE_HOOK: ArchiveHook = {
  async archive(): Promise<void> {
    // no-op
  },
  async restore(): Promise<HookRestoreResult> {
    return { restored: false, message: 'archive hook 未接线' };
  },
  async uploadArtifact(): Promise<HookArtifactResult | null> {
    return null;
  },
};
