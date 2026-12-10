/**
 * B33-I05 · 命令面资源幂等确保脚本（流 ×2 + KV 桶 ×1；结果主题为声明项，不建）。
 *
 * 结构照抄 `deploy/docker/ensure-nats-stream.mjs`：
 *   四个纯函数 `readConfig` / `desiredResources` / `diffStream` / `mergeStreamConfig`
 *   （KV 侧补 `diffKV`）+ 一个 CLI 入口；纯函数可被 `node --test` 直喂对象，不连 NATS。
 *
 * 纪律（继承 G-1 回执 L1 与立项书 §七）：
 *   1. **幂等三态**：`created`（不存在→建）/ `unchanged`（一致→跳过）/ `updated`（漂移→对齐）；
 *      update 是「先合并再整体替换」，不丢既有未声明字段。
 *   2. **只对齐声明字段**：subjects / retention / storage / discard / max_msgs /
 *      max_age / num_replicas / allow_msg_ttl；KV 对齐 ttl（max_age）与 history（max_msgs_per_subject）。
 *      其余字段一律不动。
 *   3. **per-msg TTL 只在命令流开启**（2026-12-10 口径，NATS 2.15 基线）：
 *      `DSH_COMMANDS` 声明 `allow_msg_ttl=true`，发布侧以 `Nats-TTL=300s` 携带在途 TTL
 *      （命令 5 分钟未被消费即作废，防止堆积后的过期命令被补跑）；
 *      **`DSH_COMMANDS_DLQ` 与 KV 一律不声明该字段**——DLQ 不吃 per-msg TTL
 *      （否则死信会自己消失、无法复盘），其过期只靠流 `max_age=7d`；KV 过期只靠桶级 ttl=24h。
 *   4. `replicas=1` 是单节点硬约束（G-1 §二/§五），不得写 3。
 *
 * 用法：
 *   node scripts/ci/ensure-b33-command-resources.mjs --dry-run   # 不连 NATS，打印四条目标资源后退 0
 *   node scripts/ci/ensure-b33-command-resources.mjs            # 连 NATS，幂等对齐
 * env：
 *   NATS_URL                  默认 nats://127.0.0.1:4222
 *   NATS_COMMANDS_STREAM      默认 DSH_COMMANDS
 *   NATS_COMMANDS_DLQ_STREAM  默认 DSH_COMMANDS_DLQ
 *   NATS_COMMAND_STATE_KV     默认 dsh_command_state
 *   NATS_COMMAND_MAX_MSGS     默认 1000000（DSH_COMMANDS 流 max_msgs）
 *
 * 测试：`node --test scripts/ci/ensure-b33-command-resources.test.mjs`（只测纯函数，不连 NATS）。
 */
import { pathToFileURL } from 'node:url';

/** 1 小时，单位纳秒（NATS 时间字段是纳秒）。 */
export const HOUR_NS = 60 * 60 * 1_000_000_000;
/** 1 天 = 24h，单位纳秒。 */
export const DAY_NS = 24 * HOUR_NS;
/** DSH_COMMANDS 流保留 24h；DSH_COMMANDS_DLQ 流保留 7d。 */
export const COMMANDS_MAX_AGE_NS = DAY_NS;
export const DLQ_MAX_AGE_NS = 7 * DAY_NS;
/** KV `dsh_command_state` 桶级 ttl 24h；history=1。 */
export const KV_TTL_NS = DAY_NS;
export const KV_HISTORY = 1;
/** DSH_COMMANDS 流 max_msgs=1000000（立项书 §4.2）。 */
export const COMMAND_MAX_MSGS = 1_000_000;

function nonNegativeIntOr(value, fallback, label) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`非法 env ${label}: ${String(value)}（须为非负整数）`);
  }
  return Math.floor(n);
}

