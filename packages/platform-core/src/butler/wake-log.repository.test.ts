import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  WAKE_LOG_DDL,
  WAKE_LOG_OUTCOMES,
  WAKE_LOG_TERMINAL_OUTCOMES,
  WakeLogRepository,
  isWakeLogOutcome,
  isWakeLogTerminalOutcome,
  type PgPoolLike,
} from './wake-log.repository.js';

/** 记录调用并按队列返回 canned rows 的 fake pool（对齐 task.repository.test 注入风格）。 */
class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[] }[] = [];

  enqueue(result: { rows: Record<string, unknown>[] }): this {
    this.queue.push(result);
    return this;
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    return next;
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1] as { text: string; params?: unknown[] };
  }
}

function wakeRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    wake_id: 'wk_01HXYZ00000000000000000000',
    org_id: 'org-1',
    trigger_event_id: 'evt-1',
    started_at: '2026-12-04T01:00:00Z',
    ended_at: null,
    session_id: null,
    outcome: 'running',
    reason: null,
    agent_id: null,
    preset_id: null,
    ...overrides,
  };
}

describe('取值校验', () => {
  it('outcome 只认四态，终态只认三态', () => {
    for (const o of WAKE_LOG_OUTCOMES) expect(isWakeLogOutcome(o)).toBe(true);
    expect(isWakeLogOutcome('pending')).toBe(false);
    expect(isWakeLogOutcome(undefined)).toBe(false);
    for (const o of WAKE_LOG_TERMINAL_OUTCOMES) expect(isWakeLogTerminalOutcome(o)).toBe(true);
    // running 不是终态：不允许被 finish 直接写回
    expect(isWakeLogTerminalOutcome('running')).toBe(false);
  });
});

describe('start：一次唤醒的开始', () => {
  it('生成 wk_ + ULID、outcome=running、ended_at 空，参数顺序正确', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow()] });

    const started = await repo.start({ orgId: 'org-1', triggerEventId: 'evt-1' });

    expect(pool.calls).toHaveLength(1);
    const call = pool.lastCall;
    expect(call.text).toContain('INSERT INTO wake_log');
    expect(call.text).toContain("'running'");
    expect(call.params?.[1]).toBe('org-1');
    expect(call.params?.[2]).toBe('evt-1');
    expect(call.params?.[3]).toBeNull();
    const wakeId = String(call.params?.[0]);
    expect(wakeId.startsWith('wk_')).toBe(true);
    expect(isUlid(wakeId.slice(3))).toBe(true);
    expect(started.outcome).toBe('running');
    expect(started.endedAt).toBeNull();
  });

  it('带 sessionId 时透传（预起会话的 Pod 唤醒要能追到会话上）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ session_id: 'sess-1' })] });

    const started = await repo.start({ orgId: 'org-1', triggerEventId: 'evt-1', sessionId: 'sess-1' });
    expect(pool.lastCall.params?.[3]).toBe('sess-1');
    expect(started.sessionId).toBe('sess-1');
  });

  it('orgId / triggerEventId 为空 → 抛错且不查库（脏唤醒不该进 PG）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    await expect(repo.start({ orgId: '', triggerEventId: 'evt-1' })).rejects.toThrow(/orgId/);
    await expect(repo.start({ orgId: 'org-1', triggerEventId: '' })).rejects.toThrow(
      /triggerEventId/,
    );
    expect(pool.calls).toHaveLength(0);
  });
});

