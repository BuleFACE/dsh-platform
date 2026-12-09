/**
 * B32-I12 单测：插件登记 + 可用性判定 + verify（设计 v2.5 §3.6 插件行）。
 *
 * 覆盖台账判据：
 *   ① `POST/GET/PATCH/DELETE /v1/plugins` 与 `POST /v1/plugins/:id/verify` 可用；
 *   ② 登记记包名、版本、校验值；
 *   ③ 「未内置」插件不许进预设（写 active）→ 409 `PLUGIN_NOT_BUILTIN`（B 档用例一）；
 *   ④ verify 版本或校验值不符 → 409 `PLUGIN_VERSION_MISMATCH` / `PLUGIN_CHECKSUM_MISMATCH`（B 档用例二）；
 *   ⑤ 清单扫不动时判定降级为「全部未内置」，空清单不当全部可用；
 *   ⑥ 鉴权 fail-closed、scope 闸门、404/400 形状。
 */

import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  PluginController,
  matchPluginRoute,
  staticPluginTokenAuth,
  readPluginBody,
  type PluginControllerOptions,
  type PluginHttpRequest,
  type PluginHttpResponse,
  type PluginSubject,
} from './plugin.controller.js';
import {
  InMemoryPluginRepository,
  type PluginRepository,
  type RuntimeCatalogPort,
  type RuntimeCatalogSnapshot,
} from './plugin.repository.js';

const TOKEN = 'v1-plugin-token';
const ORG = 'org-a';
const CHECKSUM = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OTHER_CHECKSUM = 'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function subject(over: Partial<PluginSubject> = {}): PluginSubject {
  return { uid: 'u-1234', orgId: ORG, scopes: ['plugin:rw'], typ: 'user', ...over };
}

/** 假清单端口：默认「扫到了 todo 包」，可整套替换或模拟扫不动。 */
function fakeCatalog(snapshot?: RuntimeCatalogSnapshot): RuntimeCatalogPort {
  return {
    async scan(): Promise<RuntimeCatalogSnapshot> {
      return (
        snapshot ?? {
          scanned: true,
          entries: [{ name: '@deepseek-ai/dsh-plugin-todo', version: '1.2.3', checksum: CHECKSUM }],
        }
      );
    },
  };
}

function makeController(
  options: { repository?: PluginRepository; catalog?: RuntimeCatalogPort; scopes?: string[] } = {},
) {
  const repo = options.repository ?? new InMemoryPluginRepository();
  const deps: PluginControllerOptions = {
    auth: staticPluginTokenAuth({ token: TOKEN, subject: subject({ scopes: options.scopes ?? ['plugin:rw'] }) }),
    repository: repo,
    catalog: options.catalog ?? fakeCatalog(),
  };
  return { controller: new PluginController(deps), repo };
}

