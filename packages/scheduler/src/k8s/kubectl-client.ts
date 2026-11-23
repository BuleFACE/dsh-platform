import { spawnSync } from 'node:child_process';
import type {
  DeploymentInfo,
  K8sClient,
  PodInfo,
  ServiceInfo,
  WarmpoolDeploymentSpec,
} from './client.js';
import { podServiceName, WARMPOOL_SELECTOR } from './client.js';
import { deploymentManifest, serviceManifest, endpointsManifest } from './manifests.js';

export class KubectlError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'KubectlError';
  }
}

interface PodItem {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string | null };
  spec?: { nodeName?: string };
  status?: { podIP?: string; phase?: string; conditions?: Array<{ type: string; status: string }> };
}

interface ServiceItem {
  metadata: { name: string };
  spec?: { selector?: Record<string, string>; ports?: Array<{ nodePort: number }> };
}

/**
 * kubectl 命令包装后端。命令本身可配置（kubectlCmd，如 "k3s kubectl"）。
 * 容器内默认走 REST in-cluster；本后端供本地开发/排障与离线环境使用。
 */
export class KubectlK8sClient implements K8sClient {
  private readonly base: string[];

  constructor(kubectlCmd: string, private readonly kubectlTimeoutMs: number) {
    this.base = kubectlCmd.split(/\s+/).filter(Boolean);
    if (this.base.length === 0) throw new KubectlError(500, 'kubectlCmd 为空');
  }

  private run(args: string[], stdin?: string): string {
    const cmd = this.base[0];
    if (!cmd) throw new KubectlError(500, 'kubectlCmd 为空');
    const proc = spawnSync(cmd, [...this.base.slice(1), ...args], {
      input: stdin,
      encoding: 'utf8',
      timeout: this.kubectlTimeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (proc.error) throw new KubectlError(500, String(proc.error));
    if (proc.status !== 0) throw new KubectlError(proc.status ?? 1, proc.stderr.trim() || proc.stdout.trim());
    return proc.stdout;
  }

  private json(args: string[]): Record<string, unknown> {
    return JSON.parse(this.run(args)) as Record<string, unknown>;
  }

  private applyManifest(manifest: Record<string, unknown>): void {
    this.run(['apply', '-f', '-'], JSON.stringify(manifest));
  }

  async listPods(namespace: string, labelSelector: string): Promise<PodInfo[]> {
    const res = this.json(['get', 'pods', '-n', namespace, '-l', labelSelector, '-o', 'json']);
    const items = (res.items ?? []) as PodItem[];
    return items.map((item) => {
      const conditions = item.status?.conditions ?? [];
      const ready = conditions.some((c) => c.type === 'Ready' && c.status === 'True');
      return {
        name: item.metadata.name,
        nodeName: item.spec?.nodeName ?? '',
        podIP: item.status?.podIP ?? '',
        ready,
        phase: item.status?.phase ?? '',
        labels: item.metadata.labels ?? {},
        annotations: item.metadata.annotations ?? {},
        deletionTimestamp: item.metadata.deletionTimestamp ?? null,
      };
    });
  }

  async deletePod(namespace: string, name: string): Promise<void> {
    this.run(['delete', 'pod', name, '-n', namespace, '--ignore-not-found=true']);
  }

  async getDeployment(namespace: string, name: string): Promise<DeploymentInfo | null> {
    try {
      const res = this.json(['get', 'deploy', name, '-n', namespace, '-o', 'json']);
      const spec = (res.spec ?? {}) as {
        replicas?: number;
        template?: {
          metadata?: { annotations?: Record<string, string> };
          spec?: {
            containers?: Array<{
              image: string;
              resources?: {
                requests?: { cpu?: string; memory?: string };
                limits?: { cpu?: string; memory?: string };
              };
            }>;
          };
        };
      };
      const status = (res.status ?? {}) as { readyReplicas?: number };
      const container = spec.template?.spec?.containers?.[0];
      return {
        replicas: Number(spec.replicas ?? 0),
        readyReplicas: Number(status.readyReplicas ?? 0),
        image: String(container?.image ?? ''),
        revision: String(spec.template?.metadata?.annotations?.['dsh/revision'] ?? ''),
        cpuRequest: String(container?.resources?.requests?.cpu ?? ''),
        memoryRequest: String(container?.resources?.requests?.memory ?? ''),
        cpuLimit: String(container?.resources?.limits?.cpu ?? ''),
        memoryLimit: String(container?.resources?.limits?.memory ?? ''),
      };
    } catch (err) {
      if (err instanceof KubectlError && /NotFound|not found/i.test(err.message)) return null;
      throw err;
    }
  }

  async applyDeployment(namespace: string, spec: WarmpoolDeploymentSpec): Promise<void> {
    this.applyManifest(deploymentManifest(namespace, spec));
  }

  async scaleDeployment(namespace: string, name: string, replicas: number): Promise<void> {
    this.run(['scale', `deploy/${name}`, '-n', namespace, `--replicas=${replicas}`]);
  }

  async listServices(namespace: string, labelSelector: string): Promise<ServiceInfo[]> {
    const res = this.json(['get', 'svc', '-n', namespace, '-l', labelSelector, '-o', 'json']);
    const items = (res.items ?? []) as ServiceItem[];
    return items.map((item) => ({
      name: item.metadata.name,
      nodePort: Number(item.spec?.ports?.[0]?.nodePort ?? 0),
      selector: item.spec?.selector ?? {},
    }));
  }

  async ensurePodService(
    namespace: string,
    podName: string,
    podIP: string,
    targetPort: number,
  ): Promise<number> {
    const services = await this.listServices(namespace, WARMPOOL_SELECTOR);
    const existing = services.find((s) => s.name === podServiceName(podName));
    if (podIP) this.applyManifest(endpointsManifest(namespace, podName, podIP, targetPort));
    if (existing) return existing.nodePort;
    this.applyManifest(serviceManifest(namespace, podName, targetPort));
    const created = (await this.listServices(namespace, WARMPOOL_SELECTOR)).find(
      (s) => s.name === podServiceName(podName),
    );
    return Number(created?.nodePort ?? 0);
  }

  async deleteService(namespace: string, name: string): Promise<void> {
    this.run(['delete', 'svc', name, '-n', namespace, '--ignore-not-found=true']);
    this.run(['delete', 'endpoints', name, '-n', namespace, '--ignore-not-found=true']);
  }
}
