/**
 * B39-I01 · MCP 连接登记仓储：内存 / PG **双实现同测例**。
 *
 * 为什么同一套测例跑两边：本条的目标行为只有一条——「把内存换成 PG 而语义不变」。
 * 两份实现各写一套测试，就会在「默认 auth_mode」「org_id 空串」「name 冲突归一」这些
 * 边角上悄悄分叉（这正是 B35「合入 ≠ 可达」的形态）。所以 conformance 组只写一遍，
 * 用 `make()` 决定跑哪个实现。
 *
 * PG 侧不连真库（本机 node v22 与仓 engines>=24 不符、pnpm ERR_PNPM_EIO；真库由 PR CI 承担），
 * 用 `FakeMcpPool` 按仓储发出的四种语句形状维护一张内存表，并按 DDL 口径模拟
 * `23505`（唯一冲突）与 `23514`（CHECK 违反）—— 于是「仓储映射 + 归一 + 错误归一」都被真跑了一遍。
 */

import { describe, expect, it } from 'vitest';
import type { PgPoolLike } from '../../audit/pg-pool.js';
import {
  InMemoryMcpRegistryRepository,
  MCP_AUTH_MODES,
  McpRegistryAuthModeError,
  McpRegistryConflictError,
  McpRegistryNotFoundError,
  PgMcpRegistryRepository,
  isMcpAuthMode,
  normalizeMcpAuthMode,
  normalizeMcpOrgId,
  selectTransportConfig,
  type McpRegistryRepository,
  type McpServerCreateInput,
} from './mcp-registry.repository.js';

/* ───────────────────────── fake pool（模拟 mcp_server 表） ───────────────────────── */

class FakeMcpPool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly rows = new Map<string, Record<string, unknown>>();

  private static uniqueViolation(): Error {
    return Object.assign(new Error('duplicate key value violates unique constraint "uq_mcp_server_name"'), {
      code: '23505',
    });
  }

  private static checkViolation(what: string): Error {
    return Object.assign(new Error(`new row violates check constraint (${what})`), { code: '23514' });
  }

  /** 端口要求 `query` + `end`；测试不真关连接。 */
  async end(): Promise<void> {}

  /** 与 DDL 的 `ck_mcp_server_transport_config` 同口径：二选一，未用侧必须为 NULL。 */
  private assertTransportConfig(row: Record<string, unknown>): void {
    const ok =
      (row.transport === 'stdio' && row.stdio !== null && row.http === null) ||
      (row.transport === 'streamable-http' && row.http !== null && row.stdio === null);
    if (!ok) throw FakeMcpPool.checkViolation('ck_mcp_server_transport_config');
  }

  private assertNameFree(name: unknown, exceptServerId: unknown): void {
    for (const row of this.rows.values()) {
      if (row.name === name && row.server_id !== exceptServerId) throw FakeMcpPool.uniqueViolation();
    }
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('INSERT INTO mcp_server')) {
      const [serverId, name, orgId, authMode, transport, stdio, http, secretRef, createdAt, updatedAt] = params as [
        string,
        string,
        string | null,
        string,
        string,
        unknown,
        unknown,
        unknown,
        string,
        string,
      ];
      this.assertNameFree(name, serverId);
      const row: Record<string, unknown> = {
        server_id: serverId,
        name,
        org_id: orgId,
        auth_mode: authMode,
        transport,
        stdio,
        http,
        secret_ref: secretRef,
        status: 'active',
        // 真库 TIMESTAMPTZ 解出来是 Date：这里给 Date，顺带覆盖 toIso 的 Date 分支。
        created_at: new Date(createdAt),
        updated_at: new Date(updatedAt),
      };
      this.assertTransportConfig(row);
      this.rows.set(serverId, row);
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('UPDATE mcp_server')) {
      const [serverId, name, status, stdio, http, secretRef, authMode, orgId, updatedAt] = params as [
        string,
        string,
        string,
        unknown,
        unknown,
        unknown,
        string,
        string | null,
        string,
      ];
      const existing = this.rows.get(serverId);
      if (existing === undefined) return { rows: [] };
      this.assertNameFree(name, serverId);
      const row: Record<string, unknown> = {
        ...existing,
        name,
        status,
        stdio,
        http,
        secret_ref: secretRef,
        auth_mode: authMode,
        org_id: orgId,
        updated_at: new Date(updatedAt),
      };
      this.assertTransportConfig(row);
      this.rows.set(serverId, row);
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('DELETE FROM mcp_server')) {
      const [serverId] = params as [string];
      if (!this.rows.delete(serverId)) return { rows: [] };
      return { rows: [{ server_id: serverId }] };
    }

    if (sql.includes('FROM mcp_server WHERE server_id')) {
      const [serverId] = params as [string];
      const row = this.rows.get(serverId);
      return { rows: row === undefined ? [] : [{ ...row }] };
    }

    if (sql.includes('FROM mcp_server ORDER BY created_at')) {
      const rows = [...this.rows.values()]
        .slice()
        .sort((a, b) =>
          String(a.created_at) === String(b.created_at)
            ? String(a.server_id).localeCompare(String(b.server_id))
            : new Date(a.created_at as string).getTime() - new Date(b.created_at as string).getTime(),
        )
        .map((row) => ({ ...row }));
      return { rows };
    }

    throw new Error(`FakeMcpPool 不认识的语句：${sql}`);
  }
}

