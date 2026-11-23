import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MinioArchiveStore } from './minio-archive-store.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';

/**
 * MinIO 真机 E2E（段 2）。
 *
 * 仅当环境变量 DSH_E2E_MINIO=1 且 DSH__ARCHIVE__STORE__ENDPOINT/BUCKET/ACCESSKEY/SECRETKEY
 * 齐备时执行；否则整组跳过，不触网。凭据由会话环境注入，不入库、不写日志。
 * 流程：archive → listGenerations → restore（字节校验）→ uploadArtifact → 读回；不存在 404 语义。
 */
const e2eEnabled = process.env.DSH_E2E_MINIO === '1';
const itE2E = it.skipIf(!e2eEnabled);

function e2eConfig(): { endpoint: string; bucket: string; accessKey: string; secretKey: string } | null {
  const endpoint = process.env.DSH__ARCHIVE__STORE__ENDPOINT ?? '';
  const bucket = process.env.DSH__ARCHIVE__STORE__BUCKET ?? '';
  const accessKey = process.env.DSH__ARCHIVE__STORE__ACCESSKEY ?? '';
  const secretKey = process.env.DSH__ARCHIVE__STORE__SECRETKEY ?? '';
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  return { endpoint, bucket, accessKey, secretKey };
}

describe('MinIOArchiveStore 真机 E2E', () => {
  itE2E('archive → list → restore 字节一致；产物上传读回与去重；不存在返回 null', async () => {
    const cfg = e2eConfig();
    expect(cfg).not.toBeNull();

    const root = mkdtempSync(path.join(os.tmpdir(), 'arch-minio-e2e-'));
    const workspaceRoot = path.join(root, 'workspace');
    const stateRoot = path.join(root, 'state');
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    const sid = `e2e-${Date.now().toString(36)}`;
    const store = new MinioArchiveStore({
      endpoint: cfg!.endpoint,
      bucket: cfg!.bucket,
      accessKey: cfg!.accessKey,
      secretKey: cfg!.secretKey,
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
