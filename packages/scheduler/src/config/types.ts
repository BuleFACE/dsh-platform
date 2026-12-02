/** 调度器配置类型（全部可由环境变量 DSH__SCHEDULER__* 覆盖，不写死地址/端口/凭据）。 */

export interface WarmPoolConfig {
  /** 允许的最小副本数（缩容下限）。 */
  min: number;
  /** 允许的最大副本数（并发会话上限）。 */
  max: number;
  /** 期望就绪实例数（Phase1 暖池基线），必须落在 [min, max] 内。 */
  size: number;
}

/**
 * 水位自动扩缩容（项9）：按队列/会话水位在 [warmPool.min, warmPool.max] 间自动调整副本数。
 * 全部阈值/步长/冷却/防抖均可由环境变量 DSH__AUTOSCALER__* 覆盖，不写死。
 */
export interface AutoscalerConfig {
  /** 是否启用水位自动扩缩；false 时副本数固定为 warmPool.size。 */
  enabled: boolean;
  /** 扩容触发：排队长度 ≥ 该阈值即视为高压（0 = 排队不触发扩容）。 */
  scaleUpQueueThreshold: number;
  /** 扩容水位：活跃会话 / 当前副本数 ≥ 该比例即视为高压。 */
  scaleUpWatermark: number;
  /** 缩容水位：活跃会话 / 当前副本数 ≤ 该比例且持续满足防抖次数即视为低压。 */
  scaleDownWatermark: number;
  /** 扩容步长：单次扩容增加的副本数（不超过 max）。 */
  scaleUpStep: number;
  /** 缩容步长：单次缩容减少的副本数（不低于 min）。 */
  scaleDownStep: number;
  /** 扩容冷却（秒）：两次扩容动作之间的最小间隔，冷却期内不重复扩容。 */
  scaleUpCooldownSeconds: number;
  /** 缩容冷却（秒）：两次缩容动作之间的最小间隔。 */
  scaleDownCooldownSeconds: number;
  /** 扩容防抖：连续 N 轮对账观测到高压才动作（1 = 单轮即扩）。 */
  scaleUpStreak: number;
  /** 缩容防抖：连续 N 轮对账观测到低压才动作，避免水位抖动反复横跳。 */
  scaleDownStreak: number;
}

export interface SessionPodConfig {
  /** 空闲会话 TTL（秒）；到期未活动即回收，实例回到暖池。 */
  idleTtlSeconds: number;
  /** 空闲回收扫描间隔（秒）；reapIdle 定时器周期。 */
  reapIntervalSeconds: number;
  /** 单用户并发活跃会话上限（按 userId 计数；缺省 userId 不计用户维度限制）。 */
  maxSessionsPerUser: number;
  /** 全局并发活跃会话上限（暖池扩容到 max 前的硬上限）。 */
  globalMaxSessions: number;
  /** 排队队列长度上限；满队后新请求直接 429。 */
  queueMax: number;
  /** 忙锁兜底自动解锁时间（秒）；适配器未显式解锁且超过该时长，调度器强制清忙。 */
  busyLockTimeoutSeconds: number;
  /** 排队满/无实例时返回的 retryAfterSeconds（秒）。 */
  queueRetryAfterSeconds: number;
}

/** 调度器自身 HTTP 服务参数（归属 scheduler 段，与顶层共享 server 地址/端口解耦）。 */
export interface SchedulerHttpConfig {
  /** 请求体大小上限（字节）。 */
  maxBodyBytes: number;
}

export interface K8sConfig {
  /** 客户端模式：incluster（SA token）| kubeconfig（文件）| kubectl（命令包装）。 */
  mode: 'incluster' | 'kubeconfig' | 'kubectl';
  /** kubeconfig 文件路径（mode=kubeconfig 时使用）。 */
  kubeconfigPath: string;
  /** 暖池所在命名空间。 */
  namespace: string;
  /** 暖池 Deployment 名称。 */
  deploymentName: string;
  /** 引擎桥端口（容器内）。 */
  enginePort: number;
  /** 对外可达主机名/IP；allocate 返回的 engineUrl 使用它。留空则必须由环境覆盖注入。 */
  externalHost: string;
  /** 健康巡检间隔（秒）。 */
  probeIntervalSeconds: number;
  /** 单次探活超时（毫秒）。 */
  probeTimeoutMs: number;
  /** 探活并发数；1 保持串行默认行为。 */
  probeConcurrency: number;
  /** 连续失败达到该阈值即判定不健康并删 Pod 重建。 */
  probeFailureThreshold: number;
  /** REST k8s API 单次调用超时（毫秒）。 */
  apiTimeoutMs: number;
  /** kubectl 命令单次执行超时（毫秒）。 */
  kubectlTimeoutMs: number;
  /** 对账循环间隔（秒）。 */
  reconcileIntervalSeconds: number;
  /** 分配表/实例表持久化 JSON 路径。 */
  statePath: string;
  /** 当前模板修订号；与 Pod 注解 dsh/revision 不一致的旧实例进入 draining。 */
  revision: string;
  /** 引擎镜像（占位镜像就绪后切配置即可，代码零改动）。 */
  image: string;
  /** 资源限额（requests/limits）。 */
  cpuRequest: string;
  memoryRequest: string;
  cpuLimit: string;
  memoryLimit: string;
  /** 引擎凭据 Secret（可选，env 注入 DOUBAO_API_KEY）。 */
  secretName: string;
  /**
   * 桥出站归档：platform-core 内部端点基址（如 `http://platform-core.dsh-platform:3100`）。
   * 只来自配置（yaml k8s 段 / env 覆盖），不进 Secret、代码默认空串；
   * 为空时清单仍生成空值 `DSH_ARCHIVE_PLATFORM_URL` env 项，桥侧回落 NOOP。
   */
  archivePlatformUrl: string;
  /** mode=kubectl 时的命令（如 "kubectl" 或 "k3s kubectl"）。 */
  kubectlCmd: string;
}

export interface SchedulerConfig {
  app: { name: string; env: string };
  server: { host: string; port: number };
  logging: { level: string };
  /** X-Scheduler-Token；由配置/Secret 注入，不写死。 */
  token: string;
  warmPool: WarmPoolConfig;
  autoscaler: AutoscalerConfig;
  sessionPod: SessionPodConfig;
  http: SchedulerHttpConfig;
  k8s: K8sConfig;
}
