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
};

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