/* ───────────────────────── 双实现一致性测例 ───────────────────────── */

const BASE_TIME = Date.parse('2026-12-13T10:00:00.000Z');

interface Harness {
  repo: McpRegistryRepository;
  /** 推进注入时钟（只影响仓储写入的 created_at / updated_at）。 */
  advance(ms: number): void;
}

const stdioInput = (name: string, extra: Partial<McpServerCreateInput> = {}): McpServerCreateInput => ({
  name,
  transport: 'stdio',
  stdio: { command: 'npx', args: ['-y', 'mcp-files'], env: { LOG_LEVEL: 'info' } },
  ...extra,
});

function describeConformance(label: string, make: () => Harness): void {
  describe(`McpRegistryRepository 一致性 · ${label}`, () => {
    it('create → get：serverId 为 mcp_ 前缀，status 缺省 active，时间戳为毫秒 ISO', async () => {
      const { repo } = make();
      const created = await repo.create(stdioInput('文件服务'));
      expect(created.serverId.startsWith('mcp_')).toBe(true);
      expect(created.name).toBe('文件服务');
      expect(created.transport).toBe('stdio');
      expect(created.status).toBe('active');
      expect(created.createdAt).toBe(new Date(BASE_TIME).toISOString());
      const read = await repo.get(created.serverId);
      expect(read).toEqual(created);
    });

    it('org_id：缺省 null（平台级）；非空即组织级；空白串归一成 null', async () => {
      const { repo } = make();
      const platform = await repo.create(stdioInput('平台级'));
      const org = await repo.create(stdioInput('组织级', { orgId: 'org-1' }));
      const blank = await repo.create(stdioInput('空白组织', { orgId: '   ' }));
      expect(platform.orgId).toBeNull();
      expect(org.orgId).toBe('org-1');
      expect(blank.orgId).toBeNull();
      expect((await repo.get(org.serverId))?.orgId).toBe('org-1');
    });

    it('auth_mode：缺省 secretRef（兼容 B32-I13 既有记录），bearer round-trip', async () => {
      const { repo } = make();
      const legacy = await repo.create(stdioInput('默认认证'));
      const bearer = await repo.create(stdioInput('Bearer 认证', { authMode: 'bearer' }));
      expect(legacy.authMode).toBe('secretRef');
      expect(bearer.authMode).toBe('bearer');
      expect((await repo.get(bearer.serverId))?.authMode).toBe('bearer');
    });

    it('非法 auth_mode → McpRegistryAuthModeError（写库前拒，不留半条记录）', async () => {
      const { repo } = make();
      await expect(
        repo.create(stdioInput('坏认证', { authMode: 'oauth' as never })),
      ).rejects.toBeInstanceOf(McpRegistryAuthModeError);
      expect(await repo.list()).toEqual([]);
    });

    it('两种传输二选一：与 transport 不匹配的一侧不落（不撞 DDL 的 CHECK）', async () => {
      const { repo } = make();
      const created = await repo.create({
        name: '只该留 stdio',
        transport: 'stdio',
        stdio: { command: 'c', args: [], env: {} },
        http: { url: 'https://mcp.example.com/mcp', headers: {} },
      });
      expect(created.stdio).not.toBeNull();
      expect(created.http).toBeNull();
      const passthrough = await repo.create({
        name: '只该留 http',
        transport: 'streamable-http',
        http: { url: 'https://mcp.example.com/mcp', headers: { Accept: 'application/json' } },
        stdio: { command: 'c', args: [], env: {} },
      });
      expect(passthrough.http).not.toBeNull();
      expect(passthrough.stdio).toBeNull();
    });

    it('name 唯一：重复即 McpRegistryConflictError；名字 trim 后比较', async () => {
      const { repo } = make();
      await repo.create(stdioInput('同名'));
      await expect(repo.create(stdioInput('  同名  '))).rejects.toBeInstanceOf(McpRegistryConflictError);
    });

    it('list：按创建时间升序返回全部记录', async () => {
      const harness = make();
      const first = await harness.repo.create(stdioInput('甲'));
      harness.advance(1000);
      const second = await harness.repo.create(stdioInput('乙'));
      const all = await harness.repo.list();
      expect(all.map((server) => server.serverId)).toEqual([first.serverId, second.serverId]);
    });

    it('update：改 name / status / orgId / authMode / 配置，updatedAt 前进而 createdAt 不动', async () => {
      const harness = make();
      const created = await harness.repo.create(stdioInput('待改'));
      harness.advance(5000);
      const updated = await harness.repo.update(created.serverId, {
        name: '改后',
        status: 'disabled',
        orgId: 'org-2',
        authMode: 'bearer',
        stdio: { command: 'python', args: ['-m', 'mcp'], env: { A: 'b' } },
      });
      expect(updated.name).toBe('改后');
      expect(updated.status).toBe('disabled');
      expect(updated.orgId).toBe('org-2');
      expect(updated.authMode).toBe('bearer');
      expect(updated.stdio).toEqual({ command: 'python', args: ['-m', 'mcp'], env: { A: 'b' } });
      expect(updated.createdAt).toBe(created.createdAt);
      expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
      expect(await harness.repo.get(created.serverId)).toEqual(updated);
    });

    it('update：不存在 → McpRegistryNotFoundError；改名撞现有 → McpRegistryConflictError', async () => {
      const { repo } = make();
      await expect(repo.update('mcp_不存在', { name: 'x' })).rejects.toBeInstanceOf(McpRegistryNotFoundError);
      const a = await repo.create(stdioInput('甲'));
      await repo.create(stdioInput('乙'));
      await expect(repo.update(a.serverId, { name: '乙' })).rejects.toBeInstanceOf(McpRegistryConflictError);
    });

    it('remove：删掉即读不到；再删一次 → McpRegistryNotFoundError', async () => {
      const { repo } = make();
      const created = await repo.create(stdioInput('待删'));
      await repo.remove(created.serverId);
      expect(await repo.get(created.serverId)).toBeNull();
      await expect(repo.remove(created.serverId)).rejects.toBeInstanceOf(McpRegistryNotFoundError);
    });

    it('get / list 空库：null 与空数组，不抛错', async () => {
      const { repo } = make();
      expect(await repo.get('mcp_01HXYZ0000000000000000000')).toBeNull();
      expect(await repo.list()).toEqual([]);
    });
  });
}

