#!/usr/bin/env node
/**
 * B33 · G-1 NATS 能力门（判据见 `docs/reviews/B33-立项书.md` §六 G-1）
 *
 * 做什么：在测试机的 NATS JetStream 上建**临时流** `B33_GATE`（`b33.gate.>`、max_age=1h），
 * 走通 publish / consume / KV put-get / TTL 四步，跑完删流（含 KV 桶）。四步全绿才算门过。
 *
 * 为什么在集群里跑：`nats` CLI 不在测试机上（也不在 nats 镜像里），但 platform-core /
 * engine-bridge 镜像自带 `nats` 客户端（2.29.x）。所以本脚本以 Node 形式在 Pod 里执行，
 * 直接连 `NATS_URL`（默认 `nats://nats:4222`）。
 *
 * 用法（在测试机 192.168.66.10 上）：
 *   POD=$(kubectl -n dsh23 get pod -l app=platform-core -o jsonpath='{.items[0].metadata.name}')
 *   kubectl -n dsh23 cp scripts/ci/b33-g1-nats-gate.mjs "$POD":/tmp/b33-g1-nats-gate.mjs -c platform-core
 *   kubectl -n dsh23 exec "$POD" -c platform-core -- \
 *     env NATS_URL=nats://nats:4222 node /tmp/b33-g1-nats-gate.mjs
 *
 * 退出码：0 = 四步全 PASS；1 = 有 FAIL（明细见输出末尾 JSON 块）。
 * 安全：只碰 `B33_GATE` / `B33_GATE_KV` 两个自有资源，不读写 `DSH_SESSIONS` / `ORG_EVENTS` /
 * `KV_dsh_session_headers`；`finally` 里无条件清理。
 *
 * 首次实测（2026-12-09，nats 2.10.29）：全 PASS，`allow_msg_ttl` SKIP（服务端 400）——
 * 见 `docs/reviews/B33-G1-回执.md`。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadNats() {
  const candidates = [process.env.NATS_MODULE, 'nats', '/app/node_modules/nats'].filter(Boolean);
  const errs = [];
  for (const c of candidates) {
    try {
      return require(c);
    } catch (e) {
      errs.push(`${c}: ${e.code || e.message}`);
    }
  }
  throw new Error(`无法加载 nats 客户端（${errs.join('; ')}）`);
}

const STREAM = 'B33_GATE';
const SUBJECT_PREFIX = 'b33.gate.';
const KV_BUCKET = 'B33_GATE_KV';
const MAX_AGE_NS = 60 * 60 * 1_000_000_000; // 1h
const KV_TTL_MS = 2000;

const results = [];
function record(step, status, detail) {
  results.push({ step, status, detail });
  const tag = status === 'PASS' ? 'PASS' : status === 'SKIP' ? 'SKIP' : 'FAIL';
  console.log(`${tag}  ${step.padEnd(22)} ${detail}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { connect } = loadNats();
  const url = process.env.NATS_URL || 'nats://nats:4222';
  const nc = await connect({ servers: url, timeout: 8000 });
  const server = nc.getServer();
  const version = nc.info?.version ?? 'unknown';
  record('connect', 'PASS', `${server} server_version=${version}`);

  const jsm = await nc.jetstreamManager();
  const js = nc.jetstream();

  try {
    // 0) 清场：只清自己的两个资源（上一轮失败残留）
    for (const name of [STREAM, `KV_${KV_BUCKET}`]) {
      try {
        await jsm.streams.info(name);
        await jsm.streams.delete(name);
        record('preclean', 'PASS', `删除上轮残留 ${name}`);
      } catch {
        /* 不存在即正常 */
      }
    }

    // 1) 建流：subjects / max_age=1h / file / replicas=1
    const cfg = {
      name: STREAM,
      subjects: [`${SUBJECT_PREFIX}>`],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_age: MAX_AGE_NS,
      num_replicas: 1,
    };
    const created = await jsm.streams.add(cfg);
    const c = created.config;
    const okCfg =
      JSON.stringify(c.subjects) === JSON.stringify(cfg.subjects) &&
      Number(c.max_age) === MAX_AGE_NS &&
      c.storage === 'file' &&
      Number(c.num_replicas) === 1;
    record(
      'stream.create',
      okCfg ? 'PASS' : 'FAIL',
      `subjects=${JSON.stringify(c.subjects)} max_age=${c.max_age}ns storage=${c.storage} replicas=${c.num_replicas} allow_msg_ttl=${c.allow_msg_ttl === undefined ? 'n/a' : c.allow_msg_ttl}`,
    );

    // 2) publish：三条普通 + 一条同 msgID（幂等去重旁证）
    const acks = [];
    for (let i = 1; i <= 3; i += 1) {
      const ack = await js.publish(`${SUBJECT_PREFIX}probe`, JSON.stringify({ i, at: new Date().toISOString() }), {
        msgID: `b33-gate-${i}`,
      });
      acks.push(ack);
    }
    const dupAck = await js.publish(`${SUBJECT_PREFIX}probe`, JSON.stringify({ i: 1 }), { msgID: 'b33-gate-1' });
    record(
      'publish',
      acks.every((a) => a.stream === STREAM) && acks.length === 3 ? 'PASS' : 'FAIL',
      `3 条 ack: seq=${acks.map((a) => a.seq).join(',')} stream=${acks[0]?.stream}`,
    );
    record(
      'publish.dedupe',
      dupAck.duplicate === true ? 'PASS' : 'FAIL',
      `同 msgID 重发 duplicate=${dupAck.duplicate === true} seq=${dupAck.seq}`,
    );

    // 3) consume：取回并 ACK
    const consumer = await js.consumers.get(STREAM);
    const got = [];
    for (let i = 0; i < 3; i += 1) {
      const m = await consumer.next({ timeout: 5000 });
      if (m === null) break;
      got.push({ subject: m.subject, seq: m.info?.streamSequence });
      await m.ack();
    }
    const okConsume = got.length === 3 && got.every((m) => m.subject.startsWith(SUBJECT_PREFIX));
    record('consume', okConsume ? 'PASS' : 'FAIL', `收到 ${got.length}/3 条，subject=${got.map((m) => m.subject).join(',')}`);

    // 4) KV put-get（含 revision）
    const kv = await js.views.kv(KV_BUCKET, { ttl: KV_TTL_MS, history: 1 });
    const revision = await kv.put('probe', new TextEncoder().encode(JSON.stringify({ k: 1 })));
    const entry = await kv.get('probe');
    const value = entry === null ? null : new TextDecoder().decode(entry.value);
    record(
      'kv.put-get',
      entry !== null && entry.revision === revision && value === '{"k":1}' ? 'PASS' : 'FAIL',
      `put revision=${revision} get revision=${entry?.revision} value=${value} bucket_ttl=${KV_TTL_MS}ms`,
    );

    // 5) TTL：等过桶 ttl 后再读
    await sleep(KV_TTL_MS + 1500);
    let expired = false;
    let expiredDetail = '';
    try {
      const gone = await kv.get('probe');
      expired = gone === null || (gone.operation || '').toUpperCase() === 'DEL' || (gone.value?.length ?? 0) === 0;
      expiredDetail = `get=${gone === null ? 'null' : `op=${gone.operation} len=${gone.value?.length ?? 0}`}`;
    } catch (e) {
      expired = e.code === '404' || /not found|no message/i.test(e.message);
      expiredDetail = `get 抛错 code=${e.code} message=${e.message}`;
    }
    record('kv.ttl', expired ? 'PASS' : 'FAIL', `${expiredDetail}（桶 ttl=${KV_TTL_MS}ms，等待 ${KV_TTL_MS + 1500}ms）`);

    // 6) per-message TTL 探测（旁证：命令面若要用逐消息 TTL 得先有服务端 ≥2.11）
    try {
      const alt = await jsm.streams.add({
        name: 'B33_GATE_PMTTL',
        subjects: ['b33.gate.pmttl.>'],
        storage: 'memory',
        max_age: MAX_AGE_NS,
        num_replicas: 1,
        allow_msg_ttl: true,
      });
      const ttlOk = alt.config.allow_msg_ttl === true;
      await jsm.streams.delete('B33_GATE_PMTTL');
      record('stream.allow_msg_ttl', ttlOk ? 'PASS' : 'FAIL', `服务端 ${version} 接受 allow_msg_ttl=${ttlOk}`);
    } catch (e) {
      record(
        'stream.allow_msg_ttl',
        'SKIP',
        `服务端 ${version} 不支持 allow_msg_ttl（${e.code || e.message}）→ 命令面不得依赖逐消息 TTL`,
      );
    }
  } finally {
    // 7) 清理
    let clean = true;
    for (const name of [`KV_${KV_BUCKET}`, STREAM]) {
      try {
        await jsm.streams.delete(name);
      } catch (e) {
        if (e.code !== '404' && !/not found/i.test(e.message)) clean = false;
      }
    }
    record('cleanup', clean ? 'PASS' : 'FAIL', `已删 ${KV_BUCKET} 桶与 ${STREAM} 流`);
    try {
      await nc.drain();
    } catch {
      /* 连接已断 */
    }
  }
}

main()
  .then(() => {
    const failed = results.filter((r) => r.status === 'FAIL');
    const gate = failed.length === 0;
    console.log('\n---RESULT-JSON---');
    console.log(JSON.stringify({ gate: gate ? 'PASS' : 'FAIL', steps: results }, null, 2));
    process.exit(gate ? 0 : 1);
  })
  .catch((e) => {
    console.log(`FAIL  fatal                  ${e.code || ''} ${e.message}`);
    console.log('\n---RESULT-JSON---');
    console.log(JSON.stringify({ gate: 'FAIL', fatal: `${e.code || ''} ${e.message}`, steps: results }, null, 2));
    process.exit(1);
  });
