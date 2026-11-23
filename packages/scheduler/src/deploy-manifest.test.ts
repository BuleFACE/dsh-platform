import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseAllDocuments } from 'yaml';

function readDeployFile(name: string): string {
  return readFileSync(path.resolve(__dirname, '../../../deploy/scheduler', name), 'utf8');
}

describe('调度器部署清单：鉴权 Secret 引用 fail-fast', () => {
  it('05-scheduler.yaml 的 DSH__TOKEN secretKeyRef 显式 optional: false', () => {
    const raw = readDeployFile('05-scheduler.yaml');
    const docs = parseAllDocuments(raw).map((d) => d.toJS() as Record<string, unknown>);
    const deploy = docs.find((d) => d && d.kind === 'Deployment');
    expect(deploy).toBeDefined();

    const spec = deploy!.spec as Record<string, unknown>;
    const template = spec.template as Record<string, unknown>;
    const podSpec = template.spec as Record<string, unknown>;
    const containers = podSpec.containers as Array<Record<string, unknown>>;
    const env = containers[0].env as Array<Record<string, unknown>>;
    const tokenEnv = env.find((e) => e.name === 'DSH__TOKEN');
    expect(tokenEnv).toBeDefined();

    const valueFrom = tokenEnv!.valueFrom as Record<string, unknown>;
    const ref = valueFrom.secretKeyRef as Record<string, unknown>;
    expect(ref.name).toBe('scheduler-token');
    expect(ref.key).toBe('token');
    expect(ref.optional).toBe(false);
  });

  it('03-secret.yaml 保留占位值并标注部署前必须替换', () => {
    const raw = readDeployFile('03-secret.yaml');
    expect(raw).toContain('REPLACE_AT_DEPLOY_TIME');
    expect(raw).toContain('部署前必须');
  });
});
