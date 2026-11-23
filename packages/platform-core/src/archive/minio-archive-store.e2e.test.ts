import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MinioArchiveStore } from './minio-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';

/**
 * MinIO 真机 E2E（段 2）。
 *
 * 条件运行口径：
 * - `DSH_E2E_MINIO=1`：读取 `DSH__ARCHIVE__STORE__ENDPOINT/BUCKET/ACCESSKEY/SECRETKEY`，齐备才执行；
 *   缺凭据时跳过并在原因里指明缺哪一项。
 * - 未置 `DSH_E2E_MINIO`：整组跳过，不触网。默认可跑路径由配套脚本提供：
 *   `_probe/phase2/blockers/archive/run-minio-e2e.ps1` 复用/拉起临时 MinIO（VM `dsh-minio`，
 *   9000，bucket `dsh-archive`），导出环境变量后以 `DSH_E2E_MINIO=1` 跑本文件，跑完清理探针前缀。
 *
 * 凭据由会话环境注入，不入库、不写日志。
 * 流程：archive → listGenerations → restore（字节校验）→ uploadArtifact → 读回；不存在 404 语义。
 */

interface E2ETarget {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

function resolveTarget(): { target: E2ETarget | null; reason: string } {
  if (process.env.DSH_E2E_MINIO !== '1') {
    return {
      target: null,
      reason:
        'DSH_E2E_MINIO 未置 1：未启用真机 MinIO E2E；默认可跑路径见配套脚本 ' +
        '_probe/phase2/blockers/archive/run-minio-e2e.ps1（复用/拉起临时 MinIO，跑完清理探针前缀）',
    };
  }
  const endpoint = process.env.DSH__ARCHIVE__STORE__ENDPOINT ?? '';
  const bucket = process.env.DSH__ARCHIVE__STORE__BUCKET ?? '';
  const accessKey = process.env.DSH__ARCHIVE__STORE__ACCESSKEY ?? '';
  const secretKey = process.env.DSH__ARCHIVE__STORE__SECRETKEY ?? '';
  const missing = [
    ['ENDPOINT', endpoint],
    ['BUCKET', bucket],
    ['ACCESSKEY', accessKey],
    ['SECRETKEY', secretKey],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    return { target: null, reason: `DSH_E2E_MINIO=1 但凭据不齐，缺: ${missing.join(', ')}` };
  }
  return { target: { endpoint, bucket, accessKey, secretKey }, reason: '环境变量注入真机 MinIO' };
}

const resolved = resolveTarget();
const target = resolved.target;
const itE2E = it.skipIf(!target);

describe('MinIOArchiveStore 真机 E2E', () => {
  beforeAll(() => {
    if (!target) {
      console.warn(`[minio-e2e] 跳过：${resolved.reason}`);
    }
  });

  afterAll(() => {
    // 探针前缀清理由配套脚本在进程结束后统一执行；测试内不保留常驻资源。
  });

  itE2E('archive → list → restore 字节一致；产物上传读回与去重；不存在返回 null', async () => {
    const cfg = target!;
    const root = mkdtempSync(path.join(os.tmpdir(), 'arch-minio-e2e-'));
    const workspaceRoot = path.join(root, 'workspace');
    const stateRoot = path.join(root, 'state');
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    const sid = `e2e-${Date.now().toString(36)}`;
    const store = new MinioArchiveStore({
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
    });
    const service = new WorkspaceArchiveService({
      workspaceRoot,
      stateRoot,
      store,
      maxArchiveBytes: 200 * 1024 * 1024,
      retainedGenerations: 10,
    });

    // 1) 种子工作区文件与会话状态
    const workFile = path.join(workspaceRoot, sid, 'work', 'a.txt');
    mkdirSync(path.dirname(workFile), { recursive: true });
    writeFileSync(workFile, 'minio-gen-1-content', 'utf8');
    const stateFile = path.join(stateRoot, sid, 'session.jsonl');
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, '{"turn":1}', 'utf8');

    // 2) archive
    const archived = await service.archive(sid);
    expect(archived.generation).toBe(1);
    expect(archived.checksum).toMatch(/^[a-f0-9]{64}$/);

    // 3) listGenerations
    const listed = await service.listGenerations(sid);
    expect(listed.map((g) => g.generation)).toEqual([1]);
    expect(listed[0]?.complete).toBe(true);

    // 4) restore：清空工作区后恢复，校验字节
    writeFileSync(workFile, 'stale-content', 'utf8');
    const restored = await service.restore(sid);
    expect(restored.restored).toBe(true);
    expect(restored.generation).toBe(1);
    expect(readFileSync(workFile, 'utf8')).toBe('minio-gen-1-content');

    // 5) 产物上传 → 读回字节一致；二次上传去重
    const artifactBody = Buffer.from('minio-artifact-bytes');
    const first = await service.uploadArtifact(sid, 'out/result.bin', artifactBody);
    expect(first.deduplicated).toBe(false);
    expect(first.ref).toMatch(/^s3:\/\//);
    const readBack = await store.readArtifact(sid, first.checksum);
    expect(readBack?.equals(artifactBody)).toBe(true);

    const second = await service.uploadArtifact(sid, 'out/result-copy.bin', artifactBody);
    expect(second.deduplicated).toBe(true);
    expect(second.ref).toBe(first.ref);

    // 6) 不存在语义：未代次 / 未上传产物均返回 null（404 不抛）
    await expect(store.readGeneration(sid, 999)).resolves.toBeNull();
    await expect(store.readArtifact(sid, '0'.repeat(64))).resolves.toBeNull();
  });
});
