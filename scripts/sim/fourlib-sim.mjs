/**
 * 四库本地仿真服务（v1 契约）。
 *
 * 启动：node scripts/sim/fourlib-sim.mjs
 * 端口：FOURLIB_SIM_PORT（默认 4310）
 * token：FOURLIB_SIM_TOKEN（默认 sim-token）
 *
 * 故障注入（用于适配器五类用例，不需要外部依赖）：
 * - 错误 token → 401
 * - `?fail=500` 或 `X-Sim-Fail: 500` → 500
 * - `X-Sim-DelayMs: 4000` → 延迟响应（配合适配器 timeoutMs 制造超时）
 * - `X-Sim-Schema: missing` → items 缺关键字段（适配器应抛 SCHEMA_INVALID）
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.FOURLIB_SIM_PORT ?? 4310);
const TOKEN = process.env.FOURLIB_SIM_TOKEN ?? 'sim-token';
const memory = new Map();
const stats = { knowledge: 0, rule: 0, param: 0, memoryAdd: 0, memoryRecall: 0 };

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function errorBody(requestId, code, message, retryable = false) {
  return { requestId, error: { code, message, retryable, details: {} } };
}

function resource(type, scope, scopeId, key, value, label) {
  const now = '2026-11-23T10:00:00.000Z';
  return { resourceType: type, scope, scopeId, key, value, label, payload: {}, createdAt: now, updatedAt: now };
}

function entry(type, scope, scopeId, key, value, label) {
  const r = resource(type, scope, scopeId, key, value, label);
  return { key, status: 'unique', layers: [{ scope, resource: r }], active: r };
}

function seedEntries(type, ctx) {
  const items = [
    entry(type, 'platform', null, `${type}-platform`, `${type} 平台默认值`, `${type} 平台`),
  ];
  if (ctx.userId) items.push(entry(type, 'user', ctx.userId, `${type}-user-${ctx.userId}`, `${type} 用户 ${ctx.userId}`, `${type} 用户`));
  if (ctx.assistantId) {
    items.push(entry(type, 'assistant', ctx.assistantId, `${type}-assistant-${ctx.assistantId}`, `${type} 助手 ${ctx.assistantId}`, `${type} 助手`));
  }
  if (ctx.projectId) {
    items.push(entry(type, 'project', ctx.projectId, `${type}-project-${ctx.projectId}`, `${type} 项目 ${ctx.projectId}`, `${type} 项目`));
  }
  return items;
}

function seedParams(ctx) {
  const items = [{ key: 'max_tokens', value: '2048', scope: 'platform', scopeId: null }];
  if (ctx.projectId) items.push({ key: 'max_tokens', value: '4096', scope: 'project', scopeId: ctx.projectId });
  if (ctx.userId) items.push({ key: 'locale', value: 'zh-CN', scope: 'user', scopeId: ctx.userId });
  return items;
}

function parseCtx(url) {
  return {
    userId: url.searchParams.get('userId') ?? undefined,
    assistantId: url.searchParams.get('assistantId') ?? undefined,
    projectId: url.searchParams.get('projectId') ?? undefined,
  };
}

function page(items, url) {
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? 100)));
  const offset = Math.max(0, Number(url.searchParams.get('pageToken') ?? 0));
  const slice = items.slice(offset, offset + limit);
  const next = offset + limit < items.length ? String(offset + limit) : null;
  return { items: slice, nextPageToken: next, total: items.length };
}

function schemaBreak(type, item) {
  if (type === 'param') return { key: item.key, value: undefined, scope: item.scope, scopeId: item.scopeId };
  if (!item || typeof item !== 'object') return item;
  return { ...item, active: { ...item.active, value: undefined } };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const requestId = String(req.headers['x-request-id'] ?? randomUUID());
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/healthz') {
    send(res, 200, { status: 'ok', requestId, tokenRequired: true });
    return;
  }
  if (url.pathname === '/stats') {
    send(res, 200, { requestId, ...stats });
    return;
  }

  const delay = Number(url.searchParams.get('delayMs') ?? req.headers['x-sim-delayms'] ?? 0);
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

  const auth = req.headers.authorization ?? '';
  if (auth !== `Bearer ${TOKEN}`) {
    send(res, 401, errorBody(requestId, 'UNAUTHORIZED', 'token 缺失或错误'));
    return;
  }

  const fail = url.searchParams.get('fail') ?? req.headers['x-sim-fail'];
  if (fail === '500' || fail === '503') {
    send(res, Number(fail), errorBody(requestId, 'UPSTREAM_ERROR', '仿真上游错误', true));
    return;
  }
  const breakSchema = url.searchParams.get('schema') === 'missing' || req.headers['x-sim-schema'] === 'missing';

  try {
    if (req.method === 'GET' && (url.pathname === '/v1/knowledge/entries' || url.pathname === '/v1/rule/entries')) {
      const type = url.pathname.includes('knowledge') ? 'knowledge' : 'rule';
      stats[type] += 1;
      const p = page(seedEntries(type, parseCtx(url)), url);
      if (breakSchema) p.items = p.items.map((item) => schemaBreak(type, item));
      send(res, 200, { requestId, ...p });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/param/resolve') {
      stats.param += 1;
      const p = page(seedParams(parseCtx(url)), url);
      if (breakSchema) p.items = p.items.map((item) => schemaBreak('param', item));
      send(res, 200, { requestId, ...p });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/memory/add') {
      stats.memoryAdd += 1;
      const body = await readBody(req);
      if (!body || !body.entry || typeof body.entry.key !== 'string' || typeof body.entry.value !== 'string') {
        send(res, 400, errorBody(requestId, 'BAD_REQUEST', 'entry.key/entry.value 必填'));
        return;
      }
      const id = body.idempotencyKey ?? String(req.headers['idempotency-key'] ?? '') ?? '';
      const dedupe = id ? memory.get(`idem:${id}`) : undefined;
      if (dedupe) {
        send(res, 200, { requestId, id: dedupe, status: 'committed' });
        return;
      }
      const memoryId = `mem-${memory.size + 1}`;
      memory.set(body.entry.key, {
        key: body.entry.key,
        value: body.entry.value,
        scope: 'user',
        scopeId: body.userId ?? 'sim-user',
        score: 1,
        source: 'mnemon',
      });
      if (id) memory.set(`idem:${id}`, memoryId);
      send(res, 201, { requestId, id: memoryId, status: 'committed' });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/memory/recall') {
      stats.memoryRecall += 1;
      const body = await readBody(req);
      const query = String(body?.query ?? '').toLowerCase();
      const limit = Math.max(1, Math.min(100, Number(body?.limit ?? 10)));
      const items = [...memory.values()]
        .filter((item) => typeof item === 'object' && item !== null && 'key' in item)
        .filter((item) => query === '' || item.key.toLowerCase().includes(query) || item.value.toLowerCase().includes(query))
        .slice(0, limit);
      send(res, 200, { requestId, items, nextPageToken: null });
      return;
    }

    send(res, 404, errorBody(requestId, 'NOT_FOUND', '未知仿真路由'));
  } catch (error) {
    send(res, 500, errorBody(requestId, 'UPSTREAM_ERROR', error instanceof Error ? error.message : String(error), false));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const actual = server.address();
  console.log(`FOULIB_SIM_READY ${JSON.stringify({ port: actual?.port ?? PORT, token: TOKEN })}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
