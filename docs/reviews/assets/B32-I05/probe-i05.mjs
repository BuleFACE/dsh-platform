// B32-I05 真机写读探针（门用流，一次性；用完即删，不碰 live DSH_SESSIONS / dsh_session_headers）
// 用法：node probe-i05.mjs <baseline|setup|write|dedup|readback|cleanup|postcheck> [sid]
import { connect, RetentionPolicy, StorageType, nanos } from 'nats';
import { createHash } from 'node:crypto';

const STREAM = 'DSH_SESSIONS_GATE';
const KV = 'dsh_session_headers_gate';
const LIVE_STREAM = 'DSH_SESSIONS';
const LIVE_KV = 'dsh_session_headers';
const PREFIX = 'dsh.gate';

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

async function main() {
  const mode = process.argv[2];
  const sid = process.argv[3] || 'sess-i05-001';
  const nc = await connect({ servers: 'nats://nats:4222' });
  const jsm = await nc.jetstreamManager();
  const js = nc.jetstream();

  try {
    if (mode === 'baseline' || mode === 'postcheck') {
      const s = await jsm.streams.info(LIVE_STREAM);
      const kvStreamName = `KV_${LIVE_KV}`;
      let kvMessages = -1;
      try {
        const kvStream = await jsm.streams.info(kvStreamName);
        kvMessages = kvStream.state.messages;
      } catch (e) {
        kvMessages = `err:${e?.message ?? e}`;
      }
      console.log(`${mode} LIVE_STREAM=${LIVE_STREAM} messages=${s.state.messages} first_seq=${s.state.first_seq} subjects=${s.config.subjects.join(',')}`);
      console.log(`${mode} LIVE_KV=${LIVE_KV} stream=${kvStreamName} messages=${kvMessages}`);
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
      console.log('SETUP kv ready', KV, 'keys=', (await kv.keys()).length);
    } else if (mode === 'write') {
      const kv = await js.views.kv(KV);
      const acks = [];
      for (let seq = 0; seq < 3; seq += 1) {
        const event = fixture(seq);
        const body = { sessionId: sid, seq, event };
        const ack = await js.publish(`${PREFIX}.${sid}.event`, codec.encode(JSON.stringify(body)), {
          msgID: `${sid}:seq:${seq}`,
          expect: { streamName: STREAM },
        });
        acks.push({ seq, streamSeq: ack.seq, duplicate: !!ack.duplicate, msgID: `${sid}:seq:${seq}` });
      }
      await kv.put(sid, codec.encode(JSON.stringify({
        header: { id: sid, version: 1, createdAt: 1_800_000_000_000, isSeeded: false },
        inheritedEventCount: 0,
        eventCount: 3,
        materialized: true,
      })));
      console.log('WRITE acks=', JSON.stringify(acks));
      console.log('WRITE header kv.put ok eventCount=3 materialized=true');
    } else if (mode === 'dedup') {
      const results = [];
      for (let seq = 0; seq < 3; seq += 1) {
        const event = fixture(seq);
        const body = { sessionId: sid, seq, event };
        const ack = await js.publish(`${PREFIX}.${sid}.event`, codec.encode(JSON.stringify(body)), {
          msgID: `${sid}:seq:${seq}`,
          expect: { streamName: STREAM },
        });
        results.push({ seq, streamSeq: ack.seq, duplicate: !!ack.duplicate });
      }
      console.log('DEDUP republish acks=', JSON.stringify(results));
    } else if (mode === 'readback') {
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
        const body = JSON.parse(decoder.decode(m.data));
        events.push(body);
        m.ack();
      }
      await consumer.delete();
      events.sort((a, b) => a.seq - b.seq);
      const seqs = events.map((e) => e.seq);
      const kv = await js.views.kv(KV);
      const entry = await kv.get(sid);
      const header = entry ? JSON.parse(decoder.decode(entry.value)) : null;
      console.log(`READBACK sid=${sid} n=${events.length} seqs=[${seqs.join(',')}] digest=${digest(events)}`);
      console.log('READBACK header=', JSON.stringify(header));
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
