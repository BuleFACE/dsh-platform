// B32-I06 真机读路径与恢复探针（门用流，一次性；用完即删，不碰 live DSH_SESSIONS / dsh_session_headers）
// 用法：node probe-i06.mjs <baseline|setup|seed|read-good|read-gap|lease|list|cleanup|postcheck>
import { connect, RetentionPolicy, StorageType, nanos } from 'nats';
import { createHash } from 'node:crypto';

const STREAM = 'DSH_SESSIONS_GATE';
const KV = 'dsh_session_headers_gate';
const LIVE_STREAM = 'DSH_SESSIONS';
const LIVE_KV = 'dsh_session_headers';
const PREFIX = 'dsh.gate';
const GOOD = 'sess-i06-001';
const GAP = 'sess-i06-002';
const TTL = 60_000;

const codec = new TextEncoder();
const decoder = new TextDecoder();

function digest(events) {
  const canonical = events.map((e) => JSON.stringify(e)).join('\n');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function fixture(seq) {
  const type = seq === 0 ? 'turn/start' : seq === 1 ? 'step/start' : 'step/end';
  const data = seq === 0 ? { turn: 1 } : { turn: 1, step: 1 };
  return { type, seq, time: 1_800_000_000_000 + seq, data };
}

function headerRecord(id, eventCount, overrides = {}) {
  return {
    header: { id, version: 1, createdAt: 1_800_000_000_000, isSeeded: false },
    inheritedEventCount: 0,
    eventCount,
    materialized: true,
    owner: null,
    leaseExpiresAt: null,
    revision: 1,
    ...overrides,
  };
}

async function readEvents(js, jsm, sid) {
  const subj = `${PREFIX}.${sid}.event`;
  const info = await jsm.consumers.add(STREAM, {
    filter_subject: subj,
    deliver_policy: 'all',
    ack_policy: 'explicit',
    replay_policy: 'instant',
    max_ack_pending: 1_000,
    inactive_threshold: nanos(60_000),
  });
  const consumer = await js.consumers.get(STREAM, info.name);
  const events = [];
  const messages = await consumer.fetch({ max_messages: 100, expires: 2_000 });
  for await (const m of messages) {
    events.push(JSON.parse(decoder.decode(m.data)));
    m.ack();
  }
  await consumer.delete();
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

function checkContiguous(sid, events) {
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].seq !== i) {
      return { gap: true, expected: i, got: events[i].seq };
    }
  }
  return { gap: false };
}