/** 纯函数：把 env 读成结构化配置（测试直接喂对象，不碰 process.env）。 */
export function readConfig(env = {}) {
  const url = env.NATS_URL || 'nats://127.0.0.1:4222';
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error('非法 env NATS_URL：空地址');
  }
  return {
    url,
    commands: {
      name: env.NATS_COMMANDS_STREAM || 'DSH_COMMANDS',
      subject: 'dsh.cmd.>',
    },
    dlq: {
      name: env.NATS_COMMANDS_DLQ_STREAM || 'DSH_COMMANDS_DLQ',
      // L04 死信名收编：`dsh.cmddlq.>`（剥 `dsh.cmd.` 前缀换 `dsh.cmddlq.`）；
      // 与命令前缀 `dsh.cmd.>` 互不包含，不构成流主题 overlap。
      subject: 'dsh.cmddlq.>',
    },
    stateKv: {
      name: env.NATS_COMMAND_STATE_KV || 'dsh_command_state',
      ttlNs: KV_TTL_NS,
      history: KV_HISTORY,
    },
    maxMsgs: nonNegativeIntOr(env.NATS_COMMAND_MAX_MSGS, COMMAND_MAX_MSGS, 'NATS_COMMAND_MAX_MSGS'),
  };
}

/**
 * 纯函数：期望的资源集合。
 * 返回 `{ streams: [...], kvs: [...], subjects: [...] }`；
 * `subjects` 里的结果主题只做声明，不由本脚本创建（与命令前缀分离，避免 worker 自消费）。
 */
export function desiredResources(config) {
  const streams = [
    {
      name: config.commands.name,
      subjects: [config.commands.subject],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_msgs: config.maxMsgs,
      max_age: COMMANDS_MAX_AGE_NS,
      num_replicas: 1,
      // per-msg TTL 只在命令流开启：发布侧带 `Nats-TTL=300s`；DLQ / KV 不声明该字段。
      allow_msg_ttl: true,
    },
    {
      name: config.dlq.name,
      subjects: [config.dlq.subject],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_age: DLQ_MAX_AGE_NS,
      num_replicas: 1,
    },
  ];
  const kvs = [
    {
      name: config.stateKv.name,
      // KV 键：`<commandId>`；value 形状见契约 §6（状态机快照）。
      ttlNs: config.stateKv.ttlNs,
      history: config.stateKv.history,
    },
  ];
  const subjects = [
    {
      name: 'dsh.cmdresult.<commandId>',
      note: '命令结果主题，与命令前缀 dsh.cmd.> 分离；仅声明，本脚本不创建。',
    },
  ];
  return { streams, kvs, subjects };
}

