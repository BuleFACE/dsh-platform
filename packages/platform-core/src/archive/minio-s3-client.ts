import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * MinIO / S3 兼容对象存储轻量客户端（段 2）。
 *
 * 边界：零新增三方依赖——签名用 `node:crypto` 手写 AWS SigV4，传输用 `node:http/https`。
 * 仅覆盖存档后端所需的 PUT / GET / DELETE / ListObjectsV2，不实现预签名、分段上传等外延能力。
 * 传输层抽象为 {@link S3Transport}，单测可注入桩，不触网。
 */

export interface S3TransportRequest {
  method: string;
  /** 含 bucket 的规范路径，如 `/dsh-archive/generations/sid/1.manifest.json`。 */
  path: string;
  /** 查询参数（未编码）。 */
  query: Record<string, string>;
  /** 已签名请求头。 */
  headers: Record<string, string>;
  body: Buffer;
}

export interface S3TransportResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** 传输端口：默认走 node:http/https；测试注入桩实现。 */
export interface S3Transport {
  dispatch(req: S3TransportRequest): Promise<S3TransportResponse>;
}

export interface MinioS3ClientOptions {
  /** 形如 `http://192.168.66.10:9000`。 */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** S3 区域；MinIO 本地部署默认 `us-east-1`。 */
  region?: string;
  /** 请求超时（毫秒），默认 30s。 */
  timeoutMs?: number;
  /** 测试注入传输层。 */
  transport?: S3Transport;
}

const SERVICE = 's3';
const DEFAULT_REGION = 'us-east-1';
const DEFAULT_TIMEOUT_MS = 30_000;

export class MinioS3Client {
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly region: string;
  private readonly timeoutMs: number;
  private readonly transport: S3Transport;

  constructor(options: MinioS3ClientOptions) {
    if (!options.endpoint.trim()) throw new Error('MinIO endpoint 不能为空');
    if (!options.bucket.trim()) throw new Error('MinIO bucket 不能为空');
    this.endpoint = new URL(options.endpoint.trim());
    if (this.endpoint.protocol !== 'http:' && this.endpoint.protocol !== 'https:') {
      throw new Error(`MinIO endpoint 协议非法：${this.endpoint.protocol}`);
    }
    this.bucket = options.bucket.trim();
    this.accessKey = options.accessKey;
    this.secretKey = options.secretKey;
    this.region = options.region?.trim() || DEFAULT_REGION;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.transport = options.transport ?? new NodeHttpTransport(this.endpoint, this.timeoutMs);
  }

  /** 上传对象；body 为空时传 Buffer.alloc(0)。 */
  async putObject(key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const res = await this.call('PUT', key, {}, body, contentType);
    this.throwIfUnsuccessful('PUT', key, res);
  }

  /** 读取对象；不存在（404）返回 null，其余 4xx/5xx 抛错。 */
  async getObject(key: string): Promise<Buffer | null> {
    const res = await this.call('GET', key, {}, Buffer.alloc(0), undefined);
    if (res.status === 404) return null;
    this.throwIfUnsuccessful('GET', key, res);
    return res.body;
  }

  /** 删除对象；404 视为已删除，不抛。 */
  async deleteObject(key: string): Promise<void> {
    const res = await this.call('DELETE', key, {}, Buffer.alloc(0), undefined);
    if (res.status === 404) return;
    this.throwIfUnsuccessful('DELETE', key, res);
  }

  /** ListObjectsV2 全量翻页，返回对象键（不含 bucket）。 */
  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let continuationToken: string | undefined;
    for (;;) {
      const query: Record<string, string> = { 'list-type': '2', prefix };
      if (continuationToken) query['continuation-token'] = continuationToken;
      const res = await this.call('GET', '', query, Buffer.alloc(0), undefined);
      this.throwIfUnsuccessful('LIST', prefix, res);
      const xml = res.body.toString('utf8');
      keys.push(...extractXmlTags(xml, 'Key'));
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      if (!truncated) break;
      const next = extractXmlTag(xml, 'NextContinuationToken');
      if (!next) break;
      continuationToken = next;
    }
    return keys;
  }

  // --------------------------------------------------------------- internal

  private async call(
    method: string,
    key: string,
    query: Record<string, string>,
    body: Buffer,
    contentType: string | undefined,
  ): Promise<S3TransportResponse> {
    const now = new Date();
    const amzDate = toAmzDate(now);
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);

    const host = this.endpoint.host;
    const headers: Record<string, string> = {
      host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      'content-length': String(body.length),
    };
    if (contentType) headers['content-type'] = contentType;

    const canonicalUri = `/${this.bucket}/${encodeKey(key)}`;
    const canonicalQuery = canonicalQueryString(query);
    const canonicalHeaders = canonicalHeaderString(headers);
    const signedHeaders = Object.keys(headers).sort().join(';');

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.region}/${SERVICE}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
    ].join('\n');

    const signingKey = deriveSigningKey(this.secretKey, dateStamp, this.region);
    const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const path = canonicalUri + (canonicalQuery ? `?${canonicalQuery}` : '');
    return this.transport.dispatch({ method, path, query, headers, body });
  }

  private throwIfUnsuccessful(op: string, key: string, res: S3TransportResponse): void {
    if (res.status >= 200 && res.status < 300) return;
    const xml = res.body.toString('utf8');
    const code = extractXmlTag(xml, 'Code') ?? 'HTTP';
    const message = extractXmlTag(xml, 'Message') ?? '';
    throw new Error(`S3 ${op} ${key} -> ${res.status} ${code}: ${message}`);
  }
}

// --------------------------------------------------------------- SigV4 助手

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function toAmzDate(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`
  );
}

function encodeKey(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function canonicalQueryString(query: Record<string, string>): string {
  return Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
    .join('&');
}

function canonicalHeaderString(headers: Record<string, string>): string {
  return Object.keys(headers)
    .sort()
    .map((k) => `${k}:${(headers[k] ?? '').trim()}\n`)
    .join('');
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string): Buffer {
  const kDate = createHmac('sha256', `AWS4${secretKey}`).update(dateStamp).digest();
  const kRegion = createHmac('sha256', kDate).update(region).digest();
  const kService = createHmac('sha256', kRegion).update(SERVICE).digest();
  return createHmac('sha256', kService).update('aws4_request').digest();
}

// --------------------------------------------------------------- XML 提取（最小够用）

function extractXmlTags(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    out.push(xmlUnescape(match[1] ?? ''));
  }
  return out;
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  return extractXmlTags(xml, tag)[0];
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

// --------------------------------------------------------------- 默认传输层

class NodeHttpTransport implements S3Transport {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;

  constructor(endpoint: URL, timeoutMs: number) {
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
  }

  dispatch(req: S3TransportRequest): Promise<S3TransportResponse> {
    const lib = this.endpoint.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const request = lib.request(
        {
          hostname: this.endpoint.hostname,
          port: this.endpoint.port || (this.endpoint.protocol === 'https:' ? 443 : 80),
          path: req.path,
          method: req.method,
          headers: req.headers,
          timeout: this.timeoutMs,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      request.on('error', reject);
      request.on('timeout', () => {
        request.destroy(new Error(`S3 请求超时（${req.method} ${req.path}）`));
      });
      if (req.body.length > 0) request.write(req.body);
      request.end();
    });
  }
}
