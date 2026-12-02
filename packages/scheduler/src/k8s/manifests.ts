import type { WarmpoolDeploymentSpec } from './client.js';
import { podServiceName } from './client.js';

/** 暖池 Deployment 清单（REST 与 kubectl 两后端共用，避免双份真相）。 */
export function deploymentManifest(namespace: string, spec: WarmpoolDeploymentSpec): Record<string, unknown> {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'warmpool',
      namespace,
      labels: { app: 'warmpool', 'dsh/pool': 'warm' },
    },
    spec: {
      replicas: spec.replicas,
      selector: { matchLabels: { app: 'warmpool' } },
      template: {
        metadata: {
          labels: { app: 'warmpool', 'dsh/pool': 'warm' },
          annotations: { 'dsh/revision': spec.revision },
        },
        spec: {
          terminationGracePeriodSeconds: 10,
          // 测试单节点在其他存量负载被驱逐期间可能残留 disk-pressure 污点；
          // 暖池实例容忍该污点以便调度（生产节点健康后可移除）。
          tolerations: [
            { key: 'node.kubernetes.io/disk-pressure', operator: 'Exists', effect: 'NoSchedule' },
          ],
          volumes: [
            // 会话工作区：Pod 生命周期内保留；release 回池后同 Pod 给下一会话复用，
            // 真实 cwd = /workspace/<sessionId>，per-session 子目录防池内复用串文件。
            { name: 'workspace', emptyDir: {} },
          ],
          containers: [
            {
              name: 'engine',
              image: spec.image,
              imagePullPolicy: 'IfNotPresent',
              ports: [{ containerPort: spec.enginePort }],
              volumeMounts: [{ name: 'workspace', mountPath: '/workspace' }],
              readinessProbe: {
                httpGet: { path: '/healthz', port: spec.enginePort },
                initialDelaySeconds: 2,
                periodSeconds: 3,
                failureThreshold: 5,
              },
              // 存活探针：桥事件循环卡死/子进程挂死、/healthz 不再 200 时由 k8s 重启 Pod（CR-009）。
              livenessProbe: {
                httpGet: { path: '/healthz', port: spec.enginePort },
                initialDelaySeconds: 20,
                periodSeconds: 10,
                timeoutSeconds: 3,
                failureThreshold: 3,
              },
              resources: {
                requests: { cpu: spec.cpuRequest, memory: spec.memoryRequest },
                limits: { cpu: spec.cpuLimit, memory: spec.memoryLimit },
              },
              env: [
                {
                  name: 'DOUBAO_API_KEY',
                  valueFrom: {
                    secretKeyRef: { name: spec.secretName, key: 'doubaoApiKey', optional: true },
                  },
                },
                // 桥出站归档：platform-core 内部端点基址（配置字面值，非敏感，不进 Secret）。
                // 为空时仍生成空值 env 项，桥侧自检缺失项后回落 NOOP，不清空清单结构。
                { name: 'DSH_ARCHIVE_PLATFORM_URL', value: spec.archivePlatformUrl },
                // 桥内部端点令牌 / 桥出站归档令牌：与 platform-core Secret 同值对齐（见 deploy/README §3.5/§3.6）。
                {
                  name: 'DSH_INTERNAL_TOKEN',
                  valueFrom: {
                    secretKeyRef: { name: spec.secretName, key: 'internalToken', optional: true },
                  },
                },
                // 桥侧 MCP 片段验签密钥。
                {
                  name: 'DSH_MCP_HMAC_SECRET',
                  valueFrom: {
                    secretKeyRef: { name: spec.secretName, key: 'mcpHmacSecret', optional: true },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  };
}

/**
 * 单实例专属 NodePort Service 清单（无 selector；后端由同名手动 Endpoints 指向 Pod IP）。
 * 不用标签 selector 的原因：Deployment 模板无法预知 Pod 名后缀，无法给 Pod 打上 dsh/pod 标签。
 */
export function serviceManifest(namespace: string, podName: string, targetPort: number): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: podServiceName(podName),
      namespace,
      labels: { app: 'warmpool', 'dsh/pod': podName },
    },
    spec: {
      type: 'NodePort',
      ports: [{ port: targetPort, targetPort, protocol: 'TCP' }],
    },
  };
}

/** 手动 Endpoints：把专属 Service 后端钉到对应 Pod IP。 */
export function endpointsManifest(
  namespace: string,
  podName: string,
  podIP: string,
  targetPort: number,
): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Endpoints',
    metadata: {
      name: podServiceName(podName),
      namespace,
      labels: { app: 'warmpool', 'dsh/pod': podName },
    },
    subsets: [{ addresses: [{ ip: podIP }], ports: [{ port: targetPort, protocol: 'TCP' }] }],
  };
}
