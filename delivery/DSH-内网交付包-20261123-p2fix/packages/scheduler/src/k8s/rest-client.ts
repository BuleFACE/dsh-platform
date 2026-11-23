import https from 'node:https';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type {
  DeploymentInfo,
  K8sClient,
  PodInfo,
  ServiceInfo,
  WarmpoolDeploymentSpec,
} from './client.js';
import { podServiceName, WARMPOOL_SELECTOR } from './client.js';
import { deploymentManifest, serviceManifest, endpointsManifest } from './manifests.js';

export class K8sError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'K8sError';
  }
}

interface RestCreds {
  server: string;
  token: string;
  ca: Buffer | null;
}

function loadInclusterCreds(): RestCreds {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT;
  if (!host || !port) throw new K8sError(500, 'incluster 模式缺少 KUBERNETES_SERVICE_HOST/PORT');
  const tokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token';
  const caPath = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
  return {
    server: `https://${host}:${port}`,
    token: readFileSync(tokenPath, 'utf8').trim(),
    ca: existsSync(caPath) ? readFileSync(caPath) : null,
  };
}

function loadKubeconfigCreds(kubeconfigPath: string): RestCreds {
  const doc = parseYaml(readFileSync(kubeconfigPath, 'utf8')) as {
    'current-context'?: string;
    clusters?: Array<{ name: string; cluster: { server: string; 'certificate-authority'?: string } }>;
    users?: Array<{ name: string; user: { token?: string; tokenFile?: string } }>;
    contexts?: Array<{ name: string; context: { cluster: string; user: string } }>;
  };
  const contextName = doc['current-context'];
  const context = doc.contexts?.find((c) => c.name === contextName)?.context;
  const cluster = doc.clusters?.find((c) => c.name === context?.cluster);
  const user = doc.users?.find((u) => u.name === context?.user);
  if (!cluster || !user) throw new K8sError(500, `kubeconfig 解析失败：${kubeconfigPath}`);
  let token = user.user.token ?? '';
  if (!token && user.user.tokenFile) token = readFileSync(user.user.tokenFile, 'utf8').trim();
  const ca = cluster.cluster['certificate-authority']
    ? readFileSync(cluster.cluster['certificate-authority'] as string)
    : null;
  return { server: cluster.cluster.server, token, ca };
}

function toPodInfo(item: Record<string, unknown>): PodInfo {
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  const spec = (item.spec ?? {}) as Record<string, unknown>;
  const status = (item.status ?? {}) as Record<string, unknown>;
  const conditions = (status.conditions ?? []) as Array<Record<string, string>>;
  const ready = conditions.some((c) => c.type === 'Ready' && c.status === 'True');
  return {
    name: String(metadata.name ?? ''),
    nodeName: String(spec.nodeName ?? ''),
    podIP: String(status.podIP ?? ''),
    ready,
    phase: String(status.phase ?? ''),
    labels: (metadata.labels ?? {}) as Record<string, string>,
    annotations: (metadata.annotations ?? {}) as Record<string, string>,
    deletionTimestamp: (metadata.deletionTimestamp ?? null) as string | null,
  };
}

function toServiceInfo(item: Record<string, unknown>): ServiceInfo {
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  const spec = (item.spec ?? {}) as Record<string, unknown>;
  const ports = (spec.ports ?? []) as Array<Record<string, number>>;
  return {
    name: String(metadata.name ?? ''),
    nodePort: Number(ports[0]?.nodePort ?? 0),
    selector: (spec.selector ?? {}) as Record<string, string>,
  };
}

export class RestK8sClient implements K8sClient {
  private readonly creds: RestCreds;

  constructor(
    mode: 'incluster' | 'kubeconfig',
    kubeconfigPath: string,
    private readonly apiTimeoutMs: number,
  ) {
    this.creds = mode === 'incluster' ? loadInclusterCreds() : loadKubeconfigCreds(kubeconfigPath);
  }