describeConformance('内存实现', () => {
  let clock = BASE_TIME;
  return { repo: new InMemoryMcpRegistryRepository(() => clock), advance: (ms) => (clock += ms) };
});

describeConformance('PG 实现', () => {
  let clock = BASE_TIME;
  const pool = new FakeMcpPool();
  return { repo: new PgMcpRegistryRepository(pool, () => clock), advance: (ms) => (clock += ms) };
});

/* ───────────────────────── 纯函数与 PG 专有口径 ───────────────────────── */

describe('归一化纯函数', () => {
  it('normalizeMcpOrgId：null / undefined / 空白串 → null（平台级），其余 trim', () => {
    expect(normalizeMcpOrgId(null)).toBeNull();
    expect(normalizeMcpOrgId(undefined)).toBeNull();
    expect(normalizeMcpOrgId('   ')).toBeNull();
    expect(normalizeMcpOrgId(' org-1 ')).toBe('org-1');
  });

  it('normalizeMcpAuthMode：缺省 secretRef，非法值抛错', () => {
    expect(normalizeMcpAuthMode(undefined)).toBe('secretRef');
    expect(normalizeMcpAuthMode('bearer')).toBe('bearer');
    expect(() => normalizeMcpAuthMode('oauth' as never)).toThrow(McpRegistryAuthModeError);
  });

  it('isMcpAuthMode 只认两值（与 DDL 的 CHECK 同集）', () => {
    for (const mode of MCP_AUTH_MODES) expect(isMcpAuthMode(mode)).toBe(true);
    expect(isMcpAuthMode('oauth')).toBe(false);
    expect(isMcpAuthMode(undefined)).toBe(false);
  });

  it('selectTransportConfig：只留与 transport 匹配的一侧', () => {
    const stdio = { command: 'c', args: [], env: {} };
    const http = { url: 'https://mcp.example.com/mcp', headers: {} };
    expect(selectTransportConfig('stdio', stdio, http)).toEqual({ stdio, http: null });
    expect(selectTransportConfig('streamable-http', stdio, http)).toEqual({ stdio: null, http });
  });
});

