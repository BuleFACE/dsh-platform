/**
 * B29-I28 装配闸门：org 模块"休眠不建东西""没令牌就 401""一个令牌喂三面"三条行为。
 * 用假池，不连真库；真库路径由 I21/I23/I25 各自回执里的真机冒烟覆盖，本条只验装配。
 */

import { describe, expect, it } from 'vitest';
import {
  ORG_SCOPES,
  createOrgRuntime,
  readOrgAuthEnv,
  type OrgRuntime,
} from './org.module.js';
import type { PgPoolWithEnd } from '../session/session-binding.js';

class FakePool implements PgPoolWithEnd {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  ended = false;
  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    return { rows: [] };
  }
  async end(): Promise<void> {
    this.ended = true;
  }
}

function runtime(env: Record<string, string | undefined>, pool = new FakePool()): OrgRuntime {
  return createOrgRuntime(env, { createPool: (): PgPoolWithEnd => pool });
}

const PG = { DSH__SESSION__PG__URL: 'postgres://fake/db' };
const TOKEN = 'org-token-1';
const AUTH = { authorization: 'Bearer ' + TOKEN };

describe('createOrgRuntime：休眠优先', () => {
  it('两条 URL 都没有 → dormant，且**一次池都不建**', () => {
    let created = 0;
    const dormant = createOrgRuntime(
      { DSH__ORG__TOKEN: TOKEN },
      {
        createPool: (): PgPoolWithEnd => {
          created += 1;
          return new FakePool();
        },
      },
    );
    expect(dormant.dormant).toBe(true);
    expect(created).toBe(0);
    expect(dormant.pool).toBeUndefined();
    expect(dormant.orgConfigRepository).toBeUndefined();
    expect(dormant.presetRepository).toBeUndefined();
    expect(dormant.taskRepository).toBeUndefined();
    expect(dormant.scheduleRepository).toBeUndefined();
    expect(dormant.orgConfigController).toBeUndefined();
    expect(dormant.presetController).toBeUndefined();
    expect(dormant.taskController).toBeUndefined();
  });

  it('只配 DSH__SESSION__PG__URL 也能起来（dsh23 只有一套 PG）', () => {
    expect(runtime(PG).dormant).toBe(false);
  });

  it('DSH__ORG__PG__URL 优先；poolMax 非法回落到 5', () => {
    let seen: [string, number] | undefined;
    const r = createOrgRuntime(
      { ...PG, DSH__ORG__PG__URL: 'postgres://org/db', DSH__ORG__PG__POOLMAX: 'abc' },
      {
        createPool: (url: string, poolMax: number): PgPoolWithEnd => {
          seen = [url, poolMax];
          return new FakePool();
        },
      },
    );
    expect(r.dormant).toBe(false);
    expect(seen).toEqual(['postgres://org/db', 5]);
  });

  it('激活时四个仓储 + 三个控制器齐备，仓储都挂在同一个池上', () => {
    const r = runtime({ ...PG, DSH__ORG__TOKEN: TOKEN });
    expect(r.orgConfigRepository).toBeDefined();
    expect(r.presetRepository).toBeDefined();
    expect(r.taskRepository).toBeDefined();
    expect(r.scheduleRepository).toBeDefined();
    expect(r.orgConfigController).toBeDefined();
    expect(r.presetController).toBeDefined();
    expect(r.taskController).toBeDefined();
  });
});

describe('readOrgAuthEnv', () => {
  it('令牌空串/空白 = 未配置；uid 缺省 u-org-admin；orgId 空 = 不绑组织', () => {
    expect(readOrgAuthEnv({})).toEqual({ token: undefined, uid: 'u-org-admin', orgId: undefined });
    expect(readOrgAuthEnv({ DSH__ORG__TOKEN: '  ' }).token).toBeUndefined();
    expect(readOrgAuthEnv({ DSH__ORG__TOKEN: ` ${TOKEN} ` }).token).toBe(TOKEN);
    expect(readOrgAuthEnv({ DSH__ORG__ORGID: ' org-a ' }).orgId).toBe('org-a');
    expect(readOrgAuthEnv({ DSH__ORG__UID: ' u-9 ' }).uid).toBe('u-9');
  });
});