function req(over: Partial<PluginHttpRequest> = {}): PluginHttpRequest {
  return { method: 'GET', path: '/v1/plugins', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

async function createPlugin(
  controller: PluginController,
  body: Record<string, unknown>,
): Promise<PluginHttpResponse> {
  return controller.handleHttp(req({ method: 'POST', path: '/v1/plugins', body: JSON.stringify(body) }));
}

function errorCode(res: PluginHttpResponse): string {
  return (JSON.parse(res.body) as { error: { code: string } }).error.code;
}

const TODO_BODY = {
  name: 'todo',
  package: '@deepseek-ai/dsh-plugin-todo',
  version: '1.2.3',
  checksum: CHECKSUM,
};

describe('插件登记 CRUD（B32-I12）', () => {
  it('POST 登记：201，记包名/版本/校验值，内置判定为可用', async () => {
    const { controller } = makeController();
    const res = await createPlugin(controller, TODO_BODY);
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.name).toBe('todo');
    expect(body.package).toBe('@deepseek-ai/dsh-plugin-todo');
    expect(body.version).toBe('1.2.3');
    expect(body.checksum).toBe(CHECKSUM);
    expect(body.builtin).toBe(true);
    expect(body.status).toBe('active');
    expect(body.usableInPresets).toBe(true);
    expect(String(body.pluginId)).toMatch(/^plg_/);
  });

  it('GET 列表 / 详情；PATCH 改校验值；DELETE 后详情 404', async () => {
    const { controller } = makeController();
    const created = JSON.parse((await createPlugin(controller, TODO_BODY)).body) as { pluginId: string };

    const list = await controller.handleHttp(req());
    expect(list.status).toBe(200);
    const items = (JSON.parse(list.body) as { items: unknown[] }).items;
    expect(items).toHaveLength(1);

    const detail = await controller.handleHttp(req({ path: `/v1/plugins/${created.pluginId}` }));
    expect(detail.status).toBe(200);

    const patched = await controller.handleHttp(
      req({
        method: 'PATCH',
        path: `/v1/plugins/${created.pluginId}`,
        body: JSON.stringify({ checksum: OTHER_CHECKSUM }),
      }),
    );
    expect(patched.status).toBe(200);
    expect((JSON.parse(patched.body) as { checksum: string }).checksum).toBe(OTHER_CHECKSUM);

    const removed = await controller.handleHttp(req({ method: 'DELETE', path: `/v1/plugins/${created.pluginId}` }));
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body)).toEqual({ pluginId: created.pluginId, deleted: true });

    const gone = await controller.handleHttp(req({ path: `/v1/plugins/${created.pluginId}` }));
    expect(gone.status).toBe(404);
    expect(errorCode(gone)).toBe('PLUGIN_NOT_FOUND');
  });

  it('同名重复登记：409 PLUGIN_NAME_CONFLICT', async () => {
    const { controller } = makeController();
    expect((await createPlugin(controller, TODO_BODY)).status).toBe(201);
    const dup = await createPlugin(controller, { ...TODO_BODY, package: '@x/y' });
    expect(dup.status).toBe(409);
    expect(errorCode(dup)).toBe('PLUGIN_NAME_CONFLICT');
  });

  it('校验值形状非法：400 INVALID_ARGUMENT（登记必须记合法校验值）', async () => {
    const { controller } = makeController();
    const res = await createPlugin(controller, { ...TODO_BODY, checksum: 'md5:abc' });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('INVALID_ARGUMENT');
  });

  it('路由：多级段拿不到 → 404；未支持的方法 → 404', async () => {
    const { controller } = makeController();
    expect(matchPluginRoute('/v1/plugins/a/b/c')).toBeNull();
    const res = await controller.handleHttp(req({ method: 'PUT', path: '/v1/plugins' }));
    expect(res.status).toBe(404);
  });

  it('鉴权 fail-closed：缺 Bearer 401；scope 不覆盖 plugin:rw → 403', async () => {
    const { controller } = makeController();
    const noAuth = await controller.handleHttp({ method: 'GET', path: '/v1/plugins', headers: {} });
    expect(noAuth.status).toBe(401);

    const wrongScope = makeController({ scopes: ['session:rw'] }).controller;
    const denied = await wrongScope.handleHttp(req());
    expect(denied.status).toBe(403);
    expect(errorCode(denied)).toBe('TOKEN_SCOPE_MISMATCH');
  });
});

describe('未内置插件不许进预设（B32-I12 · 判据 B 档用例一）', () => {
  it('清单里没有的包：可以登记（标记未内置），但置 active 被拒 409 PLUGIN_NOT_BUILTIN', async () => {
    const { controller, repo } = makeController();
    const created = await createPlugin(controller, {
      name: 'kb',
      package: '@dsh/plugin-kb',
      version: '0.1.0',
      checksum: CHECKSUM,
    });
    // 登记本身要成功——台账要的是「标记为可用/未内置」，不是拒绝登记
    expect(created.status).toBe(201);
    const record = JSON.parse(created.body) as { pluginId: string; builtin: boolean; status: string };
    expect(record.builtin).toBe(false);
    expect(record.status).toBe('disabled');

    // 想让它进预设（active）→ 拒
    const enable = await controller.handleHttp(
      req({ method: 'PATCH', path: `/v1/plugins/${record.pluginId}`, body: JSON.stringify({ status: 'active' }) }),
    );
    expect(enable.status).toBe(409);
    const body = JSON.parse(enable.body) as { error: { code: string; details?: { package?: string } } };
    expect(body.error.code).toBe('PLUGIN_NOT_BUILTIN');
    expect(body.error.details?.package).toBe('@dsh/plugin-kb');

    // 拒绝必须留痕：库里仍是 disabled，没被静默改成 active
    expect((await repo.get(record.pluginId))?.status).toBe('disabled');
  });

  it('创建时直接声明 active 且清单里没有 → 409 PLUGIN_NOT_BUILTIN', async () => {
    const { controller, repo } = makeController();
    const res = await createPlugin(controller, {
      name: 'kb2',
      package: '@dsh/plugin-kb2',
      version: '0.1.0',
      checksum: CHECKSUM,
      status: 'active',
    });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('PLUGIN_NOT_BUILTIN');
    expect(await repo.list()).toHaveLength(0);
  });

  it('清单扫不动（scanned=false）：判定降级为全部未内置，不给 active 开口子', async () => {
    const { controller } = makeController({
      catalog: fakeCatalog({ scanned: false, entries: [], reason: 'DSH_RUNTIME_DIR 未配置' }),
    });
    const created = await createPlugin(controller, { ...TODO_BODY });
    expect(created.status).toBe(201);
    expect((JSON.parse(created.body) as { builtin: boolean }).builtin).toBe(false);

    const res = await createPlugin(controller, { ...TODO_BODY, name: 'todo2', status: 'active' });
    expect(res.status).toBe(409);
    const body = JSON.parse(res.body) as { error: { code: string; details?: { scanned?: boolean } } };
    expect(body.error.code).toBe('PLUGIN_NOT_BUILTIN');
    expect(body.error.details?.scanned).toBe(false);
  });
});

