import type { SchedulerConfig } from '../config/types.js';
import type { K8sClient } from './client.js';
import { RestK8sClient } from './rest-client.js';
import { KubectlK8sClient } from './kubectl-client.js';

/** 按配置选择 k8s 后端：incluster/kubeconfig 走 REST，kubectl 走命令包装。 */
export function createK8sClient(cfg: SchedulerConfig['k8s']): K8sClient {
  if (cfg.mode === 'kubectl') return new KubectlK8sClient(cfg.kubectlCmd, cfg.kubectlTimeoutMs);
  return new RestK8sClient(cfg.mode, cfg.kubeconfigPath, cfg.apiTimeoutMs);
}
