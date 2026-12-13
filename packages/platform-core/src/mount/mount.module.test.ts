/**
 * B36-I13 回归：`buildMountRuntimeDeps()` 交给 `createMountRuntime()` 的 deps 键名必须与契约一致。
 *
 * 挡住的具体故障形态（P0，`batch/36` 有 PG 就起不来）：
 * `MountRuntimeDeps` 的端口字段叫 `agentOwnership`，而 `createAgentOwnershipWiring()` 的返回键叫
 * `ownership`。原先 Nest 工厂直接 `...createAgentOwnershipWiring(config)` 展开，**对象展开不受
 * TS 的 excess property check 约束**，于是 deps 上多出一个 `ownership`、少一个 `agentOwnership`，
 * runtime 读到 `undefined` 就在装配期抛 `mount 装配失败：agent 面激活但缺归属登记端口`。
 * 旧单测一律 `createMountRuntime(env, { agentOwnership: 桩 })` 直传，**没人走生产线**，所以 CI 全绿。
 *
 * 所以这里的用例分两层：
 * 1. 纯函数层：键名 / 休眠分支 / fail-closed 三条独立守（改键名不许让 fail-closed 退化）；
 * 2. 生产线层：把它的返回**原样**喂给 `createMountRuntime()`，有 PG 时不抛错 ——
 *    这一层才是"改造前必红"的那条（展开式装配在 `pool !== undefined` 时必抛）。
 */

import { describe, expect, it } from 'vitest';