describe('PG 实现专有口径', () => {
  it('全部走参数化查询：name 只出现在 params 里，不拼进 SQL 文本', async () => {
    const pool = new FakeMcpPool();
    const repo = new PgMcpRegistryRepository(pool, () => BASE_TIME);
    await repo.create(stdioInput("x'; DROP TABLE mcp_server; --"));
    const insert = pool.calls.find((call) => call.text.includes('INSERT INTO mcp_server'));
    expect(insert).toBeDefined();
    expect(insert?.text).not.toContain('DROP TABLE');
    expect(insert?.params).toContain("x'; DROP TABLE mcp_server; --");
  });

  it('唯一冲突 23505 归一成 McpRegistryConflictError（不把驱动原文抛给调用方）', async () => {
    const pool = new FakeMcpPool();
    const repo = new PgMcpRegistryRepository(pool, () => BASE_TIME);
    await repo.create(stdioInput('唯一'));
    await expect(repo.create(stdioInput('唯一'))).rejects.toThrow(McpRegistryConflictError);
    await expect(repo.create(stdioInput('唯一'))).rejects.not.toThrow(/duplicate key/);
  });

  it('读回非法 auth_mode / status 直接抛错（不静默兜底成 secretRef / active）', async () => {
    const pool = new FakeMcpPool();
    const repo = new PgMcpRegistryRepository(pool, () => BASE_TIME);
    const created = await repo.create(stdioInput('脏行'));
    // 直接把坏值塞进 fake 表，模拟「库被手工改坏」：仓储必须炸，不许猜。
    const table = (pool as unknown as { rows: Map<string, Record<string, unknown>> }).rows;
    table.set(created.serverId, { ...table.get(created.serverId), auth_mode: 'oauth' });
    await expect(repo.get(created.serverId)).rejects.toThrow(/auth_mode 非法/);
  });
});