  private request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.creds.server}${pathname}`);
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = https.request(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: url.pathname,
          method,
          ca: this.creds.ca ?? undefined,
          rejectUnauthorized: this.creds.ca !== null,
          headers: {
            Authorization: `Bearer ${this.creds.token}`,
            ...(payload ? { 'Content-Type': contentType } : {}),
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status >= 300) {
              reject(new K8sError(status, `${method} ${pathname} -> ${status}: ${text.slice(0, 300)}`));
              return;
            }
            resolve((text ? JSON.parse(text) : undefined) as T);
          });
        },
      );
      req.on('error', reject);
      // 单次 k8s API 调用超时可配置，避免挂起的连接把对账/探活串行长时间拖住。
      req.setTimeout(this.apiTimeoutMs, () => {
        req.destroy(new K8sError(504, `${method} ${pathname} -> request timeout after ${this.apiTimeoutMs}ms`));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async listPods(namespace: string, labelSelector: string): Promise<PodInfo[]> {
    const qs = `labelSelector=${encodeURIComponent(labelSelector)}`;
    const res = await this.request<{ items: Array<Record<string, unknown>> }>(
      'GET',
      `/api/v1/namespaces/${namespace}/pods?${qs}`,
    );
    return (res.items ?? []).map(toPodInfo);
  }

  private async deleteIgnoring404(method: 'DELETE', pathname: string): Promise<void> {
    try {
      await this.request(method, pathname);
    } catch (err) {
      if (err instanceof K8sError && err.status === 404) return; // 已消失，幂等
      throw err;
    }
  }

  async deletePod(namespace: string, name: string): Promise<void> {
    await this.deleteIgnoring404('DELETE', `/api/v1/namespaces/${namespace}/pods/${name}`);
  }

  async getDeployment(namespace: string, name: string): Promise<DeploymentInfo | null> {
    try {
      const res = await this.request<{
        spec: {
          replicas: number;
          template: {
            metadata: { annotations: Record<string, string> };
            spec: {
              containers: Array<{
                image: string;
                resources?: {
                  requests?: { cpu?: string; memory?: string };
                  limits?: { cpu?: string; memory?: string };
                };
              }>;
            };
          };
        };
        status: { readyReplicas: number };
      }>('GET', `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`);
      const container = res.spec.template.spec.containers[0];
      return {
        replicas: Number(res.spec.replicas ?? 0),
        readyReplicas: Number(res.status.readyReplicas ?? 0),
        image: String(container?.image ?? ''),
        revision: String(res.spec.template.metadata.annotations?.['dsh/revision'] ?? ''),
        cpuRequest: String(container?.resources?.requests?.cpu ?? ''),
        memoryRequest: String(container?.resources?.requests?.memory ?? ''),
        cpuLimit: String(container?.resources?.limits?.cpu ?? ''),
        memoryLimit: String(container?.resources?.limits?.memory ?? ''),
      };
    } catch (err) {
      if (err instanceof K8sError && err.status === 404) return null;
      throw err;
    }
  }

  async applyDeployment(namespace: string, spec: WarmpoolDeploymentSpec): Promise<void> {
    const manifest = deploymentManifest(namespace, spec);
    const existing = await this.getDeployment(namespace, 'warmpool');
    if (existing === null) {
      await this.request('POST', `/apis/apps/v1/namespaces/${namespace}/deployments`, manifest);
    } else {
      await this.request('PUT', `/apis/apps/v1/namespaces/${namespace}/deployments/warmpool`, manifest);
    }
  }

  async scaleDeployment(namespace: string, name: string, replicas: number): Promise<void> {
    // scale 子资源只接受 PATCH 媒体类型；用 application/json 会被 apiserver 以 415 拒绝。
    await this.request(
      'PATCH',
      `/apis/apps/v1/namespaces/${namespace}/deployments/${name}/scale`,
      { spec: { replicas } },
      'application/merge-patch+json',
    );
  }

  async listServices(namespace: string, labelSelector: string): Promise<ServiceInfo[]> {
    const qs = `labelSelector=${encodeURIComponent(labelSelector)}`;
    const res = await this.request<{ items: Array<Record<string, unknown>> }>(
      'GET',
      `/api/v1/namespaces/${namespace}/services?${qs}`,
    );
    return (res.items ?? []).map(toServiceInfo);
  }

  async ensurePodService(
    namespace: string,
    podName: string,
    podIP: string,
    targetPort: number,
  ): Promise<number> {
    const services = await this.listServices(namespace, WARMPOOL_SELECTOR);
    const existing = services.find((s) => s.name === podServiceName(podName));
    // 手动 Endpoints 随 Pod IP 更新（Pod 重建后 IP 变化）；不存在则创建。
    // Pod 尚未分配 IP 时跳过 Endpoints，避免写入空 IP 被 API 拒绝（422）。
    if (podIP) {
      const epManifest = endpointsManifest(namespace, podName, podIP, targetPort);
      try {
        await this.request('PUT', `/api/v1/namespaces/${namespace}/endpoints/${podServiceName(podName)}`, epManifest);
      } catch (err) {
        if (err instanceof K8sError && err.status === 404) {
          await this.request('POST', `/api/v1/namespaces/${namespace}/endpoints`, epManifest);
        } else {
          throw err;
        }
      }
    }
    if (existing) return existing.nodePort;
    const created = await this.request<{ spec: { ports: Array<{ nodePort: number }> } }>(
      'POST',
      `/api/v1/namespaces/${namespace}/services`,
      serviceManifest(namespace, podName, targetPort),
    );
    return Number(created.spec.ports[0]?.nodePort ?? 0);
  }

  async deleteService(namespace: string, name: string): Promise<void> {
    await this.deleteIgnoring404('DELETE', `/api/v1/namespaces/${namespace}/services/${name}`);
    await this.deleteIgnoring404('DELETE', `/api/v1/namespaces/${namespace}/endpoints/${name}`);
  }
}
