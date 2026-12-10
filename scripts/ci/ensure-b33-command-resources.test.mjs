/**
 * B33-I05 · `ensure-b33-command-resources.mjs` 的纯函数单测。
 * 只测「读配置 / 期望资源 / 漂移判定 / 合并 / 三态流转」——NATS 交互由真机验收负责。
 * 运行：node --test scripts/ci/ensure-b33-command-resources.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAY_NS,
  COMMANDS_MAX_AGE_NS,
  DLQ_MAX_AGE_NS,
  KV_TTL_NS,
  KV_HISTORY,
  COMMAND_MAX_MSGS,
  desiredResources,
  diffStream,
  diffKV,
  ensureStream,
  ensureKV,
  ensureAll,
  mergeStreamConfig,
  readConfig,
} from './ensure-b33-command-resources.mjs';

const silent = () => {};

/** 去掉尾部 `>` 通配段，得到主题前缀（如 `dsh.cmd.>` → `dsh.cmd.`）。 */
function subjectPrefix(subject) {
  return subject.endsWith('>') ? subject.slice(0, -1) : subject;
}

/**
 * 两条流主题是否构成包含 / 重叠：任一前缀以另一个前缀为头即判 overlap。
 * C09 防回退用：命令流 `dsh.cmd.>` 与死信流 `dsh.cmddlq.>` 必须互不包住。
 */
function subjectsOverlap(a, b) {
  const pa = subjectPrefix(a);
  const pb = subjectPrefix(b);
  return pb.startsWith(pa) || pa.startsWith(pb);
}

test('readConfig：默认值与期望资源形状（2 流 + 1 KV + 1 声明主题）', () => {
  const config = readConfig({});
  assert.equal(config.url, 'nats://127.0.0.1:4222');
  assert.equal(config.commands.name, 'DSH_COMMANDS');
  assert.equal(config.dlq.name, 'DSH_COMMANDS_DLQ');
  assert.equal(config.stateKv.name, 'dsh_command_state');
  assert.equal(config.maxMsgs, COMMAND_MAX_MSGS);

  const resources = desiredResources(config);
  assert.equal(resources.streams.length, 2);
  assert.equal(resources.kvs.length, 1);
  assert.equal(resources.subjects.length, 1);

  const cmd = resources.streams[0];
  assert.deepEqual(cmd.subjects, ['dsh.cmd.>']);
  assert.equal(cmd.retention, 'limits');
  assert.equal(cmd.storage, 'file');
  assert.equal(cmd.discard, 'old');
  assert.equal(cmd.max_msgs, COMMAND_MAX_MSGS);
  assert.equal(cmd.max_age, COMMANDS_MAX_AGE_NS);
  assert.equal(COMMANDS_MAX_AGE_NS, DAY_NS);
  assert.equal(COMMANDS_MAX_AGE_NS, 24 * 60 * 60 * 1_000_000_000);
  assert.equal(cmd.num_replicas, 1);
  // C10：per-msg TTL 开关只在命令流开启（2.15 基线）；DLQ / KV 不声明该字段。
  assert.equal(cmd.allow_msg_ttl, true);

  const dlq = resources.streams[1];
  assert.deepEqual(dlq.subjects, ['dsh.cmddlq.>']);
  assert.equal(dlq.max_age, DLQ_MAX_AGE_NS);
  assert.equal(DLQ_MAX_AGE_NS, 7 * DAY_NS);
  assert.equal(dlq.num_replicas, 1);
  // DLQ 不声明 max_msgs（立项书 §4.2 DLQ 行无该参数）
  assert.equal(dlq.max_msgs, undefined);
  // DLQ 期望对象里不含 per-msg TTL 开关字段（硬判据）
  assert.equal('allow_msg_ttl' in dlq, false);

  // C09 结构性约束：死信主题必须在命令前缀之外，且与命令流主题互不包含
  // （NATS 同一账号内流主题不得重叠；命令流尾部通配会吃掉其前缀之下的死信主题）。
  assert.ok(!config.dlq.subject.startsWith('dsh.cmd.'));
  assert.equal(subjectsOverlap(config.commands.subject, config.dlq.subject), false);

  const kv = resources.kvs[0];
  assert.equal(kv.ttlNs, KV_TTL_NS);
  assert.equal(kv.history, KV_HISTORY);
  // KV 期望对象里不含 per-msg TTL 开关字段（硬判据）
  assert.equal('allow_msg_ttl' in kv, false);

  assert.equal(resources.subjects[0].name, 'dsh.cmdresult.<commandId>');
});

test('C10 防回退：allow_msg_ttl 只在 DSH_COMMANDS 期望对象里，DLQ/KV 不携带该字段', () => {
  const resources = desiredResources(readConfig({}));
  const [cmd, dlq] = resources.streams;
  assert.equal(cmd.allow_msg_ttl, true);
  assert.equal('allow_msg_ttl' in dlq, false);
  for (const kv of resources.kvs) {
    assert.equal('allow_msg_ttl' in kv, false);
  }
  // 同一开关不得在第二条流 / 任何 KV 桶上重复声明。
  assert.deepEqual(resources.streams.map((s) => s.allow_msg_ttl), [true, undefined]);
});

