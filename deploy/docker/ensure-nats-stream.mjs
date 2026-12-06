/**
 * 23 批 · k3s 可用集 initContainer 脚本：幂等确保 NATS JetStream 流存在且与目标配置对齐。
 * 29 批 I61 扩面：除 `DSH_SESSIONS` 外，**同时**确保组织事件流 `ORG_EVENTS`（I30 的目标值）。
 *
 * 为什么必须放进部署：B29 第 7 波的冒烟里，`ORG_EVENTS` 是**用适配器手工建的**——它不是部署产物，
 * 换一台机、重建命名空间就没了；而 platform-core 启动期 `ensureOrgEventsStream` 只是兜底，
 * init 容器先把流建好，Pod 才不会在「建流 + 对齐」上多花一次失败重试。
 *
 * 三条纪律：
 *   1. **幂等三态**：`created`（不存在→建）/ `unchanged`（一致→跳过）/ `updated`（漂移→对齐），
 *      与 I30 的 `ensureOrgEventsStream` 语义一致；update 是「先合并再整体替换」，不丢既有多余字段。
 *   2. **只对齐声明的字段**：subjects / retention / storage / discard / max_bytes（会话流），
 *      外加 max_age / duplicate_window / num_replicas / allow_msg_ttl（组织事件流）。其余字段一律不动。
 *   3. **失败大声退出**：连不上（重试 30 次×2s）或建/改失败 → `process.exit(1)`，让 initContainer 卡住 Pod
 *      —— 流没建好就起业务进程，只会把「静默丢事件」带到运行期。
 *
 * 用法（镜像内）：`node /app/ensure-nats-stream.mjs`
 * env：
 *   NATS_URL                  默认 nats://127.0.0.1:4222
 *   NATS_STREAM               默认 DSH_SESSIONS      （会话流名）
 *   NATS_SUBJECT              默认 dsh.session.>     （会话流 subjects）
 *   NATS_SESSION_MAX_BYTES    默认 268435456（256MiB）
 *   NATS_ORG_STREAM           默认 ORG_EVENTS        （组织事件流名；空串=跳过组织流）
 *   NATS_ORG_SUBJECT          默认 dsh.org.>
 *   NATS_ORG_MAX_BYTES        默认 268435456（256MiB）
 *
 * 测试：`node --test deploy/docker/ensure-nats-stream.test.mjs`（只测纯函数，不连 NATS）
 */
import { pathToFileURL } from 'node:url';

/** 7 天 / 2 分钟，单位纳秒（NATS 的时间字段是纳秒）。 */
export const DAY_NS = 24 * 60 * 60 * 1_000_000_000;
export const ORG_MAX_AGE_NS = 7 * DAY_NS;
export const ORG_DUPLICATE_WINDOW_NS = 2 * 60 * 1_000_000_000;

const DEFAULT_SESSION_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_ORG_MAX_BYTES = 256 * 1024 * 1024;

function intOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 纯函数：把 env 读成结构化配置（测试直接喂对象，不碰 process.env）。 */
export function readConfig(env = {}) {
  const orgStream = env.NATS_ORG_STREAM === undefined ? 'ORG_EVENTS' : String(env.NATS_ORG_STREAM).trim();
  return {
    url: env.NATS_URL || 'nats://127.0.0.1:4222',
    session: {
      name: env.NATS_STREAM || 'DSH_SESSIONS',
      subject: env.NATS_SUBJECT || 'dsh.session.>',
      maxBytes: intOr(env.NATS_SESSION_MAX_BYTES, DEFAULT_SESSION_MAX_BYTES),
    },
    // 空串 = 明确不要组织流（老环境只想管会话流时用）
    org:
      orgStream === ''
        ? null
        : {
            name: orgStream,
            subject: env.NATS_ORG_SUBJECT || 'dsh.org.>',
            maxBytes: intOr(env.NATS_ORG_MAX_BYTES, DEFAULT_ORG_MAX_BYTES),
          },
  };
}