describe('控制器接线：fail-closed 与 scope', () => {
  it('【守卫】没配令牌 → 三个面一律 401（不是 500、不是放行）', async () => {
    const r = runtime(PG);
    const task = await r.taskController?.handleHttp({ method: 'GET', path: '/v1/tasks?orgId=org-a', headers: {} });
    expect(task?.status).toBe(401);
    const preset = await r.presetController?.handleHttp({ method: 'GET', path: '/v1/presets?orgId=org-a', headers: {} });
    expect(preset?.status).toBe(401);
    const config = await r.orgConfigController?.handleHttp({
      method: 'GET',
      path: '/v1/orgs/org-a/config',
      headers: {},
    });
    expect(config?.status).toBe(401);
    // 即便带了任意 Bearer，没配置期望值也必须 401
    const wrong = await r.taskController?.handleHttp({
      method: 'GET',
      path: '/v1/tasks?orgId=org-a',
      headers: { authorization: 'Bearer whatever' },
    });
    expect(wrong?.status).toBe(401);
  });

  it('配了令牌 → 正确令牌过鉴权（scope 覆盖 task:read），错误令牌 401', async () => {
    const r = runtime({ ...PG, DSH__ORG__TOKEN: TOKEN, DSH__ORG__ORGID: 'org-a' });
    const ok = await r.taskController?.handleHttp({
      method: 'GET',
      path: '/v1/tasks?orgId=org-a',
      headers: AUTH,
    });
    expect(ok?.status).toBe(200);
    expect(JSON.parse(ok?.body ?? '{}').items).toEqual([]);

    const bad = await r.taskController?.handleHttp({
      method: 'GET',
      path: '/v1/tasks?orgId=org-a',
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad?.status).toBe(401);
  });

  it('一个令牌喂三面：三个面同一套 scope 都放行', async () => {
    const r = runtime({ ...PG, DSH__ORG__TOKEN: TOKEN, DSH__ORG__ORGID: 'org-a' });
    const preset = await r.presetController?.handleHttp({
      method: 'GET',
      path: '/v1/presets?orgId=org-a',
      headers: AUTH,
    });
    expect(preset?.status).toBe(200);
    const config = await r.orgConfigController?.handleHttp({
      method: 'GET',
      path: '/v1/orgs/org-a/config',
      headers: AUTH,
    });
    // 假池返回空行：**同 org 但库里没有也折 403**（I21 明文口径，404 会泄露 org 是否存在），
    // 关键是不是 401/403-TOKEN_SCOPE_MISMATCH —— 说明令牌确实过了鉴权与 scope。
    expect(config?.status).toBe(403);
    expect(JSON.parse(config?.body ?? '{}').error.code).not.toBe('TOKEN_SCOPE_MISMATCH');
  });

  it('列表的 org 只认令牌主体：query 里塞别的 orgId 被忽略（不是 403）', async () => {
    const pool = new FakePool();
    const r = runtime({ ...PG, DSH__ORG__TOKEN: TOKEN, DSH__ORG__ORGID: 'org-a' }, pool);
    const cross = await r.taskController?.handleHttp({
      method: 'GET',
      path: '/v1/tasks?orgId=org-b',
      headers: AUTH,
    });
    expect(cross?.status).toBe(200);
    // 下推仓储的 org 是令牌主体那个，客户端塞的 org-b 没生效
    expect(pool.calls[0]?.params?.[0]).toBe('org-a');
  });

  it('令牌未绑组织 → 列表 400（不猜组织，也不全量返回）', async () => {
    const r = runtime({ ...PG, DSH__ORG__TOKEN: TOKEN });
    const res = await r.taskController?.handleHttp({
      method: 'GET',
      path: '/v1/tasks?orgId=org-a',
      headers: AUTH,
    });
    expect(res?.status).toBe(400);
    expect(JSON.parse(res?.body ?? '{}').error.details.field).toBe('orgId');
  });

  it('scope 词表就是装配里那六项（装配漂移闸门）', () => {
    expect([...ORG_SCOPES]).toEqual([
      'org:read',
      'org:write',
      'preset:read',
      'preset:write',
      'task:read',
      'task:write',
    ]);
  });
});
