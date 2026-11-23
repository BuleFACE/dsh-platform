import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { MinioS3Client, type S3Transport, type S3TransportRequest, type S3TransportResponse } from './minio-s3-client.js';

const BUCKET = 'dsh-archive';
const ENDPOINT = 'http://127.0.0.1:9000';

/** 内存假桶：按 S3 语义响应 PUT/GET/DELETE/ListObjectsV2，供单测注入。 */
class FakeS3 implements S3Transport {
  readonly objects = new Map<string, Buffer>();
  readonly calls: S3TransportRequest[] = [];
  /** 强制下一次响应状态码（用于 5xx 路径）。 */
  forceStatus: number | undefined;

  async dispatch(req: S3TransportRequest): Promise<S3TransportResponse> {
    this.calls.push(req);
    const key = decodeKey(req.path, BUCKET);

    if (req.method === 'PUT') {
      if (this.forceStatus !== undefined) {
        return { status: this.forceStatus, headers: {}, body: Buffer.from('<Error><Code>InternalError</Code></Error>', 'utf8') };
      }
      this.objects.set(key, req.body);
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    }
    if (req.method === 'DELETE') {
      this.objects.delete(key);
      return { status: 204, headers: {}, body: Buffer.alloc(0) };
    }
    // GET：ListObjectsV2 或对象读取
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
        body: Buffer.from('<Error><Code>NoSuchKey</Code><Message>key not found</Message></Error>', 'utf8'),
      };
    }
    if (this.forceStatus !== undefined) {
      return { status: this.forceStatus, headers: {}, body: Buffer.from('<Error><Code>InternalError</Code></Error>', 'utf8') };
    }
    return { status: 200, headers: {}, body };
  }
}

function decodeKey(path: string, bucket: string): string {
  const prefix = `/${bucket}/`;
  return decodeURIComponent(path.startsWith(prefix) ? path.slice(prefix.length) : path.slice(1));
}

function makeClient(fake: FakeS3): MinioS3Client {
  return new MinioS3Client({
    endpoint: ENDPOINT,
    bucket: BUCKET,
    accessKey: 'test-access',
    secretKey: 'test-secret-0123456789',
    transport: fake,
  });
}

describe('MinioS3Client SigV4 与请求语义', () => {
  it('PUT 携带 SigV4 Authorization、host 与内容哈希；body 原样落桶', async () => {
    const fake = new FakeS3();
    const client = makeClient(fake);
    const body = Buffer.from('payload-bytes');

    await client.putObject('generations/sid/1.tar.zst', body, 'application/zstd');

    expect(fake.calls).toHaveLength(1);
    const req = fake.calls[0];
    expect(req.method).toBe('PUT');
    expect(req.path).toBe(`/${BUCKET}/generations/sid/1.tar.zst`);
    expect(req.body.equals(body)).toBe(true);
    expect(req.headers.host).toBe('127.0.0.1:9000');
    expect(req.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(body).digest('hex'));
    expect(req.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access\/[^/]+\/[^/]+\/s3\/aws4_request/,
    );
    expect(req.headers['content-length']).toBe(String(body.length));
    expect(req.headers.authorization).toContain(
      'SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date',
    );
    expect(fake.objects.get('generations/sid/1.tar.zst')?.equals(body)).toBe(true);
  });

  it('GET 存在对象返回字节；404 返回 null；5xx 抛错', async () => {
    const fake = new FakeS3();
    const client = makeClient(fake);
    await client.putObject('artifacts/sid/abc', Buffer.from('artifact'));

    const hit = await client.getObject('artifacts/sid/abc');
    expect(hit?.toString()).toBe('artifact');

    const missing = await client.getObject('artifacts/sid/nope');
    expect(missing).toBeNull();

    fake.forceStatus = 500;
    await expect(client.getObject('artifacts/sid/abc')).rejects.toThrow(/500 InternalError/);
  });

  it('PUT 非 2xx 抛错（不得把 411/5xx 当成功）', async () => {
    const fake = new FakeS3();
    const client = makeClient(fake);
    fake.forceStatus = 411;
    await expect(client.putObject('k', Buffer.from('x'))).rejects.toThrow(/411/);
  });

  it('DELETE 存在/不存在对象均不抛；404 视为已删除', async () => {
    const fake = new FakeS3();
    const client = makeClient(fake);
    await client.putObject('generations/sid/1.tar.zst', Buffer.from('x'));
    await client.deleteObject('generations/sid/1.tar.zst');
    expect(fake.objects.has('generations/sid/1.tar.zst')).toBe(false);
    await expect(client.deleteObject('generations/sid/1.tar.zst')).resolves.toBeUndefined();
  });

  it('ListObjectsV2 按前缀返回键列表', async () => {
    const fake = new FakeS3();
    const client = makeClient(fake);
    await client.putObject('generations/sid/1.manifest.json', Buffer.from('{}'));
    await client.putObject('generations/sid/1.tar.zst', Buffer.from('x'));
    await client.putObject('artifacts/sid/meta', Buffer.from('m'));

    const genKeys = await client.listKeys('generations/sid/');
    expect(genKeys.sort()).toEqual(['generations/sid/1.manifest.json', 'generations/sid/1.tar.zst']);
  });

  it('endpoint/bucket 为空构造即拒绝；非法协议拒绝', () => {
    expect(() => new MinioS3Client({ endpoint: '', bucket: 'b', accessKey: 'a', secretKey: 's' })).toThrow();
    expect(
      () => new MinioS3Client({ endpoint: 'ftp://host', bucket: 'b', accessKey: 'a', secretKey: 's' }),
    ).toThrow();
  });
});