import type { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { buildMountRuntimeDeps } from './mount.module.js';
import { createMountRuntime } from './mount.runtime.js';

/* ───────────────────────────── 夹具 ───────────────────────────── */

/**
 * 只记调用的审计桩：`buildMountRuntimeDeps()` 只做端口适配（`(input) => audit.record(input)` 与
 * `{ record }` 两处），装配期不碰审计，所以桩不需要实现 `AuditService` 的其余成员。
 * 类型走 `as unknown as` 是本仓既有写法（config 桩同理）。
 */
function auditSpy(): { audit: AuditService; events: unknown[] } {
  const events: unknown[] = [];
  const audit = {
    record: async (input: unknown): Promise<void> => {
      events.push(input);
    },
  } as unknown as AuditService;
  return { audit, events };
}

interface ConfigCase {
  /** `fourlib.pg.enabled`：有 PG ⇔ agent 面激活 ⇔ 必须有归属端口 */
  enabled: boolean;
  /** `fourlib.pg.url`（缺省空串 = 没注入连接串） */
  url?: string;
  /** `org.orgId`（部署级组织；缺省空串 = 没注入部署组织） */
  orgId?: string;
}

/** 只填 `buildMountRuntimeDeps()` 真正读的两段（`fourlib.pg` / `org.orgId`）的 config 桩。 */
function platformConfig(input: ConfigCase): PlatformConfig {
  return {
    fourlib: { pg: { enabled: input.enabled, url: input.url ?? '', poolMax: 2 } },
    org: { orgId: input.orgId ?? '' },
  } as unknown as PlatformConfig;
}

const PG_URL = 'postgres://fake/fourlib';
const ORG_ID = 'org-b36-i13';

/** 假池：装配过程不该连库；真被用到就说明守卫漏了。 */
function fakePool(): { query: () => Promise<never>; end: () => Promise<void> } {
  return {
    query: async () => {
      throw new Error('装配守卫不该打库');
    },
    end: async () => undefined,
  };
}

/* ───────────────────────────── 纯函数层 ───────────────────────────── */

describe('B36-I13 · buildMountRuntimeDeps：键名与 MountRuntimeDeps 契约对齐', () => {
  it('判据 1：pg.enabled=true 且 url / orgId 齐 → agentOwnership 非 undefined，且是真的端口', () => {
    const { audit } = auditSpy();
    const deps = buildMountRuntimeDeps(audit, platformConfig({ enabled: true, url: PG_URL, orgId: ORG_ID }));

    // deps 字段名是 `agentOwnership`（mount.runtime.ts:134 的契约面）——不是 wiring 的 `ownership`
    expect(deps.agentOwnership).toBeDefined();
    expect(typeof deps.agentOwnership?.registerAssistant).toBe('function');
  });

  it('判据 5：deps 上不存在名为 ownership 的键（防将来又把 wiring 的返回直接展开）', () => {
    const { audit } = auditSpy();
    // 两条分支都要查：展开式装配在两种 config 下都会多出 `ownership`
    for (const config of [
      platformConfig({ enabled: true, url: PG_URL, orgId: ORG_ID }),
      platformConfig({ enabled: false }),
    ]) {
      const deps = buildMountRuntimeDeps(audit, config);
      expect(Object.keys(deps)).not.toContain('ownership');
      expect('ownership' in deps).toBe(false);
      // 键集合写死：deps 只该有这三个键，多一个都是装配面在漏（含将来又被展开进来的东西）
      expect(Object.keys(deps).sort()).toEqual(['agentAudit', 'agentOwnership', 'audit']);
    }
  });

  it('判据 2：pg.enabled=false → 仍返回 agentOwnership（MemoryOwnershipRegistry 分支），且真能登记', async () => {
    const { audit } = auditSpy();
    const deps = buildMountRuntimeDeps(audit, platformConfig({ enabled: false }));

    expect(deps.agentOwnership).toBeDefined();
    expect(typeof deps.agentOwnership?.registerAssistant).toBe('function');
    // 内存注册表是进程内 Map，不该连库：这条同时证明"给的是真实现，不是空对象占位"
    await expect(deps.agentOwnership?.registerAssistant('user-1', 'assistant-1', ORG_ID)).resolves.toBeUndefined();
  });

  it('判据 3：pg.enabled=true 但缺 url → 仍然装配期抛错（fail-closed 不因改键名而退化）', () => {
    const { audit } = auditSpy();
    expect(() => buildMountRuntimeDeps(audit, platformConfig({ enabled: true, orgId: ORG_ID }))).toThrow(
      /DSH__FOURLIB__PG__URL/,
    );
  });

  it('判据 3：pg.enabled=true 但缺 orgId → 仍然装配期抛错（归属行不许落 NULL 组织）', () => {
    const { audit } = auditSpy();
    expect(() => buildMountRuntimeDeps(audit, platformConfig({ enabled: true, url: PG_URL }))).toThrow(
      /DSH__ORG__ORGID/,
    );
  });

  it('审计两个端口形状各自适配到既有的同一个 AuditService（函数端口 / { record } 对象端口）', async () => {
    const { audit, events } = auditSpy();
    const deps = buildMountRuntimeDeps(audit, platformConfig({ enabled: false }));

    // `OrgMembersAuditPort = (input) => Promise<void>`：服务内部按 `this.audit(event)` 调用
    expect(typeof deps.audit).toBe('function');
    // `AgentAuditPort = { record(event) }`：控制器按 `options.audit.record(...)` 调用
    expect(typeof deps.agentAudit?.record).toBe('function');

    await deps.audit?.({ action: 'members.add' } as never);
    await deps.agentAudit?.record({ action: 'agent.create' } as never);
    expect(events).toHaveLength(2);
  });
});

/* ───────────────────────────── 生产线层（改造前必红） ───────────────────────────── */

describe('B36-I13 · 生产线：buildMountRuntimeDeps 的返回原样喂给 createMountRuntime', () => {
  it('有 PG 的 env → 装配不抛错，agent 面与归属面都是 ready（这正是 90 机 pod 里的启动现场）', () => {
    const { audit } = auditSpy();
    // 生产装配：deps 只来自纯函数，绝不在这里手拼（测试要测的就是生产线那一份）
    const deps = buildMountRuntimeDeps(audit, platformConfig({ enabled: true, url: PG_URL, orgId: ORG_ID }));

    // env 只给 org/会话 PG 串（identity 面因无私钥休眠）——`pool !== undefined` 就够触发 fail-closed，
    // 与现网"有 PG 但缺端口"的形态一致。假池保证不真连库。
    const runtime = createMountRuntime(
      { DSH__SESSION__PG__URL: 'postgres://fake/db' },
      { ...deps, createPool: () => fakePool() as never },
    );

    expect(runtime.agentOwnership).toBeDefined();
    expect(runtime.status().agents).toBe('ready');
    expect(runtime.status().agentOwnership).toBe('ready');
  });
});
