import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('事件存储配置（DSH_EVENT_STORE / NATS_*）', () => {
  it('缺省为 memory，保持既有进程内行为', () => {
    expect(loadConfig({}).eventStore).toEqual({ kind: 'memory' });
    expect(loadConfig({ DSH_EVENT_STORE: 'memory' }).eventStore).toEqual({ kind: 'memory' });
  });

  it('nats 必须显式配置 NATS_URL；缺失/非法直接抛错，不静默回落 memory', () => {
    expect(() => loadConfig({ DSH_EVENT_STORE: 'nats' })).toThrow(/NATS_URL/);
    expect(() => loadConfig({ DSH_EVENT_STORE: 'nats', NATS_URL: 'http://nats:4222' })).toThrow(
      /NATS_URL/,
    );
    expect(() =>
      loadConfig({ DSH_EVENT_STORE: 'nats', NATS_URL: 'nats://nats:4222 has space' }),
    ).toThrow(/NATS_URL/);
  });

  it('nats 配置解析：默认 stream/subject/bucket/超时，允许覆盖', () => {
    const config = loadConfig({
      DSH_EVENT_STORE: 'nats',
      NATS_URL: 'nats://dsh-nats:4222',
      DSH_EVENT_WRITER_ID: 'bridge-0',
      DSH_NATS_TIMEOUT_MS: '2500',
      DSH_NATS_LEASE_TTL_MS: '30000',
      DSH_NATS_DUPLICATE_WINDOW_MS: '60000',
      DSH_NATS_MAX_REPLAY_EVENTS: '5000',
    });
    expect(config.eventStore).toEqual({
      kind: 'nats',
      nats: {
        url: 'nats://dsh-nats:4222',
        stream: 'DSH_SESSIONS',
        subjectPrefix: 'dsh.session',
        headerBucket: 'dsh_session_headers',
        timeoutMs: 2500,
        duplicateWindowMs: 60000,
        maxReplayEvents: 5000,
        leaseTtlMs: 30000,
        writerId: 'bridge-0',
      },
    });

    const overridden = loadConfig({
      DSH_EVENT_STORE: 'nats',
      NATS_URL: 'tls://nats.example:4222',
      DSH_NATS_STREAM: 'DSH_TEST',
      DSH_NATS_SUBJECT_PREFIX: 'dsh.test',
      DSH_NATS_HEADER_BUCKET: 'dsh_test_headers',
    });
    expect(overridden.eventStore?.nats).toMatchObject({
      stream: 'DSH_TEST',
      subjectPrefix: 'dsh.test',
      headerBucket: 'dsh_test_headers',
    });
    expect(overridden.eventStore?.nats?.writerId).toMatch(/^bridge-/);
  });

  it.each([
    ['未知 kind', { DSH_EVENT_STORE: 'redis' }, /DSH_EVENT_STORE/],
    [
      'stream 含通配符',
      { DSH_EVENT_STORE: 'nats', NATS_URL: 'nats://nats:4222', DSH_NATS_STREAM: 'DSH.*' },
      /DSH_NATS_STREAM/,
    ],
    [
      'subject 含空白',
      { DSH_EVENT_STORE: 'nats', NATS_URL: 'nats://nats:4222', DSH_NATS_SUBJECT_PREFIX: 'dsh a' },
      /DSH_NATS_SUBJECT_PREFIX/,
    ],
    [
      'timeout 非正整数',
      { DSH_EVENT_STORE: 'nats', NATS_URL: 'nats://nats:4222', DSH_NATS_TIMEOUT_MS: '0' },
      /DSH_NATS_TIMEOUT_MS/,
    ],
  ])('非法配置（%s）直接抛错', (_label, env, expected) => {
    expect(() => loadConfig(env)).toThrow(expected);
  });
});