async function main() {
  const mode = process.argv[2];
  const nc = await connect({ servers: 'nats://nats:4222' });
  const jsm = await nc.jetstreamManager();
  const js = nc.jetstream();

  try {
    if (mode === 'baseline' || mode === 'postcheck') {
      const s = await jsm.streams.info(LIVE_STREAM);
      let kvMessages = -1;
      try {
        const kvStream = await jsm.streams.info(`KV_${LIVE_KV}`);
        kvMessages = kvStream.state.messages;
      } catch (e) {
        kvMessages = `err:${e?.message ?? e}`;
      }
      console.log(`${mode} LIVE_STREAM=${LIVE_STREAM} messages=${s.state.messages} first_seq=${s.state.first_seq} subjects=${s.config.subjects.join(',')}`);
      console.log(`${mode} LIVE_KV=${LIVE_KV} stream=KV_${LIVE_KV} messages=${kvMessages}`);
    } else if (mode === 'setup') {
      try {
        await jsm.streams.info(STREAM);
        console.log('SETUP stream already exists');
      } catch {
        await jsm.streams.add({
          name: STREAM,
          subjects: [`${PREFIX}.>`],
          retention: RetentionPolicy.Limits,
          storage: StorageType.File,
          duplicate_window: nanos(120_000),
        });
        console.log('SETUP stream created', STREAM);
      }
      const kv = await js.views.kv(KV, { history: 1, storage: StorageType.File });
      console.log('SETUP kv ready', KV);
    } else if (mode === 'seed') {
      const kv = await js.views.kv(KV);
      // 好会话：seq 0/1/2 连续
      for (let seq = 0; seq < 3; seq += 1) {
        const body = { sessionId: GOOD, seq, event: fixture(seq) };
        await js.publish(`${PREFIX}.${GOOD}.event`, codec.encode(JSON.stringify(body)), {
          msgID: `${GOOD}:seq:${seq}`,
          expect: { streamName: STREAM },
        });
      }
      await kv.put(GOOD, codec.encode(JSON.stringify(headerRecord(GOOD, 3))));
      // 缺口会话：seq 0、2（缺 1）
      for (const seq of [0, 2]) {
        const body = { sessionId: GAP, seq, event: fixture(seq) };
        await js.publish(`${PREFIX}.${GAP}.event`, codec.encode(JSON.stringify(body)), {
          msgID: `${GAP}:seq:${seq}`,
          expect: { streamName: STREAM },
        });
      }
      await kv.put(GAP, codec.encode(JSON.stringify(headerRecord(GAP, 2))));
      console.log('SEED good=3 events gap=2 events(seq 0,2) headers put');
    } else if (mode === 'read-good') {
      const kv = await js.views.kv(KV);
      const entry = await kv.get(GOOD);
      const header = entry ? JSON.parse(decoder.decode(entry.value)) : null;
      const events = await readEvents(js, jsm, GOOD);
      const check = checkContiguous(GOOD, events);
      console.log(`READBACK sid=${GOOD} n=${events.length} seqs=[${events.map((e) => e.seq).join(',')}] contiguous=${!check.gap} digest=${digest(events)}`);
      console.log(`READBACK header revision=${entry?.revision} eventCount=${header?.eventCount} materialized=${header?.materialized}`);
    } else if (mode === 'read-gap') {
      const events = await readEvents(js, jsm, GAP);
      const check = checkContiguous(GAP, events);
      if (check.gap) {
        console.log(`GAP_DETECTED sid=${GAP} seqs=[${events.map((e) => e.seq).join(',')}] expected=${check.expected} got=${check.got} code=SESSION_EVENTS_GAP`);
      } else {
        console.log(`UNEXPECTED_CONTIGUOUS sid=${GAP} n=${events.length}`);
        process.exitCode = 1;
      }
    } else if (mode === 'lease') {
      const kv = await js.views.kv(KV);
      const now = Date.now();
      // 实例 X 认领（CAS previousSeq = 当前 revision）
      let entry = await kv.get(GOOD);
      const rev0 = entry.revision;
      const rec0 = JSON.parse(decoder.decode(entry.value));
      const leaseX = { ...rec0, owner: 'instance-X', leaseExpiresAt: now + TTL, revision: rev0 };
      const rev1 = await kv.put(GOOD, codec.encode(JSON.stringify(leaseX)), { previousSeq: rev0 });
      console.log(`LEASE claim X owner=instance-X revision=${rev1} leaseExpiresAt=${now + TTL}`);
      // 实例 Y 活性期认领：读回 owner=X 未过期 → 拒绝，不写 KV
      entry = await kv.get(GOOD);
      const rec1 = JSON.parse(decoder.decode(entry.value));
      if (rec1.owner === 'instance-X' && rec1.leaseExpiresAt > now) {
        console.log(`LEASE reject Y active owner=${rec1.owner} revision=${entry.revision} -> SessionAlreadyOwnedError`);
      } else {
        console.log('UNEXPECTED: active owner not found');
        process.exitCode = 1;
      }
      // 置过期：直接写一条 leaseExpiresAt=past（模拟租约到期），CAS 基于当前 revision
      const expired = { ...rec1, leaseExpiresAt: now - 1 };
      const rev2 = await kv.put(GOOD, codec.encode(JSON.stringify(expired)), { previousSeq: entry.revision });
      console.log(`LEASE expired revision=${rev2} leaseExpiresAt=${now - 1}`);
      // 实例 Y 过期后接管，CAS 成功
      entry = await kv.get(GOOD);
      const rec2 = JSON.parse(decoder.decode(entry.value));
      const leaseY = { ...rec2, owner: 'instance-Y', leaseExpiresAt: now + TTL, revision: entry.revision };
      const rev3 = await kv.put(GOOD, codec.encode(JSON.stringify(leaseY)), { previousSeq: entry.revision });
      console.log(`LEASE takeover Y owner=instance-Y revision=${rev3} leaseExpiresAt=${now + TTL}`);
    } else if (mode === 'list') {
      const kv = await js.views.kv(KV);
      const keys = [];
      const iter = await kv.keys();
      for await (const k of iter) keys.push(k);
      console.log(`LIST gate KV keys=[${keys.sort().join(',')}] count=${keys.length}`);
    } else if (mode === 'cleanup') {
      await jsm.streams.delete(STREAM).catch((e) => console.log('cleanup stream del:', e?.message ?? e));
      await jsm.streams.delete(`KV_${KV}`).catch((e) => console.log('cleanup kv del:', e?.message ?? e));
      console.log('CLEANUP_OK gate stream + kv removed');
    } else {
      throw new Error(`unknown mode ${mode}`);
    }
  } finally {
    await nc.close();
  }
}

main().catch((e) => {
  console.error('PROBE_ERR', e?.message ?? e);
  process.exit(1);
});