/** 纯函数：期望的流配置（与 I30 buildOrgEventsStreamConfig 逐项一致）。 */
export function desiredStreams(config) {
  const streams = [
    {
      name: config.session.name,
      subjects: [config.session.subject],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_bytes: config.session.maxBytes,
    },
  ];
  if (config.org) {
    streams.push({
      name: config.org.name,
      subjects: [config.org.subject],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_bytes: config.org.maxBytes,
      max_age: ORG_MAX_AGE_NS,
      duplicate_window: ORG_DUPLICATE_WINDOW_NS,
      num_replicas: 1,
      // 流级 per-message TTL 开关（服务端 ≥2.11）；现场已 update 为 true，漂移检测必须认这个字段，
      // 否则现场 true、脚本仍判漂移 → 每轮 initContainer 无脑 update 重建。
      allow_msg_ttl: true,
    });
  }
  return streams;
}

function sameSubjects(actual, desired) {
  const a = Array.isArray(actual) ? [...actual].sort() : [];
  const b = Array.isArray(desired) ? [...desired].sort() : [];
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * 纯函数：对比「实际流配置」与「期望」，返回漂移字段名（空数组 = 一致）。
 * 只比期望里声明过的字段；实际多出来的字段（max_msgs、storage 细节等）不算漂移。
 */
export function diffStream(actual, desired) {
  const drifted = [];
  if (!sameSubjects(actual?.config?.subjects, desired.subjects)) drifted.push('subjects');
  for (const field of ['retention', 'storage', 'discard', 'max_bytes', 'max_age', 'duplicate_window', 'num_replicas', 'allow_msg_ttl']) {
    if (desired[field] === undefined) continue;
    if (actual?.config?.[field] !== desired[field]) drifted.push(field);
  }
  return drifted;
}

/** 纯函数：update 用的合并配置（先合并再整体替换，避免把未声明的字段冲掉）。 */
export function mergeStreamConfig(actualConfig, desired) {
  return { ...(actualConfig ?? {}), ...desired };
}

function isNotFound(error) {
  const code = error?.code ?? error?.api_error?.code;
  if (String(code ?? '') === '404') return true;
  // 兜底只认「流不存在」的语义串；不要把任意错误（含 404 字样）当成不存在
  return /stream not found/i.test(String(error?.message ?? ''));
}

/**
 * 确保一条流：不存在→add；存在且一致→unchanged；存在但漂移→update。
 * `jsm.streams` 是**子面**（真客户端形状，I30 的真机教训：manager 顶层没有 info/add/update）。
 */
export async function ensureOne(jsm, desired, log = console.log) {
  let info;
  try {
    info = await jsm.streams.info(desired.name);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await jsm.streams.add(desired);
    log(`[ensure-stream] ${desired.name} created subjects=${desired.subjects.join(',')} max_bytes=${desired.max_bytes}`);
    return { name: desired.name, action: 'created', drifted: [] };
  }
  const drifted = diffStream(info, desired);
  if (drifted.length === 0) {
    log(`[ensure-stream] ${desired.name} 已存在且一致，跳过`);
    return { name: desired.name, action: 'unchanged', drifted };
  }
  await jsm.streams.update(desired.name, mergeStreamConfig(info.config, desired));
  log(`[ensure-stream] ${desired.name} 已对齐 drifted=${drifted.join(',')}`);
  return { name: desired.name, action: 'updated', drifted };
}

export async function ensureStreams(nc, config, log = console.log) {
  const jsm = await nc.jetstreamManager();
  const results = [];
  for (const desired of desiredStreams(config)) {
    results.push(await ensureOne(jsm, desired, log));
  }
  return results;
}

async function connectWithRetry(url, { attempts = 30, delayMs = 2000, sleep } = {}) {
  const pause = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { createRequire } = await import('node:module');
  const require = createRequire('/app/package.json');
  const { connect } = require('nats');
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await connect({ servers: url, maxReconnectAttempts: 1 });
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await pause(delayMs);
    }
  }
  throw lastError;
}

async function main() {
  const config = readConfig(process.env);
  const nc = await connectWithRetry(config.url);
  try {
    const results = await ensureStreams(nc, config);
    const bad = results.filter((r) => r.action === 'updated' && r.drifted.length === 0);
    if (bad.length > 0) throw new Error('对齐结果自相矛盾');
  } finally {
    await nc.close();
  }
  process.exit(0);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(`[ensure-stream] 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