test('C09 防回退：死信主题不在命令前缀内，与命令流主题互不包含', () => {
  const config = readConfig({});
  assert.equal(config.commands.subject, 'dsh.cmd.>');
  assert.equal(config.dlq.subject, 'dsh.cmddlq.>');
  // 死信不得回到 `dsh.cmd.` 前缀之下（否则被命令流 tail wildcard 吃掉、建流 overlap）。
  assert.ok(!config.dlq.subject.startsWith('dsh.cmd.'));
  // 两条流主题互不构成包含关系。
  assert.equal(subjectsOverlap(config.commands.subject, config.dlq.subject), false);
  assert.equal(subjectsOverlap(config.dlq.subject, config.commands.subject), false);
});

test('L04 死信名收编：subjects=dsh.cmddlq.>，且 DLQ 期望对象不声明 allow_msg_ttl', () => {
  const resources = desiredResources(readConfig({}));
  const dlq = resources.streams[1];
  assert.deepEqual(dlq.subjects, ['dsh.cmddlq.>']);
  // 防回退：死信主题不得落回旧名，也不得落回命令前缀之下。
  assert.notEqual(dlq.subjects[0], 'dsh.dlq.cmd.>');
  assert.ok(!dlq.subjects[0].startsWith('dsh.cmd.'));
  // DLQ 不吃 per-msg TTL：期望对象里硬判据不含该字段。
  assert.equal('allow_msg_ttl' in dlq, false);
});

test('readConfig：env 覆盖生效；非法 max_msgs / 空 URL 报错', () => {
  const config = readConfig({
    NATS_URL: 'nats://nats:4222',
    NATS_COMMANDS_STREAM: 'CMD',
    NATS_COMMANDS_DLQ_STREAM: 'DLQ',
    NATS_COMMAND_STATE_KV: 'state',
    NATS_COMMAND_MAX_MSGS: '5000',
  });
  assert.equal(config.url, 'nats://nats:4222');
  assert.equal(config.commands.name, 'CMD');
  assert.equal(config.dlq.name, 'DLQ');
  assert.equal(config.stateKv.name, 'state');
  assert.equal(config.maxMsgs, 5000);

  assert.throws(() => readConfig({ NATS_COMMAND_MAX_MSGS: '-5' }), /非法 env NATS_COMMAND_MAX_MSGS/);
  assert.throws(() => readConfig({ NATS_COMMAND_MAX_MSGS: 'abc' }), /非法 env NATS_COMMAND_MAX_MSGS/);
  assert.throws(() => readConfig({ NATS_URL: '   ' }), /非法 env NATS_URL/);
});

test('diffStream：一致返回空数组（实际多出的字段不算漂移）', () => {
  const desired = desiredResources(readConfig({})).streams[0];
  const actual = {
    config: {
      name: desired.name,
      subjects: ['dsh.cmd.>'],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_msgs: desired.max_msgs,
      max_age: desired.max_age,
      num_replicas: 1,
      allow_msg_ttl: true,
      // 服务端自己补的字段
      max_consumers: -1,
      sealed: false,
    },
  };
  assert.deepEqual(diffStream(actual, desired), []);
});

test('diffStream：逐项抓漂移（只报声明字段；subjects 顺序无关）', () => {
  const desired = desiredResources(readConfig({})).streams[0];
  const base = {
    config: {
      subjects: ['dsh.cmd.>'],
      retention: 'limits',
      storage: 'file',
      discard: 'old',
      max_msgs: desired.max_msgs,
      max_age: desired.max_age,
      num_replicas: 1,
      allow_msg_ttl: true,
    },
  };
  assert.deepEqual(diffStream({ config: { ...base.config, subjects: ['dsh.cmd.>', 'dsh.x.>'] } }, desired), ['subjects']);
  assert.deepEqual(diffStream({ config: { ...base.config, max_msgs: 1 } }, desired), ['max_msgs']);
  assert.deepEqual(diffStream({ config: { ...base.config, max_age: 1 } }, desired), ['max_age']);
  assert.deepEqual(diffStream({ config: { ...base.config, num_replicas: 3 } }, desired), ['num_replicas']);
  assert.deepEqual(diffStream({ config: { ...base.config, retention: 'interest' } }, desired), ['retention']);
});

