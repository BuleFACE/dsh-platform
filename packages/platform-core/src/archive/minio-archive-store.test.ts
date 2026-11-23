import { describe, expect, it } from 'vitest';
import type { ArchiveManifest } from './archive.types.js';
import { MinioArchiveStore } from './minio-archive-store.js';
import type { S3Transport, S3TransportRequest, S3TransportResponse } from './minio-s3-client.js';

const BUCKET = 'dsh-archive';

/** 内存假桶：按 S3 语义响应 PUT/GET/DELETE/ListObjectsV2。 */
class FakeS3 implements S3Transport {
  readonly objects = new Map<string, Buffer>();
  readonly calls: S3TransportRequest[] = [];

  async dispatch(req: S3TransportRequest): Promise<S3TransportResponse> {
    this.calls.push(req);
    const key = decodeKey(req.path, BUCKET);

    if (req.method === 'PUT') {
      this.objects.set(key, req.body);
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    }
    if (req.method === 'DELETE') {
      this.objects.delete(key);
      return { status: 204, headers: {}, body: Buffer.alloc(0) };
    }
    if ('list-type' in req.query) {
      const prefix = req.query.prefix ?? '';
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix));
      const xml =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        `<ListBucketResult><Name>${BUCKET}</Name><Prefix>${prefix}</Prefix>` +
        keys.map((k) => `<Key>${k}</Key>`).join('') +
        '<IsTruncated>false</IsTruncated></ListBucketResult>';
      return { status: 200, headers: {}, body: Buffer.from(xml, 'utf8') };
    }
    const body = this.objects.get(key);
    if (body === undefined) {
      return {
        status: 404,
        headers: {},
        body: Buffer.from('<Error><Code>NoSuchKey</Code></Error>', 'utf8'),
      };
    }
    return { status: 200, headers: {}, body };
  }
}

function decodeKey(path: string, bucket: string): string {
  const prefix = `/${bucket}/`;
  return decodeURIComponent(path.startsWith(prefix) ? path.slice(prefix.length) : path.slice(1));
}

function makeStore(fake: FakeS3, opts: { prefix?: string } = {}): MinioArchiveStore {
  return new MinioArchiveStore({
    endpoint: 'http://127.0.0.1:9000',
    bucket: BUCKET,
    accessKey: 'test-access',
    secretKey: 'test-secret-0123456789',
    prefix: opts.prefix,
    transport: fake,
  });
}

function manifest(sessionId: string, generation: number, overrides: Partial<ArchiveManifest> = {}): ArchiveManifest {
  return {
    sessionId,
    generation,
    mode: 'full',
    createdAt: '2026-11-23T00:00:00.000Z',
    checksum: 'a'.repeat(64),
    files: [],
    rawBytes: 10,
    archiveBytes: 8,
    complete: true,
    ...overrides,
  };
}