describe('verify：版本与校验值逐字段比对（B32-I12 · 判据 B 档用例二）', () => {
  function verify(controller: PluginController, pluginId: string) {
    return controller.handleHttp(req({ method: 'POST', path: `/v1/plugins/${pluginId}/verify` }));
  }

  it('版本 + 校验值都与清单一致：200 verified=true', async () => {
    const { controller } = makeController();
    const created = JSON.parse((await createPlugin(controller, TODO_BODY)).body) as { pluginId: string };

    const res = await verify(controller, created.pluginId);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.verified).toBe(true);
    expect(body.builtin).toBe(true);
    expect(body.version).toBe('1.2.3');
  });

  it('登记版本与运行时层不符：409 PLUGIN_VERSION_MISMATCH', async () => {
    const { controller } = makeController();
    const created = JSON.parse(
      (await createPlugin(controller, { ...TODO_BODY, version: '1.2.2' })).body,
    ) as { pluginId: string };

    const res = await verify(controller, created.pluginId);
    expect(res.status).toBe(409);
    const body = JSON.parse(res.body) as {
      error: { code: string; details?: { registered?: string; runtime?: string } };
    };
    expect(body.error.code).toBe('PLUGIN_VERSION_MISMATCH');
    expect(body.error.details?.registered).toBe('1.2.2');
    expect(body.error.details?.runtime).toBe('1.2.3');
  });

  it('登记校验值与运行时层不符：409 PLUGIN_CHECKSUM_MISMATCH', async () => {
    const { controller } = makeController();
    const created = JSON.parse(
      (await createPlugin(controller, { ...TODO_BODY, checksum: OTHER_CHECKSUM })).body,
    ) as { pluginId: string };

    const res = await verify(controller, created.pluginId);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('PLUGIN_CHECKSUM_MISMATCH');
  });

  it('包里已不在清单（未内置）：409 PLUGIN_NOT_BUILTIN', async () => {
    const { controller } = makeController();
    const created = JSON.parse(
      (await createPlugin(controller, { ...TODO_BODY, package: '@dsh/plugin-missing' })).body,
    ) as { pluginId: string };

    const res = await verify(controller, created.pluginId);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('PLUGIN_NOT_BUILTIN');
  });

  it('未知 pluginId：404 PLUGIN_NOT_FOUND', async () => {
    const { controller } = makeController();
    const res = await verify(controller, 'plg_nope');
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('PLUGIN_NOT_FOUND');
  });
});

/* ───────────────────────────── B33-I03 · body 读取优先级 ───────────────────────────── */

function fakePluginReq(init: { body?: unknown; chunks?: string[] }): IncomingMessage {
  const req: Record<string | symbol, unknown> = {};
  if ('body' in init) req.body = init.body;
  req[Symbol.asyncIterator] = async function* iterate() {
    for (const chunk of init.chunks ?? []) yield Buffer.from(chunk, 'utf8');
  };
  return req as unknown as IncomingMessage;
}

describe('B33-I03 · readPluginBody：已解析过就直接用，没解析才读流', () => {
  it('express.json 已解析成对象 → 重新序列化，不再读空流（流是空的）', async () => {
    const text = await readPluginBody(fakePluginReq({ body: { name: 'task-helper' } }), 1024);
    expect(JSON.parse(text as string)).toEqual({ name: 'task-helper' });
  });

  it('已解析成字符串（text/plain）→ 原样回，不二次 JSON 编码', async () => {
    expect(await readPluginBody(fakePluginReq({ body: 'a=1' }), 1024)).toBe('a=1');
  });

  it('未解析（无 body）→ 读流拼起来', async () => {
    const text = await readPluginBody(fakePluginReq({ chunks: ['{"name":', '"x"}'] }), 1024);
    expect(text).toBe('{"name":"x"}');
  });

  it('已解析但序列化后超限 → null（调用方回 400）', async () => {
    const body = { blob: 'y'.repeat(1025) };
    expect(await readPluginBody(fakePluginReq({ body }), 1024)).toBeNull();
  });
});
