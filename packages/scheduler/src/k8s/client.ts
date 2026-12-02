/** k8s 客户端抽象：调度逻辑只依赖本接口，REST / kubectl 两后端均可配置替换。 */

export interface PodInfo {
  name: string;
  nodeName: string;
  podIP: string;
  ready: boolean;
  phase: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  deletionTimestamp: string | null;
}

export interface ServiceInfo {
  name: string;
  nodePort: number;
  selector: Record<string, string>;
}

export interface DeploymentInfo {
  replicas: number;
  readyReplicas: number;
  image: string;
  revision: string;
  cpuRequest: string;
  memoryRequest: string;
  cpuLimit: string;
  memoryLimit: string;
}

export interface WarmpoolDeploymentSpec {
  replicas: number;
  image: string;
  revision: string;
  enginePort: number;
  cpuRequest: string;
  memoryRequest: string;
  cpuLimit: string;
  memoryLimit: string;
  secretName: string;
  /** 桥出站归档：platform-core 内部端点基址（字面值 env，空串由桥回落 NOOP）。 */
  archivePlatformUrl: string;
}

export interface K8sClient {
  /** 列出命名空间内匹配标签的 Pod。 */
  listPods(namespace: string, labelSelector: string): Promise<PodInfo[]>;
  /** 删除 Pod（由 Deployment 控制器重建）。 */
  deletePod(namespace: string, name: string): Promise<void>;
  /** 读取 Deployment；不存在返回 null。 */
  getDeployment(namespace: string, name: string): Promise<DeploymentInfo | null>;
  /** 应用（创建或更新）暖池 Deployment。 */
  applyDeployment(namespace: string, spec: WarmpoolDeploymentSpec): Promise<void>;
  /** 扩缩容 Deployment。 */
  scaleDeployment(namespace: string, name: string, replicas: number): Promise<void>;
  /** 列出命名空间内匹配标签的 Service。 */
  listServices(namespace: string, labelSelector: string): Promise<ServiceInfo[]>;
  /** 确保某 Pod 的专属 NodePort Service 与手动 Endpoints 存在，返回 nodePort。 */
  ensurePodService(namespace: string, podName: string, podIP: string, targetPort: number): Promise<number>;
  /** 删除 Service 及其手动 Endpoints。 */
  deleteService(namespace: string, name: string): Promise<void>;
}

/** 暖池 Pod 标签选择器（与 Deployment 模板一致）。 */
export const WARMPOOL_SELECTOR = 'app=warmpool';

/**
 * 归属判定（第二道防线，不依赖标签）：只管理本 Deployment 前缀的 Pod/Service。
 * 即使标签选择器被其他工作负载误带，也绝不回收/删除外名对象。
 */
export function isOwnResourceName(deploymentName: string, name: string): boolean {
  return name.startsWith(`${deploymentName}-`);
}

/** Pod 名 → 专属 Service 名：warmpool-<pod后缀>。 */
export function podServiceName(podName: string): string {
  const suffix = podName.replace(/^warmpool-/, '');
  return `warmpool-${suffix}`;
}

/** 从 Pod 名去掉 Deployment 名前缀，得到后缀。 */
export function podSuffix(podName: string): string {
  return podName.replace(/^warmpool-/, '');
}