describe('MinioArchiveStore 代次读写', () => {
  it('putGeneration 先落载荷再落清单；readGeneration 字节与清单原样读回', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    const sid = 'sid-roundtrip';
    const payload = Buffer.from('tar-zst-payload');
    const man = manifest(sid, 1);

    await store.putGeneration(sid, man, payload);

    const putCalls = fake.calls.filter((c) => c.method === 'PUT');
    expect(putCalls.map((c) => decodeKey(c.path, BUCKET))).toEqual([
      `generations/${sid}/1.tar.zst`,
      `generations/${sid}/1.manifest.json`,
    ]);

    const loaded = await store.readGeneration(sid, 1);
    expect(loaded?.payload.equals(payload)).toBe(true);
    expect(loaded?.manifest).toMatchObject({ sessionId: sid, generation: 1, complete: true });
  });

  it('清单缺失/损坏、载荷缺失均返回 null（与本地口径一致）', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    const sid = 'sid-missing';

    await expect(store.readGeneration(sid, 1)).resolves.toBeNull();

    await store.putGeneration(sid, manifest(sid, 1), Buffer.from('payload-1'));
    // 损坏清单
    fake.objects.set(`generations/${sid}/1.manifest.json`, Buffer.from('{not-json'));
    await expect(store.readGeneration(sid, 1)).resolves.toBeNull();

    // 清单完好、载荷缺失
    fake.objects.set(`generations/${sid}/1.manifest.json`, Buffer.from(JSON.stringify(manifest(sid, 1))));
    fake.objects.delete(`generations/${sid}/1.tar.zst`);
    await expect(store.readGeneration(sid, 1)).resolves.toBeNull();
  });

  it('listGenerations：完整代 + 载荷残留不完整代；墓碑跳过；按代次升序', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    const sid = 'sid-list';

    await store.putGeneration(sid, manifest(sid, 1), Buffer.from('p1'));
    await store.putGeneration(sid, manifest(sid, 2, { complete: false }), Buffer.from('p2'));
    // 崩溃窗口：仅载荷
    fake.objects.set(`generations/${sid}/3.tar.zst`, Buffer.from('p3'));
    // 墓碑：prune 隐藏的第 4 代
    fake.objects.set(`generations/${sid}/4.manifest.json.pruned`, Buffer.from('tomb'));

    const list = await store.listGenerations(sid);
    expect(list.map((g) => g.generation)).toEqual([1, 2, 3]);
    expect(list.find((g) => g.generation === 3)?.complete).toBe(false);
    expect(list.some((g) => g.generation === 4)).toBe(false);
  });

  it('前缀隔离：prefix 拼入对象键，不同前缀互不可见', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake, { prefix: 'env-a/' });
    await store.putGeneration('sid-prefix', manifest('sid-prefix', 1), Buffer.from('p'));
    const keys = [...fake.objects.keys()];
    expect(keys[0]).toMatch(/^env-a\/generations\//);
  });
});

describe('MinioArchiveStore 产物去重', () => {
  it('相同内容第二次上传命中既有条目，引用稳定不变；ref 为 s3:// 形式', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);

    const first = await store.putArtifact('sid-art', 'out/a.txt', Buffer.from('hello-content'));
    expect(first.deduplicated).toBe(false);
    expect(first.ref).toMatch(/^s3:\/\/dsh-archive\/artifacts\/sid-art\/[a-f0-9]{64}$/);

    const second = await store.putArtifact('sid-art', 'out/a-copy.txt', Buffer.from('hello-content'));
    expect(second.deduplicated).toBe(true);
    expect(second.ref).toBe(first.ref);
    expect(second.checksum).toBe(first.checksum);

    const other = await store.putArtifact('sid-art', 'out/b.txt', Buffer.from('other-content'));
    expect(other.deduplicated).toBe(false);
    expect(other.ref).not.toBe(first.ref);

    const readBack = await store.readArtifact('sid-art', first.checksum);
    expect(readBack?.toString()).toBe('hello-content');
  });

  it('产物路径含 .. 或绝对路径被拒绝；非法 sessionId 拒绝', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    await expect(store.putArtifact('sid-x', '../escape.txt', Buffer.from('x'))).rejects.toThrow();
    await expect(store.putArtifact('sid-x', '/etc/passwd', Buffer.from('x'))).rejects.toThrow();
    await expect(store.putArtifact('../bad', 'a.txt', Buffer.from('x'))).rejects.toThrow();
  });
});

describe('MinioArchiveStore 代次保留', () => {
  it('pruneGenerations 仅保留最近 retain 代，删除更早代的清单与载荷', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    const sid = 'sid-prune';
    for (let g = 1; g <= 3; g += 1) {
      await store.putGeneration(sid, manifest(sid, g), Buffer.from(`p${g}`));
    }

    await store.pruneGenerations(sid, 2);

    const list = await store.listGenerations(sid);
    expect(list.map((g) => g.generation)).toEqual([2, 3]);
    expect(fake.objects.has(`generations/${sid}/1.manifest.json`)).toBe(false);
    expect(fake.objects.has(`generations/${sid}/1.tar.zst`)).toBe(false);
  });

  it('retain<1 直接返回，不删除任何代', async () => {
    const fake = new FakeS3();
    const store = makeStore(fake);
    await store.putGeneration('sid-keep', manifest('sid-keep', 1), Buffer.from('p'));
    await store.pruneGenerations('sid-keep', 0);
    const list = await store.listGenerations('sid-keep');
    expect(list.map((g) => g.generation)).toEqual([1]);
  });
});

