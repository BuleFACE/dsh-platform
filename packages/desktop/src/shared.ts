/** 主进程 ↔ 渲染进程（等待页）共享的状态契约。 */

/**
 * waiting  连接中/启动中（等待轮询）
 * ready    本壳自管实例已就绪，即将进入门户
 * external 外部实例运行中（本壳不拉起、不停止）
 * error    超时/失败，中文错误文案 + 重试按钮
 */
export type ShellPhase = 'waiting' | 'ready' | 'external' | 'error';

/** 服务归属：unknown 尚未探测 / external 外部已在跑 / owned 本壳自管 / none 未拉起 */
export type CoreSource = 'unknown' | 'external' | 'owned' | 'none';

export interface ShellStatus {
  phase: ShellPhase;
  source: CoreSource;
  coreUrl: string;
  portalUrl: string;
  message: string;
  healthzRaw: string;
  adapter: string;
  ownedPids: number[];
  /** 是否允许在本入口停止本地服务（仅 owned 为 true） */
  stopAllowed: boolean;
  elapsedMs: number;
}
