import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { Logger } from '@nestjs/common';
import { parse as parseYaml } from 'yaml';

/** 三组件标识（与部署清单 / 同步器 targets 口径一致）。 */
export const RELEASE_COMPONENTS = ['platform-core', 'engine-bridge', 'portal'] as const;
export type ReleaseComponent = (typeof RELEASE_COMPONENTS)[number];

/** 三组件当前镜像 tag；单组件取不到时对应键为 null，整组不可用时 imageTags 为 null。 */
export interface ReleaseImageTags {
  'platform-core': string | null;
  'engine-bridge': string | null;
  portal: string | null;
}

export interface ReleaseBuilds {
  gitSha: string;
}

export interface ReleaseInfo {
  imageTags: ReleaseImageTags | null;
  builds: ReleaseBuilds | null;
}

export interface ReleaseInfoOptions {
  /** 进程环境变量替身（默认 process.env）。 */
  env?: Record<string, string | undefined>;
  /** 清单文件读取替身（默认 node:fs）。 */
  readFile?: (path: string) => string | null;
  /** Deployment 镜像引用读取替身（默认 incluster k8s API；单测注入）；返回完整 image ref，tag 在服务内剥离。 */
  deploymentImage?: (namespace: string, name: string) => Promise<string | null>;
  /** k8s API 单次超时（毫秒）。 */
  timeoutMs?: number;
}

type Plain = Record<string, unknown>;