function sameSubjects(actual, desired) {
  const a = Array.isArray(actual) ? [...actual].sort() : [];
  const b = Array.isArray(desired) ? [...desired].sort() : [];
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 纯函数：对比「实际流配置」与「期望」，返回漂移字段名（空数组 = 一致）。只比期望声明过的字段。 */
export function diffStream(actual, desired) {
  const drifted = [];
  if (!sameSubjects(actual?.config?.subjects, desired.subjects)) drifted.push('subjects');
  for (const field of ['retention', 'storage', 'discard', 'max_msgs', 'max_age', 'num_replicas', 'allow_msg_ttl']) {
    if (desired[field] === undefined) continue;
    if (actual?.config?.[field] !== desired[field]) drifted.push(field);
  }
  return drifted;
}

/** 纯函数：update 用的合并配置（先合并再整体替换，避免把未声明字段冲掉）。 */
export function mergeStreamConfig(actualConfig, desired) {
  return { ...(actualConfig ?? {}), ...desired };
}

/**
 * 纯函数：对比 KV 桶（其 backing 流名为 `KV_<bucket>`）与期望。
 * 声明字段：桶级 ttl（backing 流 `max_age`）、history（backing 流 `max_msgs_per_subject`）。
 * 返回漂移字段名（空数组 = 一致）。
 */
export function diffKV(actual, desired) {
  const drifted = [];
  const config = actual?.config ?? {};
  if (Number(config.max_age) !== desired.ttlNs) drifted.push('ttl');
  if (Number(config.max_msgs_per_subject) !== desired.history) drifted.push('history');
  return drifted;
}

function isNotFound(error) {
  const code = error?.code ?? error?.api_error?.code;
  if (String(code ?? '') === '404') return true;
  return /stream not found|bucket not found/i.test(String(error?.message ?? ''));
}

/** 确保一条流：不存在→add；一致→unchanged；漂移→update。 */
export async function ensureStream(jsm, desired, log = console.log) {
  let info;
  try {
    info = await jsm.streams.info(desired.name);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await jsm.streams.add(desired);
    log(`[ensure-b33] ${desired.name} created subjects=${desired.subjects.join(',')} max_msgs=${desired.max_msgs} max_age=${desired.max_age}ns replicas=${desired.num_replicas}`);
    return { name: desired.name, kind: 'stream', action: 'created', drifted: [] };
  }
  const drifted = diffStream(info, desired);
  if (drifted.length === 0) {
    log(`[ensure-b33] ${desired.name} 已存在且一致，跳过`);
    return { name: desired.name, kind: 'stream', action: 'unchanged', drifted };
  }
  await jsm.streams.update(desired.name, mergeStreamConfig(info.config, desired));
  log(`[ensure-b33] ${desired.name} 已对齐 drifted=${drifted.join(',')}`);
  return { name: desired.name, kind: 'stream', action: 'updated', drifted };
}

/** 确保一个 KV 桶：不存在→views.kv 建桶；一致→unchanged；漂移→update backing 流。 */
export async function ensureKV(js, jsm, desired, log = console.log) {
  const backingName = `KV_${desired.name}`;
  let info;
  try {
    info = await jsm.streams.info(backingName);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    // views.kv 的 ttl 选项单位为毫秒（库内 nanos(ms) 转纳秒）；此处由 ns 换算。
    await js.views.kv(desired.name, { ttl: Math.round(desired.ttlNs / 1_000_000), history: desired.history });
    log(`[ensure-b33] KV ${desired.name} created ttl=${desired.ttlNs}ns history=${desired.history}`);
    return { name: desired.name, kind: 'kv', action: 'created', drifted: [] };
  }
  const drifted = diffKV(info, desired);
  if (drifted.length === 0) {
    log(`[ensure-b33] KV ${desired.name} 已存在且一致，跳过`);
    return { name: desired.name, kind: 'kv', action: 'unchanged', drifted };
  }
  const merged = mergeStreamConfig(info.config, {
    max_age: desired.ttlNs,
    max_msgs_per_subject: desired.history,
  });
  await jsm.streams.update(backingName, merged);
  log(`[ensure-b33] KV ${desired.name} 已对齐 drifted=${drifted.join(',')}`);
  return { name: desired.name, kind: 'kv', action: 'updated', drifted };
}

/** 确保全部资源：两条流 + 一个 KV 桶；结果主题仅打印声明。 */
export async function ensureAll(nc, config, log = console.log) {
  const jsm = await nc.jetstreamManager();
  const js = await nc.jetstream();
  const { streams, kvs, subjects } = desiredResources(config);
  const results = [];
  for (const desired of streams) results.push(await ensureStream(jsm, desired, log));
  for (const desired of kvs) results.push(await ensureKV(js, jsm, desired, log));
  for (const subject of subjects) log(`[ensure-b33] 声明结果主题 ${subject.name}（不创建）`);
  return results;
}

function printDryRun(config) {
  const { streams, kvs, subjects } = desiredResources(config);
  process.stdout.write(`[dry-run] 命令面目标资源清单（NATS 未连接）\n`);
  for (const s of streams) {
    process.stdout.write(
      `  stream  ${s.name}  subjects=${s.subjects.join(',')} retention=${s.retention} storage=${s.storage} discard=${s.discard} max_msgs=${s.max_msgs} max_age=${s.max_age}ns replicas=${s.num_replicas} allow_msg_ttl=${s.allow_msg_ttl ?? 'false'}\n`,
    );
  }
  for (const k of kvs) {
    process.stdout.write(`  kv      ${k.name}  key=<commandId> ttl=${k.ttlNs}ns history=${k.history}\n`);
  }
  for (const subject of subjects) {
    process.stdout.write(`  subject ${subject.name}  ${subject.note}\n`);
  }
}

function parseArgs(argv) {
  const opts = { dryRun: false };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

async function connectWithRetry(url, { attempts = 30, delayMs = 2000, sleep } = {}) {
  const pause = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { createRequire } = await import('node:module');
  const require = createRequire('/app/package.json');
  const { connect } = require('nats');
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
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
  const opts = parseArgs(process.argv.slice(2));
  const config = readConfig(process.env);
  if (opts.help) {
    process.stdout.write('用法: node scripts/ci/ensure-b33-command-resources.mjs [--dry-run]\n');
    return;
  }
  if (opts.dryRun) {
    printDryRun(config);
    process.exit(0);
  }
  const nc = await connectWithRetry(config.url);
  try {
    const results = await ensureAll(nc, config);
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
    console.error(`[ensure-b33] 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