describe('finish：running → 终态单向', () => {
  it.each(['ok', 'failed', 'dead'] as const)('running → %s 写 ended_at 并有条件卡并发', async (to) => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: to, ended_at: '2026-12-04T01:00:09Z' })] });

    const finished = await repo.finish('wk_01HXYZ00000000000000000000', { outcome: to });

    const call = pool.lastCall;
    expect(call.text).toContain('UPDATE wake_log');
    expect(call.text).toContain('ended_at = now()');
    expect(call.text).toContain("WHERE wake_id = $1 AND outcome = 'running'");
    expect(call.params?.[1]).toBe(to);
    expect(finished.outcome).toBe(to);
    expect(finished.endedAt).toBe('2026-12-04T01:00:09Z');
  });

  it('finish 只改 session_id 不回填时用 COALESCE 保留原值', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: 'ok', ended_at: '2026-12-04T01:00:09Z' })] });
    await repo.finish('wk_1', { outcome: 'ok' });
    expect(pool.lastCall.text).toContain('session_id = COALESCE($3, session_id)');
    expect(pool.lastCall.params?.[2]).toBeNull();
  });

  it('outcome=running 不是合法收尾值 → 抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    await expect(
      repo.finish('wk_1', { outcome: 'running' as unknown as 'ok' }),
    ).rejects.toThrow(/非法结果/);
    expect(pool.calls).toHaveLength(0);
  });

  it('记录不存在 → 抛「不存在」（命中 0 行后回查确认）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [] }); // UPDATE 命中 0 行
    pool.enqueue({ rows: [] }); // 回查也没有
    await expect(repo.finish('wk_missing', { outcome: 'ok' })).rejects.toThrow(/不存在/);
  });

  it('已是终态再 finish → 抛「二次收尾」（终态不可覆盖）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [] }); // 条件 UPDATE 没命中
    pool.enqueue({ rows: [wakeRow({ outcome: 'ok', ended_at: '2026-12-04T01:00:09Z' })] }); // 回查已是 ok
    await expect(repo.finish('wk_1', { outcome: 'failed' })).rejects.toThrow(/二次收尾/);
  });

  it('wakeId 为空 → 抛错', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    await expect(repo.finish('', { outcome: 'ok' })).rejects.toThrow(/wakeId/);
  });
});

describe('I46 扩列：reason / agent_id / preset_id 落账', () => {
  it('finish 把 reason/agentId/presetId 写进 UPDATE 参数（顺序 $4/$5/$6）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: 'failed', ended_at: '2026-12-04T01:00:09Z' })] });

    await repo.finish('wk_1', {
      outcome: 'failed',
      reason: 'session-write-failed:INITIALIZE_FAILED:no adapter registered for provider "dsh-echo"',
      agentId: 'agt_x',
      presetId: 'ps_x',
    });

    const call = pool.lastCall;
    expect(call.text).toContain('reason = COALESCE($4, reason)');
    expect(call.text).toContain('agent_id = COALESCE($5, agent_id)');
    expect(call.text).toContain('preset_id = COALESCE($6, preset_id)');
    expect(call.params?.[3]).toBe(
      'session-write-failed:INITIALIZE_FAILED:no adapter registered for provider "dsh-echo"',
    );
    expect(call.params?.[4]).toBe('agt_x');
    expect(call.params?.[5]).toBe('ps_x');
  });

  it('三列不传时 COALESCE 保留原值（成功路径 reason 落 NULL，不覆盖既有值）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: 'ok', ended_at: '2026-12-04T01:00:09Z' })] });
    await repo.finish('wk_1', { outcome: 'ok' });
    expect(pool.lastCall.params?.[3]).toBeNull();
    expect(pool.lastCall.params?.[4]).toBeNull();
    expect(pool.lastCall.params?.[5]).toBeNull();
  });

  it('mapRow 读出 reason/agentId/presetId（库里 NULL → null）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({
      rows: [
        wakeRow({
          reason: 'facade-503-UPSTREAM_UNAVAILABLE',
          agent_id: 'agt_x',
          preset_id: 'ps_x',
        }),
      ],
    });
    const row = await repo.get('wk_1');
    expect(row?.reason).toBe('facade-503-UPSTREAM_UNAVAILABLE');
    expect(row?.agentId).toBe('agt_x');
    expect(row?.presetId).toBe('ps_x');
  });
});

