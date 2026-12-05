/**
 * 29 批 I61 · `ensure-nats-stream.mjs` 的纯函数单测。
 * 只测「读配置 / 期望流 / 漂移判定 / 合并 / 三态流转」——NATS 交互由真机验收负责。
 * 运行：node --test deploy/docker/ensure-nats-stream.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAY_NS,
  ORG_DUPLICATE_WINDOW_NS,
  ORG_MAX_AGE_NS,
  desiredStreams,
  diffStream,
  ensureOne,
  ensureStreams,
  mergeStreamConfig,
  readConfig,
} from './ensure-nats-stream.mjs';

const silent = () => {};

test('readConfig：默认两条件流（会话 256MiB + 组织 7d/2min/1 副本）', () => {
  const config = readConfig({});
  assert.equal(config.url, 'nats://127.0.0.1:4222');
  assert.deepEqual(config.session, { name: 'DSH_SESSIONS', subject: 'dsh.session.>', maxBytes: 268435456 });
  assert.deepEqual(config.org, { name: 'ORG_EVENTS', subject: 'dsh.org.>', maxBytes: 268435456 });

  const streams = desiredStreams(config);
  assert.equal(streams.length, 2);
  const org = streams[1];
  assert.equal(org.name, 'ORG_EVENTS');
  assert.deepEqual(org.subjects, ['dsh.org.>']);
  assert.equal(org.retention, 'limits');
  assert.equal(org.discard, 'old');
  assert.equal(org.storage, 'file');
  assert.equal(org.max_age, ORG_MAX_AGE_NS);
  assert.equal(ORG_MAX_AGE_NS, 7 * DAY_NS);
  assert.equal(org.duplicate_window, ORG_DUPLICATE_WINDOW_NS);
  assert.equal(org.num_replicas, 1);
  assert.equal(org.allow_msg_ttl, true);
  // 会话流不带组织流那三个字段
  assert.equal(streams[0].max_age, undefined);
  assert.equal(streams[0].duplicate_window, undefined);
});

test('readConfig：env 覆盖与非法数值回落', () => {
  const config = readConfig({
    NATS_URL: 'nats://nats:4222',
    NATS_STREAM: 'S',
    NATS_SUBJECT: 'x.>',
    NATS_SESSION_MAX_BYTES: '1024',
    NATS_ORG_STREAM: 'ORG2',
    NATS_ORG_SUBJECT: 'y.>',
    NATS_ORG_MAX_BYTES: 'not-a-number',
  });
  assert.equal(config.url, 'nats://nats:4222');
  assert.deepEqual(config.session, { name: 'S', subject: 'x.>', maxBytes: 1024 });
  assert.deepEqual(config.org, { name: 'ORG2', subject: 'y.>', maxBytes: 268435456 });
});

test('readConfig：NATS_ORG_STREAM 空串 = 明确不要组织流', () => {
  const config = readConfig({ NATS_ORG_STREAM: '' });
  assert.equal(config.org, null);
  assert.equal(desiredStreams(config).length, 1);
});

test('diffStream：一致返回空数组（实际多出的字段不算漂移）', () => {
  const desired = desiredStreams(readConfig({}))[1];
  const actual = {
    config: {
      name: 'ORG_EVENTS',
      subjects: ['dsh.org.>'],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_bytes: desired.max_bytes,
      max_age: ORG_MAX_AGE_NS,
      duplicate_window: ORG_DUPLICATE_WINDOW_NS,
      num_replicas: 1,
      allow_msg_ttl: true,
      // 服务端自己补的字段
      max_msgs: -1,
      max_consumers: -1,
      sealed: false,
    },
  };
  assert.deepEqual(diffStream(actual, desired), []);
});

test('diffStream：逐项抓漂移（subjects 顺序无关）', () => {
  const desired = desiredStreams(readConfig({}))[1];
  const base = {
    config: {
      subjects: ['dsh.org.>'],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_bytes: desired.max_bytes,
      max_age: ORG_MAX_AGE_NS,
      duplicate_window: ORG_DUPLICATE_WINDOW_NS,
      num_replicas: 1,
      allow_msg_ttl: true,
    },
  };
  assert.deepEqual(diffStream({ config: { ...base.config, subjects: ['dsh.org.>', 'dsh.x.>'] } }, desired), ['subjects']);
  assert.deepEqual(diffStream({ config: { ...base.config, max_bytes: 1 } }, desired), ['max_bytes']);
  assert.deepEqual(diffStream({ config: { ...base.config, max_age: 1 } }, desired), ['max_age']);
  assert.deepEqual(diffStream({ config: { ...base.config, duplicate_window: 1 } }, desired), ['duplicate_window']);
  assert.deepEqual(diffStream({ config: { ...base.config, num_replicas: 3 } }, desired), ['num_replicas']);
  assert.deepEqual(diffStream({ config: { ...base.config, retention: 'interest' } }, desired), ['retention']);
  // 老流未带 allow_msg_ttl（等价 false）→ 单列该字段漂移
  const withoutTtl = { ...base.config };
  delete withoutTtl.allow_msg_ttl;
  assert.deepEqual(diffStream({ config: withoutTtl }, desired), ['allow_msg_ttl']);
  // 会话流不关心 max_age
  const session = desiredStreams(readConfig({}))[0];
  assert.deepEqual(diffStream({ config: { ...base.config, subjects: ['dsh.session.>'], max_age: 1 } }, session), []);
});

test('mergeStreamConfig：先合并再整体替换（未声明字段保留；allow_msg_ttl 补齐）', () => {
  const merged = mergeStreamConfig(
    { name: 'ORG_EVENTS', max_msgs: 42, subjects: ['old.>'] },
    { name: 'ORG_EVENTS', subjects: ['dsh.org.>'], allow_msg_ttl: true },
  );
  assert.equal(merged.max_msgs, 42);
  assert.deepEqual(merged.subjects, ['dsh.org.>']);
  assert.equal(merged.allow_msg_ttl, true);
});

function fakeJsm({ existing = {}, failAdd = false, failInfo = false } = {}) {
  const calls = [];
  return {
    calls,
    streams: {
      async info(name) {
        calls.push(`info:${name}`);
        if (failInfo) throw new Error('info 炸了（非 404）');
        if (!existing[name]) {
          const error = new Error('stream not found');
          error.code = '404';
          throw error;
        }
        return existing[name];
      },
      async add(config) {
        calls.push(`add:${config.name}`);
        if (failAdd) throw new Error('建流失败');
        existing[config.name] = { config };
      },
      async update(name, config) {
        calls.push(`update:${name}`);
        existing[name] = { config };
      },
    },
  };
}

test('ensureOne：不存在 → created；已一致 → unchanged；漂移 → updated', async () => {
  const config = readConfig({});
  const desired = desiredStreams(config);
  const existing = {};
  const jsm = fakeJsm({ existing });

  const first = await ensureOne(jsm, desired[0], silent);
  assert.equal(first.action, 'created');
  const second = await ensureOne(jsm, desired[0], silent);
  assert.equal(second.action, 'unchanged');

  // 手工改坏 max_bytes → 下一次应 updated 且只报 max_bytes
  existing.DSH_SESSIONS = { config: { ...existing.DSH_SESSIONS.config, max_bytes: 1 } };
  const third = await ensureOne(jsm, desired[0], silent);
  assert.equal(third.action, 'updated');
  assert.deepEqual(third.drifted, ['max_bytes']);
  assert.equal(existing.DSH_SESSIONS.config.max_bytes, desired[0].max_bytes);
});

test('ensureOne：组织流 allow_msg_ttl 已 true → unchanged；缺字段 → updated 且只报该字段', async () => {
  const config = readConfig({});
  const desired = desiredStreams(config)[1];
  const existing = {};
  const jsm = fakeJsm({ existing });

  // 现场形态：服务端回包已带 allow_msg_ttl: true
  existing.ORG_EVENTS = {
    config: {
      subjects: ['dsh.org.>'],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_bytes: desired.max_bytes,
      max_age: ORG_MAX_AGE_NS,
      duplicate_window: ORG_DUPLICATE_WINDOW_NS,
      num_replicas: 1,
      allow_msg_ttl: true,
    },
  };
  const unchanged = await ensureOne(jsm, desired, silent);
  assert.equal(unchanged.action, 'unchanged');
  assert.deepEqual(unchanged.drifted, []);

  // 老流形态：回包不带该字段 → 判漂移并 update 补齐
  const missing = { ...existing.ORG_EVENTS.config };
  delete missing.allow_msg_ttl;
  existing.ORG_EVENTS = { config: missing };
  const updated = await ensureOne(jsm, desired, silent);
  assert.equal(updated.action, 'updated');
  assert.deepEqual(updated.drifted, ['allow_msg_ttl']);
  assert.equal(existing.ORG_EVENTS.config.allow_msg_ttl, true);
});

test('ensureOne：非 404 的 info 错误必须上抛（不吞成 created）', async () => {
  const jsm = fakeJsm({ failInfo: true });
  await assert.rejects(() => ensureOne(jsm, desiredStreams(readConfig({}))[0], silent), /info 炸了/);
});

test('ensureStreams：两条流都过一遍，顺序为会话 → 组织', async () => {
  const jsm = fakeJsm({ existing: {} });
  const results = await ensureStreams({ async jetstreamManager() { return jsm; } }, readConfig({}), silent);
  assert.deepEqual(results.map((r) => `${r.name}:${r.action}`), ['DSH_SESSIONS:created', 'ORG_EVENTS:created']);
  assert.deepEqual(jsm.calls, ['info:DSH_SESSIONS', 'add:DSH_SESSIONS', 'info:ORG_EVENTS', 'add:ORG_EVENTS']);
});

test('ensureStreams：NATS_ORG_STREAM 为空时只碰会话流', async () => {
  const jsm = fakeJsm({ existing: {} });
  await ensureStreams({ async jetstreamManager() { return jsm; } }, readConfig({ NATS_ORG_STREAM: '' }), silent);
  assert.deepEqual(jsm.calls, ['info:DSH_SESSIONS', 'add:DSH_SESSIONS']);
});

test('ensureOne：建流失败必须上抛（initContainer 要卡住 Pod，不能放行）', async () => {
  const jsm = fakeJsm({ existing: {}, failAdd: true });
  await assert.rejects(() => ensureOne(jsm, desiredStreams(readConfig({}))[0], silent), /建流失败/);
});