function isPlainObject(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstNonEmpty(...values: Array<string | undefined>): string | null {
  for (const v of values) {
    const t = (v ?? '').trim();
    if (t) return t;
  }
  return null;
}

/** 从镜像引用中取 tag：剥离 registry/repo 与 @digest；无 tag 返回 null。 */
export function extractImageTag(image: string): string | null {
  const ref = image.split('@')[0] ?? image;
  const slash = ref.lastIndexOf('/');
  const last = slash >= 0 ? ref.slice(slash + 1) : ref;
  const colon = last.lastIndexOf(':');
  if (colon < 0) return null;
  const tag = last.slice(colon + 1).trim();
  return tag === '' ? null : tag;
}

interface InclusterCreds {
  server: string;
  token: string;
  ca: Buffer | null;
  namespace: string;
}

function loadInclusterCreds(env: Record<string, string | undefined>): InclusterCreds | null {
  const host = env.KUBERNETES_SERVICE_HOST?.trim();
  const port = env.KUBERNETES_SERVICE_PORT?.trim();
  if (!host || !port) return null;
  const tokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token';
  const caPath = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
  const nsPath = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';
  let token = '';
  try {
    token = readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return null;
  }
  let ca: Buffer | null = null;
  try {
    ca = existsSync(caPath) ? readFileSync(caPath) : null;
  } catch {
    ca = null;
  }
  let namespace = firstNonEmpty(env.POD_NAMESPACE, env.KUBERNETES_NAMESPACE) ?? '';
  if (!namespace) {
    try {
      namespace = readFileSync(nsPath, 'utf8').trim();
    } catch {
      namespace = '';
    }
  }
  return { server: `https://${host}:${port}`, token, ca, namespace };
}

function httpsGetJson<T>(creds: InclusterCreds, path: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const url = new URL(`${creds.server}${path}`);
    const req = https.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'GET',
        ca: creds.ca ?? undefined,
        rejectUnauthorized: creds.ca !== null,
        headers: { Authorization: `Bearer ${creds.token}`, accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            resolve(null);
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve((text ? (JSON.parse(text) as T) : null) as T);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

interface ManifestDoc {
  tags: Partial<Record<ReleaseComponent, string>>;
  gitSha: string | null;
}

function readManifestDoc(raw: string): ManifestDoc | null {
  let parsed: unknown;
  const text = raw.trim();
  try {
    parsed = text.startsWith('{') ? JSON.parse(text) : parseYaml(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const tags: Partial<Record<ReleaseComponent, string>> = {};
  let gitSha: string | null = null;

  const flatTags = parsed.imageTags;
  if (isPlainObject(flatTags)) {
    for (const c of RELEASE_COMPONENTS) {
      const v = flatTags[c];
      if (typeof v === 'string' && v.trim()) tags[c] = v.trim();
    }
  }

  const components = parsed.components;
  if (isPlainObject(components)) {
    for (const c of RELEASE_COMPONENTS) {
      const entry = components[c];
      if (!isPlainObject(entry)) continue;
      const fromImage = typeof entry.image === 'string' ? extractImageTag(entry.image) : null;
      const rawTag = typeof entry.tag === 'string' ? entry.tag : fromImage;
      if (rawTag && rawTag.trim()) tags[c] = rawTag.trim();
      if (!gitSha && typeof entry.gitSha === 'string' && entry.gitSha.trim()) {
        gitSha = entry.gitSha.trim();
      }
    }
  }

  const builds = parsed.builds;
  if (isPlainObject(builds) && typeof builds.gitSha === 'string' && builds.gitSha.trim()) {
    gitSha = builds.gitSha.trim();
  }
  if (!gitSha && typeof parsed.gitSha === 'string' && parsed.gitSha.trim()) {
    gitSha = parsed.gitSha.trim();
  }
  return { tags, gitSha };
}

/**
 * 发布版本信息服务：为管理端 runtime/status 提供三组件当前镜像 tag 与构建号（gitSha）。
 *
 * 取数优先级（任一层失败均降级，不向接口抛 500）：
 * 1. 发布清单文件（`DSH__ADMIN__RELEASE_MANIFEST` 指定路径，或默认
 *    `/etc/dsh/releases/latest.yaml`、仓库内 `deploy/releases/latest.yaml`）；
 * 2. 同命名空间 Deployment 镜像（incluster k8s API；清单未就绪或缺组件时兜底）；
 * 3. 环境变量 gitSha（`GIT_SHA` / `DSH__BUILD__GITSHA`）。
 *
 * 整组 tag 均取不到 → `imageTags=null`；gitSha 取不到 → `builds=null`；前端按可选字段容错。
 */
export class ReleaseInfoService {
  private readonly logger = new Logger('ReleaseInfoService');
  private readonly env: Record<string, string | undefined>;
  private readonly readFile: (path: string) => string | null;
  private readonly deploymentImage: (namespace: string, name: string) => Promise<string | null>;
  private readonly timeoutMs: number;

  constructor(options: ReleaseInfoOptions = {}) {
    this.env = options.env ?? process.env;
    this.readFile = options.readFile ?? defaultReadFile;
    this.deploymentImage = options.deploymentImage ?? this.defaultDeploymentImage.bind(this);
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  /** 汇总三组件 tag 与 gitSha；任何读取失败都降级为 null，不抛错。 */
  async describe(): Promise<ReleaseInfo> {
    const tags: Partial<Record<ReleaseComponent, string>> = {};
    let gitSha: string | null = null;

    // 1. 发布清单
    try {
      const manifest = this.readManifest();
      if (manifest) {
        Object.assign(tags, manifest.tags);
        gitSha = manifest.gitSha;
      }
    } catch (error) {
      this.warn('发布清单读取失败，回落 Deployment/环境变量', error);
    }

    // 2. Deployment 兜底（补齐清单缺失的组件）
    try {
      const creds = loadInclusterCreds(this.env);
      const namespace = creds?.namespace ?? '';
      for (const component of RELEASE_COMPONENTS) {
        if (tags[component]) continue;
        const raw = await this.deploymentImage(namespace, component);
        const tag = raw ? extractImageTag(raw) : null;
        if (tag) tags[component] = tag;
      }
    } catch (error) {
      this.warn('k8s Deployment 读取失败，对应组件 tag 置空', error);
    }

    // 3. gitSha 环境变量兜底
    if (!gitSha) {
      gitSha = firstNonEmpty(this.env.GIT_SHA, this.env.DSH__BUILD__GITSHA);
    }

    const resolved = RELEASE_COMPONENTS.filter((c) => tags[c]).length;
    const imageTags: ReleaseImageTags | null =
      resolved === 0
        ? null
        : {
            'platform-core': tags['platform-core'] ?? null,
            'engine-bridge': tags['engine-bridge'] ?? null,
            portal: tags.portal ?? null,
          };
    const builds: ReleaseBuilds | null = gitSha ? { gitSha } : null;
    return { imageTags, builds };
  }

  private readManifest(): ManifestDoc | null {
    const explicit = this.env.DSH__ADMIN__RELEASE_MANIFEST?.trim();
    const candidates = explicit
      ? [explicit]
      : ['/etc/dsh/releases/latest.yaml', 'deploy/releases/latest.yaml'];
    for (const path of candidates) {
      const raw = this.readFile(path);
      if (raw == null) continue;
      const doc = readManifestDoc(raw);
      if (doc) return doc;
    }
    return null;
  }

  private async defaultDeploymentImage(namespace: string, name: string): Promise<string | null> {
    const creds = loadInclusterCreds(this.env);
    if (!creds || !creds.namespace || !namespace) return null;
    const path = `/apis/apps/v1/namespaces/${creds.namespace}/deployments/${name}`;
    const res = await httpsGetJson<{
      spec?: { template?: { spec?: { containers?: Array<{ image?: string }> } } };
    }>(creds, path, this.timeoutMs);
    const image = res?.spec?.template?.spec?.containers?.[0]?.image;
    return typeof image === 'string' ? image : null;
  }

  private warn(message: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(`${message}：${detail}`);
  }
}

function defaultReadFile(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}