test('diffKV：ttl / history 漂移可辨；一致返回空数组', () => {
  const desired = desiredResources(readConfig({})).kvs[0];
  const consistent = {
    config: { max_age: KV_TTL_NS, max_msgs_per_subject: KV_HISTORY },
  };
  assert.deepEqual(diffKV(consistent, desired), []);

  const ttlDrift = { config: { max_age: 1, max_msgs_per_subject: KV_HISTORY } };
  assert.deepEqual(diffKV(ttlDrift, desired), ['ttl']);

  const histDrift = { config: { max_age: KV_TTL_NS, max_msgs_per_subject: 3 } };
  assert.deepEqual(diffKV(histDrift, desired), ['history']);
});

test('mergeStreamConfig：先合并再整体替换（未声明字段保留）', () => {
  const merged = mergeStreamConfig(
    { name: 'DSH_COMMANDS', max_consumers: 42, subjects: ['old.>'] },
    { name: 'DSH_COMMANDS', subjects: ['dsh.cmd.>'], max_msgs: COMMAND_MAX_MSGS },
  );
  assert.equal(merged.max_consumers, 42);
  assert.deepEqual(merged.subjects, ['dsh.cmd.>']);
  assert.equal(merged.max_msgs, COMMAND_MAX_MSGS);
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

test('ensureStream：不存在 → created；已一致 → unchanged；漂移 → updated 且只改声明字段', async () => {
  const config = readConfig({});
  const desired = desiredResources(config).streams[0];
  const existing = {};
  const jsm = fakeJsm({ existing });

  const first = await ensureStream(jsm, desired, silent);
  assert.equal(first.action, 'created');
  const second = await ensureStream(jsm, desired, silent);
  assert.equal(second.action, 'unchanged');

  // 手工改坏 max_msgs → 下一次应 updated 且只报 max_msgs
  existing.DSH_COMMANDS = { config: { ...existing.DSH_COMMANDS.config, max_msgs: 1 } };
  const third = await ensureStream(jsm, desired, silent);
  assert.equal(third.action, 'updated');
  assert.deepEqual(third.drifted, ['max_msgs']);
  assert.equal(existing.DSH_COMMANDS.config.max_msgs, desired.max_msgs);
});

test('ensureStream：非 404 的 info 错误必须上抛（不吞成 created）', async () => {
  const jsm = fakeJsm({ failInfo: true });
  await assert.rejects(() => ensureStream(jsm, desiredResources(readConfig({})).streams[0], silent), /info 炸了/);
});

test('ensureStream：建流失败必须上抛（initContainer 要卡住 Pod，不能放行）', async () => {
  const jsm = fakeJsm({ existing: {}, failAdd: true });
  await assert.rejects(() => ensureStream(jsm, desiredResources(readConfig({})).streams[0], silent), /建流失败/);
});

test('ensureKV：不存在 → created；一致 → unchanged；漂移 → updated 对齐 backing 流', async () => {
  const desired = desiredResources(readConfig({})).kvs[0];
  const existing = {};
  const jsm = fakeJsm({ existing });
  let ttlMs;
  const js = {
    views: {
      kv: async (name, opts) => {
        ttlMs = opts.ttl;
        // 模拟库内 nanos(ms) 换算：backing 流 max_age 以纳秒存储。
        existing[`KV_${name}`] = {
          config: { max_age: opts.ttl * 1_000_000, max_msgs_per_subject: opts.history },
        };
      },
    },
  };

  const first = await ensureKV(js, jsm, desired, silent);
  assert.equal(first.action, 'created');
  // views.kv 的 ttl 选项单位为毫秒；换算回纳秒应等于声明的 24h。
  assert.equal(ttlMs, Math.round(KV_TTL_NS / 1_000_000));
  assert.equal(ttlMs * 1_000_000, KV_TTL_NS);

  const second = await ensureKV(js, jsm, desired, silent);
  assert.equal(second.action, 'unchanged');
  assert.deepEqual(second.drifted, []);

  // 把 history 改坏 → updated 且只报 history
  existing.KV_dsh_command_state.config.max_msgs_per_subject = 3;
  const third = await ensureKV(js, jsm, desired, silent);
  assert.equal(third.action, 'updated');
  assert.deepEqual(third.drifted, ['history']);
  assert.equal(existing.KV_dsh_command_state.config.max_msgs_per_subject, desired.history);
});

test('ensureAll：两条流 + 一个 KV 依次过一遍，结果主题仅声明不创建', async () => {
  const jsm = fakeJsm({ existing: {} });
  const js = { views: { kv: async () => {} } };
  const nc = { jetstreamManager: async () => jsm, jetstream: async () => js };
  const results = await ensureAll(nc, readConfig({}), silent);
  assert.deepEqual(
    results.map((r) => `${r.name}:${r.action}`),
    ['DSH_COMMANDS:created', 'DSH_COMMANDS_DLQ:created', 'dsh_command_state:created'],
  );
  assert.deepEqual(jsm.calls, [
    'info:DSH_COMMANDS',
    'add:DSH_COMMANDS',
    'info:DSH_COMMANDS_DLQ',
    'add:DSH_COMMANDS_DLQ',
    'info:KV_dsh_command_state',
  ]);
});
