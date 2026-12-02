import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { deploymentManifest } from './manifests.js';

const SPEC = {
  replicas: 8,
  image: 'img:phase1-v1',
  revision: 'phase1-v1',
  enginePort: 8100,
  cpuRequest: '500m',
  memoryRequest: '512Mi',
  cpuLimit: '2',
  memoryLimit: '2Gi',
  secretName: 'dsh-engine-secret',
  archivePlatformUrl: 'http://platform-core.dsh-platform:3100',
};

function containerEnv(manifest: Record<string, unknown>): Array<Record<string, unknown>> {
  const podSpec = (manifest.spec as Record<string, unknown>).template as Record<string, unknown>;
  const spec = podSpec.spec as Record<string, unknown>;
  const container = (spec.containers as Array<Record<string, unknown>>)[0];
  return container.env as Array<Record<string, unknown>>;
}

function envItem(env: Array<Record<string, unknown>>, name: string): Record<string, unknown> {
  const item = env.find((e) => e.name === name);
  if (!item) throw new Error(`缺少 env: ${name}`);
  return item;
}

describe('warmpool 清单：workspace emptyDir 双份对齐', () => {
  it('Deployment 模板含 workspace emptyDir 与 /workspace 挂载', () => {
    const manifest = deploymentManifest('dsh-engine', SPEC);
    const podSpec = (manifest.spec as Record<string, unknown>).template as Record<string, unknown>;
    const spec = podSpec.spec as Record<string, unknown>;
    const volumes = spec.volumes as Array<Record<string, unknown>>;
    const container = (spec.containers as Array<Record<string, unknown>>)[0];
    const mounts = container.volumeMounts as Array<Record<string, unknown>>;

    expect(volumes).toContainEqual({ name: 'workspace', emptyDir: {} });
    expect(mounts).toContainEqual({ name: 'workspace', mountPath: '/workspace' });
  });

  it('deploy 基线 yaml 与模板一致：含 emptyDir 与 /workspace 挂载', () => {
    const yamlPath = path.resolve(__dirname, '../../../../deploy/scheduler/warmpool-deployment.yaml');
    const parsed = parseYaml(readFileSync(yamlPath, 'utf8'));
    const spec = parsed.spec.template.spec;
    const volumes = spec.volumes as Array<Record<string, unknown>>;
    const container = spec.containers[0];
    const mounts = container.volumeMounts as Array<Record<string, unknown>>;

    expect(volumes).toContainEqual({ name: 'workspace', emptyDir: {} });
    expect(mounts).toContainEqual({ name: 'workspace', mountPath: '/workspace' });
  });
});

describe('warmpool 清单：livenessProbe（CR-009）', () => {
  const EXPECTED_LIVENESS = {
    httpGet: { path: '/healthz', port: 8100 },
    initialDelaySeconds: 20,
    periodSeconds: 10,
    timeoutSeconds: 3,
    failureThreshold: 3,
  };

  it('生成的 Deployment 模板容器含 livenessProbe', () => {
    const manifest = deploymentManifest('dsh-engine', SPEC);
    const podSpec = (manifest.spec as Record<string, unknown>).template as Record<string, unknown>;
    const spec = podSpec.spec as Record<string, unknown>;
    const container = (spec.containers as Array<Record<string, unknown>>)[0];

    expect(container.livenessProbe).toEqual(EXPECTED_LIVENESS);
  });

  it('deploy 基线 yaml 与模板一致：含 livenessProbe', () => {
    const yamlPath = path.resolve(__dirname, '../../../../deploy/scheduler/warmpool-deployment.yaml');
    const parsed = parseYaml(readFileSync(yamlPath, 'utf8'));
    const spec = parsed.spec.template.spec;
    const container = spec.containers[0];

    expect(container.livenessProbe).toEqual(EXPECTED_LIVENESS);
  });
});

describe('暖池清单：桥出站归档 env 接线（archivePlatformUrl + Secret 令牌）', () => {
  it('生成清单含 DSH_ARCHIVE_PLATFORM_URL 字面值，且两个令牌走 secretKeyRef', () => {
    const manifest = deploymentManifest('dsh-engine', SPEC);
    const env = containerEnv(manifest);

    const urlItem = envItem(env, 'DSH_ARCHIVE_PLATFORM_URL');
    expect(urlItem.value).toBe('http://platform-core.dsh-platform:3100');
    expect(urlItem.valueFrom).toBeUndefined();

    expect(envItem(env, 'DSH_INTERNAL_TOKEN')).toEqual({
      name: 'DSH_INTERNAL_TOKEN',
      valueFrom: { secretKeyRef: { name: 'dsh-engine-secret', key: 'internalToken', optional: true } },
    });
    expect(envItem(env, 'DSH_MCP_HMAC_SECRET')).toEqual({
      name: 'DSH_MCP_HMAC_SECRET',
      valueFrom: { secretKeyRef: { name: 'dsh-engine-secret', key: 'mcpHmacSecret', optional: true } },
    });
  });

  it('archivePlatformUrl 为空时仍生成空值 env 项（桥自检回落 NOOP，不清空清单结构）', () => {
    const manifest = deploymentManifest('dsh-engine', { ...SPEC, archivePlatformUrl: '' });
    const env = containerEnv(manifest);
    expect(envItem(env, 'DSH_ARCHIVE_PLATFORM_URL').value).toBe('');
  });

  it('清单内不含真实 IP / 占位凭据 / 令牌明文（地址只来自配置，凭据只来自 Secret 引用）', () => {
    const manifest = deploymentManifest('dsh-engine', SPEC);
    const serialized = JSON.stringify(manifest);

    expect(serialized).not.toMatch(/192\.168\.\d+\.\d+/);
    expect(serialized).not.toMatch(/10\.\d+\.\d+\.\d+/);
    expect(serialized).not.toMatch(/172\.(1[6-9]|2\d|3[01])\.\d+\.\d+/);
    expect(serialized).not.toContain('CHANGE_ME');
    expect(serialized).not.toMatch(/password|secretKey\s*[:=]/i);
    // 令牌只能以 secretKeyRef 键名出现，不得出现 value 明文
    for (const name of ['DSH_INTERNAL_TOKEN', 'DSH_MCP_HMAC_SECRET']) {
      const item = envItem(containerEnv(manifest), name);
      expect(item.value).toBeUndefined();
      const valueFrom = item.valueFrom as { secretKeyRef?: Record<string, unknown> } | undefined;
      expect(valueFrom?.secretKeyRef).toMatchObject({ optional: true });
    }
  });

  it('deploy 基线 yaml 与模板一致：三项 env 结构对齐', () => {
    const yamlPath = path.resolve(__dirname, '../../../../deploy/scheduler/warmpool-deployment.yaml');
    const parsed = parseYaml(readFileSync(yamlPath, 'utf8'));
    const env = parsed.spec.template.spec.containers[0].env as Array<Record<string, unknown>>;

    expect(envItem(env, 'DSH_ARCHIVE_PLATFORM_URL').value).toBe('${ARCHIVE_PLATFORM_URL}');
    expect(envItem(env, 'DSH_INTERNAL_TOKEN')).toEqual({
      name: 'DSH_INTERNAL_TOKEN',
      valueFrom: { secretKeyRef: { name: 'dsh-engine-secret', key: 'internalToken', optional: true } },
    });
    expect(envItem(env, 'DSH_MCP_HMAC_SECRET')).toEqual({
      name: 'DSH_MCP_HMAC_SECRET',
      valueFrom: { secretKeyRef: { name: 'dsh-engine-secret', key: 'mcpHmacSecret', optional: true } },
    });
  });
});