/** DELETE 强制 500 的假桶：其余方法走 FakeS3 真实语义。 */
class FailDeleteS3 extends FakeS3 {
  override async dispatch(req: S3TransportRequest): Promise<S3TransportResponse> {
    if (req.method === 'DELETE') {
      return { status: 500, headers: {}, body: Buffer.from('<Error><Code>InternalError</Code></Error>') };
    }
    return super.dispatch(req);
  }
}

describe('MinioArchiveStore 删除失败写墓碑并上报（BLK-7 / IMP-12）', () => {
  it('DELETE 5xx：await 后写墓碑、list 跳过被淘汰代、报告含失败明细，载荷留待 GC', async () => {
    const fake = new FailDeleteS3();
    const store = makeStore(fake);
    const sid = 'sid-5xx';
    for (let g = 1; g <= 3; g += 1) {
      await store.putGeneration(sid, manifest(sid, g), Buffer.from(`p${g}`));
    }

    const report = await store.pruneGenerations(sid, 1);

    // 失败分项上报：2 代被淘汰，2 次失败，2 个墓碑；不再静默吞错。
    expect(report.deleted).toBe(0);
    expect(report.tombstoned).toBe(2);
    expect(report.failures.map((f) => f.generation)).toEqual([1, 2]);
    expect(report.failures.every((f) => f.reason.length > 0)).toBe(true);

    // 清单口径：墓碑代不出现在 list；载荷对象仍在（孤儿，等 GC）。retain=1 保留最新代 3。
    const list = await store.listGenerations(sid);
    expect(list.map((g) => g.generation)).toEqual([3]);
    expect(fake.objects.has(`generations/${sid}/1.tar.zst`)).toBe(true);
    expect(fake.objects.has(`generations/${sid}/2.tar.zst`)).toBe(true);
    expect(fake.objects.has(`generations/${sid}/1.manifest.json.pruned`)).toBe(true);
    expect(fake.objects.has(`generations/${sid}/2.manifest.json.pruned`)).toBe(true);
  });

  it('GC 重试：DELETE 恢复后回收孤儿载荷与墓碑，报告 deleted 计数', async () => {
    const fail = new FailDeleteS3();
    const store = makeStore(fail);
    const sid = 'sid-gc';
    for (let g = 1; g <= 2; g += 1) {
      await store.putGeneration(sid, manifest(sid, g), Buffer.from(`p${g}`));
    }
    await store.pruneGenerations(sid, 1);
    expect(await store.listGenerations(sid)).toHaveLength(1);

    // 恢复可删除的假桶（同一对象表），GC 重试墓碑代次。
    const ok = new FakeS3();
    for (const [key, value] of fail.objects) ok.objects.set(key, value);
    const recovered = makeStore(ok);
    const gcReport = await recovered.gcTombstones(sid);

    expect(gcReport.deleted).toBe(1);
    expect(gcReport.failures).toHaveLength(0);
    expect(ok.objects.has(`generations/${sid}/1.tar.zst`)).toBe(false);
    expect(ok.objects.has(`generations/${sid}/1.manifest.json.pruned`)).toBe(false);
  });

  it('DELETE 404 视为删除成功，不计失败', async () => {
    class NotFoundDeleteS3 extends FakeS3 {
      override async dispatch(req: S3TransportRequest): Promise<S3TransportResponse> {
        if (req.method === 'DELETE') {
          return { status: 404, headers: {}, body: Buffer.from('<Error><Code>NoSuchKey</Code></Error>') };
        }
        return super.dispatch(req);
      }
    }
    const fake = new NotFoundDeleteS3();
    const store = makeStore(fake);
    await store.putGeneration('sid-404', manifest('sid-404', 1), Buffer.from('p'));
    const report = await store.pruneGenerations('sid-404', 1);
    expect(report.failures).toHaveLength(0);
  });
});