describe('get / listByOrg（dsh agent log 的数据源）', () => {
  it('get 命中返回、未命中返回 null', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow()] });
    expect((await repo.get('wk_1'))?.wakeId).toBe('wk_01HXYZ00000000000000000000');
    pool.enqueue({ rows: [] });
    expect(await repo.get('wk_none')).toBeNull();
  });

  it('listByOrg 只查本组织、按 started_at 倒序、默认 limit=20', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: 'ok' }), wakeRow({ outcome: 'failed' })] });

    const list = await repo.listByOrg('org-1');
    const call = pool.lastCall;
    expect(call.text).toContain('WHERE org_id = $1');
    expect(call.text).toContain('ORDER BY started_at DESC, wake_id DESC');
    expect(call.text).toContain('LIMIT $2');
    expect(call.params?.[1]).toBe(20);
    expect(list).toHaveLength(2);
  });

  it('listByOrg 的 limit 非法 → 抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    await expect(repo.listByOrg('org-1', 0)).rejects.toThrow(/limit/);
    await expect(repo.listByOrg('org-1', -1)).rejects.toThrow(/limit/);
    await expect(repo.listByOrg('', 5)).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('countByTrigger / listByTrigger（退避重试的判据）', () => {
  it('countByTrigger 交 count(*)::int 并解析数字', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [{ total: 3 }] });
    expect(await repo.countByTrigger('org-1', 'evt-1')).toBe(3);
    expect(pool.lastCall.text).toContain('count(*)::int');
    expect(pool.lastCall.params).toEqual(['org-1', 'evt-1']);
  });

  it('countByTrigger 兼容字符串返回值', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [{ total: '2' }] });
    expect(await repo.countByTrigger('org-1', 'evt-1')).toBe(2);
  });

  it('countByTrigger 空结果返回 0；入参为空抛错', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [] });
    expect(await repo.countByTrigger('org-1', 'evt-1')).toBe(0);
    await expect(repo.countByTrigger('org-1', '')).rejects.toThrow(/triggerEventId/);
  });

  it('listByTrigger 按时间正序（能看出「第 1 次 failed、第 2 次 ok」）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({
      rows: [
        wakeRow({ outcome: 'failed', ended_at: '2026-12-04T01:00:05Z' }),
        wakeRow({ outcome: 'ok', ended_at: '2026-12-04T01:00:20Z' }),
      ],
    });
    const chain = await repo.listByTrigger('org-1', 'evt-1');
    expect(pool.lastCall.text).toContain('ORDER BY started_at ASC, wake_id ASC');
    expect(chain.map((row) => row.outcome)).toEqual(['failed', 'ok']);
  });
});

describe('mapRow 严格校验', () => {
  it('库里出现非法 outcome → 抛错（不把脏值当 running 混过去）', async () => {
    const pool = new FakePool();
    const repo = new WakeLogRepository(pool);
    pool.enqueue({ rows: [wakeRow({ outcome: 'panic' })] });
    await expect(repo.get('wk_1')).rejects.toThrow(/结果非法/);
  });
});

describe('DDL 防漂移闸门与结构', () => {
  const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();

  it('WAKE_LOG_DDL 与 001_wake_log.sql 逐字一致（仅归一化行尾/末尾空白）', () => {
    const upSql = readFileSync(path.join(__dirname, 'migrations', '001_wake_log.sql'), 'utf8');
    expect(normalize(WAKE_LOG_DDL)).toBe(normalize(upSql));
  });

  it('DDL 含四态 CHECK、两个索引、session/ended_at 可空', () => {
    expect(WAKE_LOG_DDL).toContain('CREATE TABLE IF NOT EXISTS wake_log');
    expect(WAKE_LOG_DDL).toContain("CHECK (outcome IN ('running','ok','failed','dead'))");
    expect(WAKE_LOG_DDL).toContain('idx_wake_log_org_started');
    expect(WAKE_LOG_DDL).toContain('idx_wake_log_trigger');
    expect(WAKE_LOG_DDL).toContain('ended_at         TIMESTAMPTZ');
    expect(WAKE_LOG_DDL).toContain('session_id       TEXT');
  });

  it('刻意不加唯一约束（I45 退避重试需要同一 trigger 多条）', () => {
    expect(WAKE_LOG_DDL).not.toMatch(/UNIQUE/i);
    expect(WAKE_LOG_DDL).not.toMatch(/PRIMARY KEY \(org_id, trigger_event_id\)/);
  });
});
