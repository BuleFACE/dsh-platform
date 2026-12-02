import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { K8sClient, PodInfo, ServiceInfo, WarmpoolDeploymentSpec } from './k8s/client.js';
import { podServiceName } from './k8s/client.js';
import type { SchedulerConfig } from './config/types.js';

export function makeConfig(overrides: Partial<SchedulerConfig> = {}): SchedulerConfig {
  const base: SchedulerConfig = {
    app: { name: 'dsh-scheduler', env: 'test' },
    server: { host: '127.0.0.1', port: 8200 },
    logging: { level: 'info' },
    token: 'test-token',
    warmPool: { min: 0, max: 8, size: 8 },
    autoscaler: {
      enabled: true,
      scaleUpQueueThreshold: 1,
      scaleUpWatermark: 0.75,
      scaleDownWatermark: 0.25,
      scaleUpStep: 2,
      scaleDownStep: 1,
      scaleUpCooldownSeconds: 30,
      scaleDownCooldownSeconds: 120,
      scaleUpStreak: 1,
      scaleDownStreak: 3,
    },
    sessionPod: {
      idleTtlSeconds: 900,
      reapIntervalSeconds: 30,
      maxSessionsPerUser: 4,
      globalMaxSessions: 8,
      queueMax: 8,
      busyLockTimeoutSeconds: 120,
      queueRetryAfterSeconds: 30,
    },
    http: { maxBodyBytes: 1 << 20 },
    k8s: {
      mode: 'kubectl',
      kubeconfigPath: '',
      namespace: 'dsh-engine',
      deploymentName: 'warmpool',
      enginePort: 8100,
      externalHost: '192.168.66.10',
      probeIntervalSeconds: 15,
      probeTimeoutMs: 3000,
      probeConcurrency: 1,
      probeFailureThreshold: 2,
      apiTimeoutMs: 5000,
      kubectlTimeoutMs: 180_000,
      reconcileIntervalSeconds: 10,
      statePath: tmpStatePath(),
      revision: 'phase1-v1',
      image: 'dsh-engine:phase1-v1',
      cpuRequest: '500m',
      memoryRequest: '512Mi',
      cpuLimit: '2',
      memoryLimit: '2Gi',
      secretName: 'dsh-engine-secret',
      archivePlatformUrl: '',
      kubectlCmd: 'kubectl',
    },
  };
  return { ...base, ...overrides };
}

export function tmpStatePath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-sched-'));
  return path.join(dir, 'scheduler-state.json');
}

export function makePod(name: string, annotations: Record<string, string> = {}, ready = true): PodInfo {
  return {
    name,
    nodeName: 'raticat',
    podIP: '10.42.0.10',
    ready,
    phase: 'Running',
    labels: { app: 'warmpool' },
    annotations: { 'dsh/revision': 'phase1-v1', ...annotations },
    deletionTimestamp: null,
  };
}

export class MockK8s implements K8sClient {
  pods: PodInfo[] = [];
  services: ServiceInfo[] = [];
  deletedPods: string[] = [];
  deletedServices: string[] = [];
  deployed: WarmpoolDeploymentSpec[] = [];
  scaled: Array<[string, number]> = [];
  /** 模拟 Deployment 当前 replicas / readyReplicas（autoscaler 观测口径）。 */
  deploymentReplicas = 8;
  deploymentReady = 8;

  async listPods(): Promise<PodInfo[]> {
    return this.pods;
  }

  async deletePod(_namespace: string, name: string): Promise<void> {
    this.deletedPods.push(name);
  }

  async getDeployment(): Promise<{
    replicas: number;
    readyReplicas: number;
    image: string;
    revision: string;
    cpuRequest: string;
    memoryRequest: string;
    cpuLimit: string;
    memoryLimit: string;
  } | null> {
    return {
      replicas: this.deploymentReplicas,
      readyReplicas: this.deploymentReady,
      image: 'dsh-engine:phase1-v1',
      revision: 'phase1-v1',
      cpuRequest: '500m',
      memoryRequest: '512Mi',
      cpuLimit: '2',
      memoryLimit: '2Gi',
    };
  }

  async applyDeployment(_namespace: string, spec: WarmpoolDeploymentSpec): Promise<void> {
    this.deployed.push(spec);
    this.deploymentReplicas = spec.replicas;
    this.deploymentReady = spec.replicas;
  }

  async scaleDeployment(_namespace: string, name: string, replicas: number): Promise<void> {
    this.scaled.push([name, replicas]);
    this.deploymentReplicas = replicas;
  }

  async listServices(): Promise<ServiceInfo[]> {
    return this.services;
  }

  async ensurePodService(_namespace: string, podName: string, _podIP: string): Promise<number> {
    const existing = this.services.find((s) => s.name === podServiceName(podName));
    if (existing) return existing.nodePort;
    const nodePort = 30000 + this.services.length;
    this.services.push({ name: podServiceName(podName), nodePort, selector: {} });
    return nodePort;
  }

  async deleteService(_namespace: string, name: string): Promise<void> {
    this.deletedServices.push(name);
  }
}

/** 把 mock 里的 Pod 灌进集群视图并完成一次对账，实例标记为健康。 */
export async function seedPool(pool: { reconcile: () => Promise<void>; store: { listInstances: () => Array<{ healthy: boolean }> } }, mock: MockK8s, pods: PodInfo[]): Promise<void> {
  mock.pods = pods;
  mock.services = pods.map((p, i) => ({ name: podServiceName(p.name), nodePort: 30000 + i, selector: {} }));
  await pool.reconcile();
  for (const inst of pool.store.listInstances()) inst.healthy = true;
}
