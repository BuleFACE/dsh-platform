/**
 * B29-I23 单测：预设三件套（契约 §3.2-B2）。
 *
 * 重点：① digest 由服务端规范化算（键序不同 → 同 digest）；② publish 重复 → 409 PRESET_STATE_CONFLICT；
 * ③ 列表分页 cursor 与仓储排序一致（不跳不重）；④ 出参时间毫秒 ISO（仓储给 `Date.toString()`）。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  PRESET_DEFAULT_LIMIT,
  PRESET_MAX_LIMIT,
  PresetController,
  type PresetControllerOptions,
  type PresetHttpRequest,
  canonicalJson,
  createPresetNodeHandler,
  decodePresetCursor,
  encodePresetCursor,
  matchPresetRoute,
  parsePresetCreateBody,
  parsePresetListQuery,
  presetDigest,
  staticPresetTokenAuth,
  toPresetView,
} from './preset.controller.js';
import { PresetNameConflictError, type Preset } from './preset.repository.js';

const TOKEN = 'v1-preset-token';
const ORG = 'org-a';
const CREATED = new Date('2026-12-04T09:30:00.000Z');

function row(over: Partial<Preset> = {}): Preset {
  return {
    presetId: 'ps_01J9',
    name: '晨会管家',
    orgId: ORG,
    version: 1,
    manifest: { systemPrompt: '你是管家', mcp: [] },
    status: 'draft',
    publishedAt: null,
    createdAt: CREATED.toString(),
    updatedAt: CREATED.toString(),
    ...over,
  };
}

function makeController(
  options: {
    preset?: Preset | null;
    presets?: Preset[];
    onCreate?: () => Preset;
    onPublish?: () => Preset;
    onUpdate?: (manifest: Record<string, unknown>) => Preset;
    onArchive?: () => Preset;
    scopes?: string[];
    subjectOrgId?: string | null;
    typ?: 'user' | 'service' | 'agent';
    token?: string;
  } = {},
) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const updated: unknown[] = [];
  const deleted: string[] = [];
  const archived: string[] = [];
  const scopes = options.scopes ?? ['preset:read', 'preset:write'];
  const deps: PresetControllerOptions = {
    auth: staticPresetTokenAuth({
      token: options.token ?? TOKEN,
      subject: {
        uid: 'u-1234',
        ...(options.subjectOrgId === null ? {} : { orgId: options.subjectOrgId ?? ORG }),
        scopes,
        typ: options.typ ?? 'user',
      },
    }),
    repository: {
      async create(input) {
        created.push(input);
        if (options.onCreate) return options.onCreate();
        return row({ orgId: input.orgId ?? null, name: input.name, manifest: input.manifest });
      },
      async get(presetId) {
        calls.push(`get:${presetId}`);
        return options.preset === undefined ? row({ presetId }) : options.preset;
      },
      async listByOrg(orgId, opts) {
        calls.push(`list:${orgId}:${String(opts?.includeDraft ?? false)}`);
        return options.presets ?? [];
      },
      async publish(presetId) {
        calls.push(`publish:${presetId}`);
        if (options.onPublish) return options.onPublish();
        return row({ presetId, status: 'published', version: 2, publishedAt: CREATED.toString() });
      },
      async updateManifest(presetId, manifest) {
        calls.push(`update:${presetId}`);
        updated.push(manifest);
        if (options.onUpdate) return options.onUpdate(manifest);
        return row({ presetId, manifest });
      },
      async deleteDraft(presetId) {
        calls.push(`delete:${presetId}`);
        deleted.push(presetId);
      },
      async archive(presetId) {
        calls.push(`archive:${presetId}`);
        archived.push(presetId);
        if (options.onArchive) return options.onArchive();
        return row({ presetId, status: 'archived', version: 2, publishedAt: CREATED.toString() });
      },
    },
    onError: (error, context) => calls.push(`err:${context.phase}:${error.message}`),
  };
  return { controller: new PresetController(deps), calls, created, updated, deleted, archived };
}

function req(over: Partial<PresetHttpRequest> = {}): PresetHttpRequest {
  return { method: 'GET', path: '/v1/presets', headers: { authorization: `Bearer ${TOKEN}` }, ...over };
}

describe('canonicalJson / presetDigest', () => {
  it('键序不同 → 同一 digest（客户端不得自己算，服务端规范化）', () => {
    const a = presetDigest({ b: 1, a: { d: [2, 3], c: 'x' } });
    const b = presetDigest({ a: { c: 'x', d: [2, 3] }, b: 1 });
    expect(a).toBe(b);
    expect(a.startsWith('sha256:')).toBe(true);
    expect(a).toHaveLength('sha256:'.length + 64);
    expect(canonicalJson([1, { z: null, a: undefined }])).toBe('[1,{"z":null}]');
  });

  it('内容变了 digest 必变', () => {
    expect(presetDigest({ a: 1 })).not.toBe(presetDigest({ a: 2 }));
    expect(presetDigest({ a: 1 })).not.toBe(presetDigest({ a: '1' }));
  });
});

describe('matchPresetRoute', () => {
  it('四种形状；别的一律 null', () => {
    expect(matchPresetRoute('/v1/presets')).toEqual({ kind: 'collection' });
    expect(matchPresetRoute('/v1/presets/?orgId=a')).toEqual({ kind: 'collection' });
    expect(matchPresetRoute('/v1/presets/ps_1')).toEqual({ kind: 'item', presetId: 'ps_1' });
    expect(matchPresetRoute('/v1/presets/ps_1/publish')).toEqual({ kind: 'publish', presetId: 'ps_1' });
    expect(matchPresetRoute('/v1/presets/ps_1/archive')).toEqual({ kind: 'archive', presetId: 'ps_1' });
    expect(matchPresetRoute('/v1/presets/ps_1/other')).toBeNull();
    expect(matchPresetRoute('/v1/presets/a/b/publish')).toBeNull();
    expect(matchPresetRoute('/v1/tasks')).toBeNull();
  });
});

describe('parsePresetListQuery', () => {
  it('默认 limit=50；超界截到 200；非数字才 INVALID_LIMIT', () => {
    const ok = parsePresetListQuery('orgId=org-a');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.query.limit).toBe(PRESET_DEFAULT_LIMIT);
      expect(ok.query.status).toBeUndefined();
      expect(ok.query.cursor).toBeNull();
    }
    const big = parsePresetListQuery('orgId=org-a&limit=9999');
    expect(big.ok).toBe(true);
    if (big.ok) expect(big.query.limit).toBe(PRESET_MAX_LIMIT);
    const bad = parsePresetListQuery('orgId=org-a&limit=abc');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_LIMIT');
  });

  it('orgId 必填；status 只认两值', () => {
    expect(parsePresetListQuery('').ok).toBe(false);
    expect(parsePresetListQuery('orgId=org.a').ok).toBe(false);
    expect(parsePresetListQuery('orgId=org-a&status=live').ok).toBe(false);
    const draft = parsePresetListQuery('orgId=org-a&status=draft');
    expect(draft.ok && draft.query.status).toBe('draft');
  });
});

describe('parsePresetCreateBody', () => {
  it('name 必填/≤64；manifest 必须是对象；orgId 可 null', () => {
    expect(parsePresetCreateBody(JSON.stringify({ name: 'x' })).ok).toBe(true);
    expect(parsePresetCreateBody(JSON.stringify({ name: '' })).ok).toBe(false);
    expect(parsePresetCreateBody(JSON.stringify({ name: 'x'.repeat(65) })).ok).toBe(false);
    expect(parsePresetCreateBody(JSON.stringify({ name: 'x', manifest: [] })).ok).toBe(false);
    const parsed = parsePresetCreateBody(JSON.stringify({ name: ' x ', orgId: null, manifest: { a: 1 } }));
    expect(parsed.ok && parsed.body.name).toBe('x');
    expect(parsed.ok && parsed.body.orgId).toBeNull();
  });
});

describe('cursor', () => {
  it('编码/解码往返；坏 cursor 返回 null', () => {
    const cursor = encodePresetCursor(row());
    expect(decodePresetCursor(cursor)).toEqual({ name: '晨会管家', presetId: 'ps_01J9' });
    expect(decodePresetCursor('不是cursor')).toBeNull();
    expect(decodePresetCursor(Buffer.from('没有分隔符', 'utf8').toString('base64url'))).toBeNull();
  });
});

describe('toPresetView', () => {
  it('列表项不带 manifest；单条带；时间 ISO；digest 现算', () => {
    const presets = toPresetView(row());
    expect('manifest' in presets).toBe(false);
    expect(presets.createdAt).toBe('2026-12-04T09:30:00.000Z');
    expect(presets.publishedAt).toBeNull();
    const single = toPresetView(row(), { includeManifest: true });
    expect(single.manifest).toEqual({ systemPrompt: '你是管家', mcp: [] });
    expect(JSON.stringify(single)).not.toContain('GMT');
  });
});

describe('PresetController · create', () => {
  it('201 + 契约字段（presetId/name/version/status/digest/createdAt）', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: '晨会管家', orgId: ORG, manifest: { a: 1 } }) }),
    );
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['createdAt', 'digest', 'name', 'presetId', 'status', 'version'].sort());
    expect(body.status).toBe('draft');
    expect(body.version).toBe(1);
    expect(String(body.digest)).toBe(presetDigest({ a: 1 }));
  });

  it('同名冲突 → 409 CONFLICT（不是 500）', async () => {
    const { controller } = makeController({
      onCreate: () => {
        throw new PresetNameConflictError('晨会管家', ORG);
      },
    });
    const res = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: '晨会管家' }) }));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('CONFLICT');
  });

  it('跨 org 建预设 → 403；用户建平台通用（orgId=null 且无绑定组织）→ 403', async () => {
    const cross = makeController();
    const res = await cross.controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: 'org-b' }) }),
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');

    // 用户令牌没绑组织 + 不传 orgId → 不能建"全组织可见"的预设
    const asUser = makeController({ subjectOrgId: null, typ: 'user' });
    const res2 = await asUser.controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: null }) }),
    );
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('FORBIDDEN');

    // 服务主体可以
    const asService = makeController({ subjectOrgId: null, typ: 'service' });
    const res3 = await asService.controller.handleHttp(
      req({ method: 'POST', body: JSON.stringify({ name: 'x', orgId: null }) }),
    );
    expect(res3.status).toBe(201);
  });

  it('用户漏传 orgId → 落到令牌绑定的组织（不静默广播成平台通用）', async () => {
    const { controller, created } = makeController();
    const res = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(res.status).toBe(201);
    expect((created[0] as { orgId: string | null }).orgId).toBe(ORG);
  });

  it('缺 preset:write → 403 TOKEN_SCOPE_MISMATCH；缺令牌 → 401', async () => {
    const readOnly = makeController({ scopes: ['preset:read'] });
    const res = await readOnly.controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');

    const anon = makeController();
    expect((await anon.controller.handleHttp(req({ method: 'POST', body: '{}', headers: {} }))).status).toBe(401);
  });

  it('库错 → 503，不回显细节', async () => {
    const { controller } = makeController({
      onCreate: () => {
        throw new Error('relation "preset" does not exist');
      },
    });
    const res = await controller.handleHttp(req({ method: 'POST', body: JSON.stringify({ name: 'x' }) }));
    expect(res.status).toBe(503);
    expect(res.body).not.toContain('relation');
  });
});

describe('PresetController · publish', () => {
  it('draft → 200 published（version 取仓储真值、publishedAt ISO）', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/publish' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body).toEqual({
      presetId: 'ps_01J9',
      version: 2,
      status: 'published',
      digest: presetDigest({ systemPrompt: '你是管家', mcp: [] }),
      publishedAt: '2026-12-04T09:30:00.000Z',
    });
  });

  it('已 published 再 publish → 409 PRESET_STATE_CONFLICT（不打库）', async () => {
    const { controller, calls } = makeController({ preset: row({ status: 'published', version: 2 }) });
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/publish' }));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('PRESET_STATE_CONFLICT');
    expect(calls.filter((c) => c.startsWith('publish:'))).toHaveLength(0);
  });

  it('不存在 → 404 PRESET_NOT_FOUND；跨 org → 403', async () => {
    const missing = makeController({ preset: null });
    expect((await missing.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_x/publish' }))).status).toBe(404);

    const cross = makeController({ preset: row({ orgId: 'org-b' }) });
    const res = await cross.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/publish' }));
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
  });

  it('并发冲突 → 409 PRESET_STATE_CONFLICT（不是 500）', async () => {
    const { controller } = makeController({
      onPublish: () => {
        throw new Error('preset.publish 并发冲突：ps_01J9 状态已被改写');
      },
    });
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/publish' }));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('PRESET_STATE_CONFLICT');
  });
});

describe('PresetController · get / list', () => {
  it('单条：带 manifest 原文；draft 对服务主体不可见', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { manifest: unknown }).manifest).toEqual({
      systemPrompt: '你是管家',
      mcp: [],
    });

    const asService = makeController({ typ: 'service', subjectOrgId: null });
    const res2 = await asService.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res2.status).toBe(404);
  });

  it('[I31] 同组织 service 读 draft → 200 回 manifest；跨组织 service 读 draft → 403 ORG_MISMATCH', async () => {
    const sameOrg = makeController({ typ: 'service', preset: row() });
    const res = await sameOrg.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { status: string; manifest: unknown };
    expect(body.status).toBe('draft');
    expect(body.manifest).toEqual({ systemPrompt: '你是管家', mcp: [] });

    const crossOrg = makeController({ typ: 'service', preset: row({ orgId: 'org-b' }) });
    const res2 = await crossOrg.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('ORG_MISMATCH');
  });

  it('[I31] 无 preset:read scope 的 service → 403 TOKEN_SCOPE_MISMATCH；未绑 orgId / 平台通用 draft 仍 fail-closed 404', async () => {
    const noScope = makeController({ typ: 'service', scopes: ['preset:write'], preset: row() });
    const res = await noScope.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');

    // service 未绑 orgId（undefined）→ 不兜底放行
    const unbound = makeController({ typ: 'service', subjectOrgId: null, preset: row() });
    const res2 = await unbound.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res2.status).toBe(404);
    expect(JSON.parse(res2.body).error.code).toBe('PRESET_NOT_FOUND');

    // 平台通用 draft（orgId=null）对绑组织的 service 也不放行
    const globalDraft = makeController({ typ: 'service', preset: row({ orgId: null }) });
    const res3 = await globalDraft.controller.handleHttp(req({ path: '/v1/presets/ps_01J9' }));
    expect(res3.status).toBe(404);
    expect(JSON.parse(res3.body).error.code).toBe('PRESET_NOT_FOUND');
  });

  it('[I31] 同组织 service ?status=draft 列本 org draft；跨组织 service 列表 → 403 ORG_MISMATCH', async () => {
    const presets = [
      row({ presetId: 'ps_1', name: 'a', status: 'published', publishedAt: CREATED.toString() }),
      row({ presetId: 'ps_2', name: 'b', status: 'draft' }),
    ];
    const sameOrg = makeController({ typ: 'service', presets });
    const res = await sameOrg.controller.handleHttp(req({ path: '/v1/presets?orgId=org-a&status=draft' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { items: Array<{ presetId: string }> };
    expect(body.items.map((item) => item.presetId)).toEqual(['ps_2']);
    expect(sameOrg.calls).toContain('list:org-a:true');

    const crossOrg = makeController({ typ: 'service', presets });
    const res2 = await crossOrg.controller.handleHttp(req({ path: '/v1/presets?orgId=org-b&status=draft' }));
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('ORG_MISMATCH');
  });

  it('列表：默认只看 published；status=draft 才 includeDraft', async () => {
    const presets = [
      row({ presetId: 'ps_1', name: 'a', status: 'published', publishedAt: CREATED.toString() }),
      row({ presetId: 'ps_2', name: 'b', status: 'draft' }),
    ];
    const { controller, calls } = makeController({ presets });
    const res = await controller.handleHttp(req({ path: '/v1/presets?orgId=org-a' }));
    const body = JSON.parse(res.body) as { items: Array<{ presetId: string }>; hasMore: boolean };
    expect(body.items.map((item) => item.presetId)).toEqual(['ps_1']);
    expect(body.hasMore).toBe(false);
    expect(calls).toContain('list:org-a:false');

    const drafts = makeController({ presets });
    const res2 = await drafts.controller.handleHttp(req({ path: '/v1/presets?orgId=org-a&status=draft' }));
    expect((JSON.parse(res2.body) as { items: unknown[] }).items).toHaveLength(1);
    expect(drafts.calls).toContain('list:org-a:true');
  });

  it('分页：limit=2 走两页，cursor 不跳不重', async () => {
    const presets = ['a', 'b', 'c', 'd', 'e'].map((name, index) =>
      row({ presetId: `ps_${String(index)}`, name, status: 'published', publishedAt: CREATED.toString() }),
    );
    const { controller } = makeController({ presets });
    const first = JSON.parse(
      (await controller.handleHttp(req({ path: '/v1/presets?orgId=org-a&limit=2' }))).body,
    ) as { items: Array<{ name: string }>; nextCursor: string; hasMore: boolean };
    expect(first.items.map((item) => item.name)).toEqual(['a', 'b']);
    expect(first.hasMore).toBe(true);

    const second = JSON.parse(
      (
        await controller.handleHttp(
          req({ path: `/v1/presets?orgId=org-a&limit=2&cursor=${encodeURIComponent(first.nextCursor)}` }),
        )
      ).body,
    ) as { items: Array<{ name: string }>; hasMore: boolean };
    expect(second.items.map((item) => item.name)).toEqual(['c', 'd']);

    const third = JSON.parse(
      (
        await controller.handleHttp(
          req({ path: `/v1/presets?orgId=org-a&limit=2&cursor=${encodeURIComponent(encodePresetCursor(presets[3] as Preset))}` }),
        )
      ).body,
    ) as { items: Array<{ name: string }>; hasMore: boolean };
    expect(third.items.map((item) => item.name)).toEqual(['e']);
    expect(third.hasMore).toBe(false);
  });

  it('cursor 指向已删条目 → 从它应在的位置之后继续（不报错）', async () => {
    const presets = ['a', 'c'].map((name, index) => row({ presetId: `ps_${String(index)}`, name, status: 'published', publishedAt: CREATED.toString() }));
    const { controller } = makeController({ presets });
    const ghost = Buffer.from('b\u001fps_9', 'utf8').toString('base64url');
    const res = await controller.handleHttp(req({ path: `/v1/presets?orgId=org-a&cursor=${encodeURIComponent(ghost)}` }));
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { items: Array<{ name: string }> }).items.map((item) => item.name)).toEqual(['c']);
  });

  it('跨 org 列表 → 403；坏 cursor → 400', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ path: '/v1/presets?orgId=org-b' }));
    expect(res.status).toBe(403);
    const bad = await controller.handleHttp(req({ path: '/v1/presets?orgId=org-a&cursor=!!!' }));
    expect(bad.status).toBe(400);
  });

  it('别的 method → 404（无 405 码）', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ method: 'DELETE' }))).status).toBe(404);
    expect((await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_1' }))).status).toBe(404);
  });
});

describe('PresetController · PUT /v1/presets/:id（I16）', () => {
  const draft = row({
    presetId: 'ps_01J9',
    manifest: { systemPrompt: '你是管家', plugins: [] },
  });

  it('draft 全量回写 manifest → 200，GET 回读一致；${VAR} / ${credential:REF} 放行', async () => {
    const nextManifest = {
      systemPrompt: '你是改版管家',
      plugins: [
        { name: 'kb', package: '@dsh/plugin-kb', config: { apiKey: '${KB_API_KEY}', endpoint: 'https://kb.local' } },
        { name: 'mem', package: '@dsh/plugin-memory', config: { token: '${credential:mem-ref}' } },
      ],
    };
    const { controller, calls, updated } = makeController({
      preset: draft,
      onUpdate: (manifest) => row({ presetId: 'ps_01J9', manifest }),
    });
    const res = await controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_01J9', body: JSON.stringify({ manifest: nextManifest }) }),
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { manifest: Record<string, unknown>; status: string; version: number };
    expect(body.manifest).toEqual(nextManifest);
    expect(body.status).toBe('draft');
    expect(body.version).toBe(1);
    expect(updated).toEqual([nextManifest]);
    expect(calls).toContain('update:ps_01J9');
  });

  it('含明文 apiKey 的 manifest → 400 INVALID_ARGUMENT（reason=bad-plugin），不落库', async () => {
    const { controller, calls, updated } = makeController({ preset: draft });
    const res = await controller.handleHttp(
      req({
        method: 'PUT',
        path: '/v1/presets/ps_01J9',
        body: JSON.stringify({ manifest: { plugins: [{ name: 'kb', package: '@dsh/plugin-kb', config: { apiKey: 'sk-abc123' } }] } }),
      }),
    );
    expect(res.status).toBe(400);
    const err = JSON.parse(res.body).error as { code: string; details?: { reason: string } };
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.details?.reason).toBe('bad-plugin');
    expect(updated).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('update:'))).toHaveLength(0);
  });

  it('嵌套明文 secret → 400；plugins 非数组 → 400（bad-manifest）', async () => {
    const nested = makeController({ preset: draft });
    const r1 = await nested.controller.handleHttp(
      req({
        method: 'PUT',
        path: '/v1/presets/ps_01J9',
        body: JSON.stringify({ manifest: { plugins: [{ name: 'kb', package: 'p', config: { nested: { secret: 'plain' } } }] } }),
      }),
    );
    expect(r1.status).toBe(400);
    expect(JSON.parse(r1.body).error.details?.reason).toBe('bad-plugin');

    const notArray = makeController({ preset: draft });
    const r2 = await notArray.controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_01J9', body: JSON.stringify({ manifest: { plugins: 'x' } }) }),
    );
    expect(r2.status).toBe(400);
    expect(JSON.parse(r2.body).error.details?.reason).toBe('bad-manifest');
  });

  it('不存在 → 404 PRESET_NOT_FOUND；不打 update', async () => {
    const { controller, calls, updated } = makeController({ preset: null });
    const res = await controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_x', body: JSON.stringify({ manifest: { a: 1 } }) }),
    );
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('PRESET_NOT_FOUND');
    expect(updated).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('update:'))).toHaveLength(0);
  });

  it('published 预设 PUT → 409 PRESET_IMMUTABLE；拒绝后内容与版本号均未变', async () => {
    const published = row({ status: 'published', version: 2, publishedAt: CREATED.toString(), manifest: { systemPrompt: '线上版' } });
    const { controller, calls, updated } = makeController({ preset: published });
    const res = await controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_01J9', body: JSON.stringify({ manifest: { systemPrompt: '想改线上' } }) }),
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('PRESET_IMMUTABLE');
    expect(updated).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('update:'))).toHaveLength(0);
    // 仓储里那条仍是 published / version 2 / 原 manifest（fake 未被改写）
    expect(published.status).toBe('published');
    expect(published.version).toBe(2);
    expect(published.manifest).toEqual({ systemPrompt: '线上版' });
  });

  it('跨 org → 403；缺 preset:write → 403', async () => {
    const cross = makeController({ preset: row({ orgId: 'org-b' }) });
    const res = await cross.controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_01J9', body: JSON.stringify({ manifest: { a: 1 } }) }),
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');

    const readOnly = makeController({ scopes: ['preset:read'] });
    const res2 = await readOnly.controller.handleHttp(
      req({ method: 'PUT', path: '/v1/presets/ps_01J9', body: JSON.stringify({ manifest: { a: 1 } }) }),
    );
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });
});

describe('PresetController · DELETE /v1/presets/:id（I11：仅草稿可删）', () => {
  it('draft → 204 空响应；仓储 deleteDraft 被调一次', async () => {
    const { controller, deleted } = makeController({ preset: row() });
    const res = await controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_01J9' }));
    expect(res.status).toBe(204);
    expect(res.body).toBe('');
    expect(deleted).toEqual(['ps_01J9']);
  });

  it('published / archived → 409 PRESET_STATE_CONFLICT；不发删除', async () => {
    const published = row({ status: 'published', version: 2, publishedAt: CREATED.toString() });
    const pub = makeController({ preset: published });
    const r1 = await pub.controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_01J9' }));
    expect(r1.status).toBe(409);
    expect(JSON.parse(r1.body).error.code).toBe('PRESET_STATE_CONFLICT');
    expect(pub.deleted).toHaveLength(0);

    const archived = row({ status: 'archived', version: 2, publishedAt: CREATED.toString() });
    const arc = makeController({ preset: archived });
    const r2 = await arc.controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_01J9' }));
    expect(r2.status).toBe(409);
    expect(arc.deleted).toHaveLength(0);
  });

  it('不存在 → 404；跨 org → 403；缺 preset:write → 403', async () => {
    const missing = makeController({ preset: null });
    expect((await missing.controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_x' }))).status).toBe(404);

    const cross = makeController({ preset: row({ orgId: 'org-b' }) });
    const res = await cross.controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_01J9' }));
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');

    const readOnly = makeController({ scopes: ['preset:read'] });
    const res2 = await readOnly.controller.handleHttp(req({ method: 'DELETE', path: '/v1/presets/ps_01J9' }));
    expect(res2.status).toBe(403);
    expect(JSON.parse(res2.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });
});

describe('PresetController · POST .../archive（I11：归档幂等）', () => {
  it('published → 200 archived；仓储 archive 被调', async () => {
    const published = row({ status: 'published', version: 2, publishedAt: CREATED.toString() });
    const { controller, archived } = makeController({ preset: published });
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/archive' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { status: string; version: number };
    expect(body.status).toBe('archived');
    expect(body.version).toBe(2);
    expect(archived).toEqual(['ps_01J9']);
  });

  it('已 archived 再调 → 200 幂等，状态/版本不变', async () => {
    const archivedRow = row({ status: 'archived', version: 2, publishedAt: CREATED.toString() });
    const { controller } = makeController({ preset: archivedRow, onArchive: () => archivedRow });
    const res = await controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/archive' }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { status: string; version: number };
    expect(body.status).toBe('archived');
    expect(body.version).toBe(2);
  });

  it('draft → 409；不存在 → 404；跨 org → 403；缺 preset:write → 403', async () => {
    const draft = makeController({ preset: row() });
    const r1 = await draft.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/archive' }));
    expect(r1.status).toBe(409);
    expect(JSON.parse(r1.body).error.code).toBe('PRESET_STATE_CONFLICT');

    const missing = makeController({ preset: null });
    expect((await missing.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_x/archive' }))).status).toBe(404);

    const cross = makeController({ preset: row({ orgId: 'org-b' }) });
    const r2 = await cross.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/archive' }));
    expect(r2.status).toBe(403);
    expect(JSON.parse(r2.body).error.code).toBe('ORG_MISMATCH');

    const readOnly = makeController({ scopes: ['preset:read'] });
    const r3 = await readOnly.controller.handleHttp(req({ method: 'POST', path: '/v1/presets/ps_01J9/archive' }));
    expect(r3.status).toBe(403);
    expect(JSON.parse(r3.body).error.code).toBe('TOKEN_SCOPE_MISMATCH');
  });
});

describe('createPresetNodeHandler（真 HTTP 一把）', () => {
  it('POST 建 → POST publish → GET 列表', async () => {
    const presets = [row({ status: 'published', publishedAt: CREATED.toString() })];
    const { controller } = makeController({ presets });
    const server = createServer(createPresetNodeHandler(controller));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const created = await fetch(`http://127.0.0.1:${String(port)}/v1/presets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ name: '晨会管家', orgId: ORG }),
      });
      expect(created.status).toBe(201);

      const published = await fetch(`http://127.0.0.1:${String(port)}/v1/presets/ps_01J9/publish`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(published.status).toBe(200);

      const list = await fetch(`http://127.0.0.1:${String(port)}/v1/presets?orgId=${ORG}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(list.status).toBe(200);
      expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
