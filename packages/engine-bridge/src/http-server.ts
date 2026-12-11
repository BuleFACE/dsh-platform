import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { BridgeConfig, TurnRequest } from './types.js';
import { BridgeHttpError, EngineRunner } from './runner.js';
import { PRESET_ID_RE, PresetChannel } from './preset.js';
import { parseEngineChannel } from './config.js';
import { BindError } from './mcp/bind-service.js';
import type { SessionBindRecord } from './mcp/bind.js';
import { RUNTIME_CATALOG_PATH, scanRuntimeCatalog } from './runtime-catalog.js';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 内部端点令牌常量时间校验；配置为空或缺头一律 fail-closed 401。 */
function assertInternalToken(req: http.IncomingMessage, config: BridgeConfig): void {
  const provided = typeof req.headers['x-internal-token'] === 'string' ? req.headers['x-internal-token'] : undefined;
  const expected = config.internalToken ?? '';
  let ok = false;
  if (expected && provided && !/\s/.test(provided)) {
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    ok = a.length === b.length && timingSafeEqual(a, b);
  }
  if (!ok) throw new BridgeHttpError(401, 'UNAUTHORIZED', '无效的内部令牌');
}

/** 业务路由统一鉴权：显式 insecure-local（仅 memory 开发模式）放行，其余一律校验 X-Internal-Token。 */
function assertBusinessAuth(req: http.IncomingMessage, config: BridgeConfig): void {
  if ((config.internalToken ?? '') === '' && config.allowInsecureLocal === true) return;
  assertInternalToken(req, config);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BridgeHttpError(413, 'BODY_TOO_LARGE', `请求体超过 ${limit} 字节`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', (err) => reject(err));
  });
}

async function parseJsonBody(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const raw = await readBody(req, limit);
  if (raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('body 必须是 JSON 对象');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new BridgeHttpError(400, 'INVALID_BODY', err instanceof Error ? err.message : 'JSON 解析失败');
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * L07 读取请求携带的组织 id（`X-Org-Id` 头；契约 v2 §九（二）组织一致性校验）。
 * 去两端空白；缺头/空串返回 undefined，走兼容窗口放行口径。
 */
function readOrgIdHeader(req: http.IncomingMessage): string | undefined {
  const provided = typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'] : undefined;
  if (provided === undefined) return undefined;
  const trimmed = provided.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * L07 执行类路由统一组织一致性校验：不符抛 `403 ORG_MISMATCH` 且不执行；
 * 缺请求头 / 会话未登记归属走兼容窗口放行并记告警，不 fail-closed 打断现网。
 */
function assertOrgAffiliation(req: http.IncomingMessage, runner: EngineRunner, sessionId: string): void {
  const requestOrgId = readOrgIdHeader(req);
  const outcome = runner.checkOrgAffiliation(sessionId, requestOrgId);
  if (outcome.status === 'deny') {
    throw new BridgeHttpError(403, 'ORG_MISMATCH', `会话 ${sessionId} 组织归属与请求 orgId 不符`);
  }
  if (outcome.reason === 'missing-request') {
    console.warn(`[bridge] 组织归属校验：请求未携带 X-Org-Id，兼容窗口放行 session=${sessionId}`);
  } else if (outcome.reason === 'missing-record') {
    console.warn(
      `[bridge] 组织归属校验：会话未登记组织归属，兼容窗口放行 session=${sessionId} requestOrg=${requestOrgId}`,
    );
  }
}

/**
 * 解析会话 `resume` 标志（B32-I07）：
 * - 布尔原样接受；字符串仅接受 `"true"` / `"false"`；省略按 false；
 * - 数字、对象、数组、`"yes"` 等其他形态一律 400 `INVALID_RESUME`，不静默降级。
 */
function parseResumeFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new BridgeHttpError(400, 'INVALID_RESUME', 'resume 必须是布尔值或字符串 "true"/"false"');
}

function bindView(record: SessionBindRecord): Record<string, unknown> {
  return {
    sessionId: record.sessionId,
    principal: record.principal,
    patchGeneration: record.patchGeneration,
    boundAt: record.boundAt,
    plugins: record.plugins,
  };
}

/** 预设通道启动状态每进程只留一行，避免测试期逐次建服务产生噪声。 */
let presetStartupLogged = false;

export function createServer(runner: EngineRunner, config: BridgeConfig): http.Server {
  // 薄驱动预设装载通道（19 批主线一）：缺省 dormant，仅在 DSH_PRESET_ENABLED 启用时触碰引擎。
  const presetChannel = new PresetChannel(config.preset, {
    channelMode: parseEngineChannel(process.env).mode,
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  });
  // turn 分叉判定交给通道（20 批主线）：不带预设的会话按主通道模式分叉——默认 SDK 常驻宿主，
  // DSH_LEGACY_HEADLESS=1 回退 headless one-shot，行为逐字不变。
  runner.attachPresetChannel(presetChannel);
  if (!presetStartupLogged) {
    presetStartupLogged = true;
    presetChannel.logStartupState();
  }
  const server = http.createServer((req, res) => {
    void handle(req, res, runner, config, presetChannel).catch((err: unknown) => {
      if (err instanceof BridgeHttpError) {
        sendError(res, err.status, err.code, err.message);
      } else {
        console.error('[bridge] 未处理错误:', err);
        sendError(res, 500, 'INTERNAL', err instanceof Error ? err.message : String(err));
      }
    });
  });
  return server;
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  runner: EngineRunner,
  config: BridgeConfig,
  presetChannel: PresetChannel,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true, engine: 'dsh', version: runner.version });
    return;
  }

  // 控制面统一边界：healthz 之外所有 /v1 业务路由都要求内部令牌；
  // 只有显式 insecure-local（且启动期已确认 loopback + memory）才跳过。
  if (path.startsWith('/v1/')) assertBusinessAuth(req, config);

  // B32-I12：运行时插件只读清单。控制面拿它判「可用 / 未内置」（未内置不许进预设）。
  // 与其它 /v1 业务路由共用同一条内部令牌边界（见上一条 assertBusinessAuth）；只读，不落盘、不装包。
  // 响应体是 JSON **数组**（可空）；扫不动时数组为空并由 `X-DSH-Runtime-Catalog-Scanned: false` 标明，
  // 控制面据此把判定降级为「全部未内置」，不许把空数组当全部可用。
  if (path === RUNTIME_CATALOG_PATH) {
    if (req.method !== 'GET') {
      throw new BridgeHttpError(405, 'METHOD_NOT_ALLOWED', '该路径仅支持 GET');
    }
    const runtimeDir = (config.preset?.runtimeDir ?? '').trim() || (process.env.DSH_RUNTIME_DIR ?? '');
    const scan = scanRuntimeCatalog({ runtimeDir });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-DSH-Runtime-Catalog-Scanned': scan.scanned ? 'true' : 'false',
    });
    res.end(JSON.stringify(scan.entries));
    return;
  }

  if (req.method === 'POST' && path === '/v1/sessions') {
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const sessionId = asString(body.sessionId);
    const cwd = asString(body.cwd);
    const env = body.env && typeof body.env === 'object' ? (body.env as Record<string, string>) : undefined;
    const agentPreset = asString(body.agentPreset);
    // L07 归属登记：取值顺序 `X-Org-Id` 头 → body `orgId` → body.metadata.orgId，头为准。
    const bodyMetadata =
      body.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : undefined;
    const orgId = readOrgIdHeader(req) ?? asString(body.orgId) ?? asString(bodyMetadata?.orgId);
    if (sessionId !== undefined && !SESSION_ID_RE.test(sessionId)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    // 预设 id 会进入薄驱动子进程 argv，先按白名单拦截（注入防线）；非法一律 400，不静默降级。
    if (agentPreset !== undefined && !PRESET_ID_RE.test(agentPreset)) {
      throw new BridgeHttpError(400, 'INVALID_PRESET_ID', 'agentPreset 含非法字符');
    }
    const resume = parseResumeFlag(body.resume);
    const record = runner.openSession({ sessionId, cwd, env, agentPreset, resume, orgId });
    // 通道休眠时响应体与既有契约完全一致；仅在通道启用时回带装载结果（mounted/dormant/unwired/failed）。
    if (agentPreset !== undefined && presetChannel.enabled) {
      // 续接与否**不取 record.resumed**：runner 的 resumed 只表示「客户端带了已知 id」，
      // 不等于引擎侧已有持久化会话；误用会让新会话走 agents.resume 而报 session not found（19 批 live 探针实测）。
      // 由调用方显式声明，缺省按新建（agents.create）装载。
      const presetResume = body.agentPresetResume === true || body.agentPresetResume === 'true';
      const outcome = await presetChannel.ensure({
        sessionId: record.sessionId,
        presetId: agentPreset,
        resume: presetResume,
        cwd: record.cwd,
      });
      const payload: Record<string, unknown> = { sessionId: record.sessionId, cwd: record.cwd, agentPreset: outcome };
      // 仅显式带 resume 才追加 resumed/eventCount；不带 resume 时响应体与现网逐字一致。
      if (resume) {
        const events = await runner.replayEvents(record.sessionId);
        payload.resumed = resume;
        payload.eventCount = events.length;
      }
      sendJson(res, 200, payload);
      return;
    }
    const payload: Record<string, unknown> = { sessionId: record.sessionId, cwd: record.cwd };
    if (resume) {
      const events = await runner.replayEvents(record.sessionId);
      payload.resumed = resume;
      payload.eventCount = events.length;
    }
    sendJson(res, 200, payload);
    return;
  }

  const bindMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)\/bind$/);
  if (bindMatch) {
    const sid = bindMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    if (!runner.mcp) {
      throw new BridgeHttpError(501, 'MCP_DISABLED', '桥未启用 MCP 绑定链（DSH_MCP_HMAC_SECRET 未配置）');
    }

    if (req.method === 'GET') {
      const record = runner.getBindRecord(sid);
      if (!record) {
        throw new BridgeHttpError(404, 'SESSION_NOT_FOUND', `会话不存在或未绑定: ${sid}`);
      }
      sendJson(res, 200, bindView(record));
      return;
    }

    if (req.method === 'POST') {
      const body = await parseJsonBody(req, config.maxBodyBytes);
      const principal = asString(body.principal) ?? '';
      const entries = Array.isArray(body.entries) ? body.entries : [];
      try {
        const record = runner.mcp.service.bind(sid, principal, entries);
        sendJson(res, 200, bindView(record));
      } catch (err) {
        if (err instanceof BindError) {
          throw new BridgeHttpError(err.status, err.code, err.message);
        }
        throw err;
      }
      return;
    }

    throw new BridgeHttpError(405, 'METHOD_NOT_ALLOWED', '该路径仅支持 GET / POST');
  }

  const turnMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)\/turns$/);
  if (req.method === 'POST' && turnMatch) {
    const sid = turnMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    // L07 组织一致性校验：不符直接 403 ORG_MISMATCH，不进入执行链（不起子进程、不占在途锁）。
    assertOrgAffiliation(req, runner, sid);
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const turn = body as TurnRequest;
    if (typeof turn.input !== 'string' || turn.input.trim() === '') {
      throw new BridgeHttpError(400, 'MISSING_INPUT', 'turn.input 为必填非空字符串');
    }

    // BLK-9：同 session 在途 turn 未结束 → 409 SESSION_BUSY，不起第二个子进程
    if (runner.hasActiveTurn(sid)) {
      throw new BridgeHttpError(409, 'SESSION_BUSY', `会话 ${sid} 已有在途 turn，拒绝并发第二轮`);
    }

    const record = runner.getSession(sid) ?? runner.openSession({ sessionId: sid });

    let finished = false;
    const sink = {
      writeLine: (line: string) => {
        if (!finished && !res.writableEnded) res.write(`${line}\n`);
      },
      endWithError: (event: { type: string; code: string; message: string; stderr?: string }) => {
        if (finished) return;
        finished = true;
        if (!res.writableEnded) {
          res.write(`${JSON.stringify(event)}\n`);
          res.end();
        }
      },
      end: () => {
        if (finished) return;
        finished = true;
        if (!res.writableEnded) res.end();
      },
    };

    const handle = runner.startTurn(sid, turn.input, sink);
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'X-DSH-Run-Id': handle.runId,
      'X-DSH-Turn-Id': handle.turnId,
    });
    sink.writeLine(
      JSON.stringify({
        type: 'bridge.session',
        sessionId: record.sessionId,
        cwd: record.cwd,
        runId: handle.runId,
        turnId: handle.turnId,
      }),
    );

    // BLK-3：HTTP 断连只分离 sink，run 继续执行；只有显式 cancel 才终止子进程。
    const detach = () => {
      if (finished || res.writableEnded) return;
      finished = true;
      runner.detachHttp(handle.runId);
    };
    res.on('close', detach);
    res.on('error', detach);
    return;
  }

  const cancelMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)\/cancel$/);
  if (cancelMatch) {
    if (req.method !== 'POST') {
      throw new BridgeHttpError(405, 'METHOD_NOT_ALLOWED', '该路径仅支持 POST');
    }
    const sid = cancelMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    // L07 组织一致性校验：不符直接 403 ORG_MISMATCH，不触达在途 run。
    assertOrgAffiliation(req, runner, sid);
    const result = await runner.cancelSession(sid);
    sendJson(res, 202, { sessionId: sid, ...result });
    return;
  }

  const eventsMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)\/events$/);
  if (eventsMatch) {
    if (req.method !== 'GET') {
      throw new BridgeHttpError(405, 'METHOD_NOT_ALLOWED', '该路径仅支持 GET');
    }
    // 回放与其他业务路由共用统一 X-Internal-Token 边界（见入口 assertBusinessAuth）。
    const sid = eventsMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    const rawAfter = url.searchParams.get('afterSequence');
    let afterSequence = -1;
    if (rawAfter !== null) {
      const parsed = Number(rawAfter);
      if (!Number.isSafeInteger(parsed) || parsed < -1) {
        throw new BridgeHttpError(
          400,
          'INVALID_AFTER_SEQUENCE',
          'afterSequence 必须为大于等于 -1 的安全整数',
        );
      }
      afterSequence = parsed;
    }
    const events = await runner.replayEvents(sid, afterSequence);
    const format = (url.searchParams.get('format') ?? '').toLowerCase();
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const ndjson = format === 'ndjson' || (format === '' && accept.includes('application/x-ndjson'));
    if (ndjson) {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      for (const event of events) res.write(`${JSON.stringify(event)}\n`);
      res.end();
    } else {
      sendJson(res, 200, { sessionId: sid, afterSequence, events });
    }
    return;
  }

  const deleteMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const sid = deleteMatch[1] as string;
    // L07 组织一致性校验：不符直接 403 ORG_MISMATCH，不收尾在途 run。
    assertOrgAffiliation(req, runner, sid);
    if (!runner.getSession(sid)) {
      // 未知会话：404 NOT_FOUND；适配器侧按幂等放行，重复关闭可据此观测桥内已清空
      throw new BridgeHttpError(404, 'NOT_FOUND', `桥会话不存在: ${sid}`);
    }
    // purge=1 显式清理会话目录；缺省 close 只杀进程、移登记，目录保留供多轮/续接复用。
    // 等待进程退出与目录删除完成：purge 失败上抛 500 PURGE_FAILED，不得回 204 假成功。
    const purge = url.searchParams.get('purge') === '1';
    await runner.closeSession(sid, purge);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'POST' && /^\/v1\/sessions\/[^/]+$/.test(path)) {
    throw new BridgeHttpError(405, 'METHOD_NOT_ALLOWED', '该路径仅支持 DELETE');
  }

  // ---- 内部存档动作（不进对外契约；鉴权由部署层网络策略约束，段 2 接平台内部 token） ----

  const restoreMatch = path.match(/^\/internal\/sessions\/([A-Za-z0-9._-]+)\/restore$/);
  if (req.method === 'POST' && restoreMatch) {
    assertInternalToken(req, config);
    const sid = restoreMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const generation = body.generation === undefined ? undefined : Number(body.generation);
    if (generation !== undefined && (!Number.isInteger(generation) || generation < 1)) {
      throw new BridgeHttpError(400, 'INVALID_GENERATION', 'generation 必须为正整数');
    }
    const result = await runner.restoreSession(sid, generation);
    sendJson(res, 200, { sessionId: sid, ...result });
    return;
  }

  const statusMatch = path.match(/^\/internal\/sessions\/([A-Za-z0-9._-]+)\/archive-status$/);
  if (req.method === 'GET' && statusMatch) {
    assertInternalToken(req, config);
    const sid = statusMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    sendJson(res, 200, { sessionId: sid, status: runner.getArchiveStatus(sid) });
    return;
  }

  // ---- MCP 探针助手（段 1 自测/真机证据用；真实签发在平台侧，§7.4） ----

  const mainTokenMatch = path.match(/^\/internal\/mcp\/main-tokens$/);
  if (req.method === 'POST' && mainTokenMatch) {
    assertInternalToken(req, config);
    if (!runner.mcp) throw new BridgeHttpError(501, 'MCP_DISABLED', '桥未启用 MCP 绑定链');
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const userId = asString(body.userId);
    if (!userId || userId.trim() === '') {
      throw new BridgeHttpError(400, 'INVALID_USER_ID', 'userId 为必填非空字符串');
    }
    sendJson(res, 200, runner.mcp.main.issue(userId));
    return;
  }

  const derivedTokenMatch = path.match(/^\/internal\/mcp\/derived-tokens$/);
  if (req.method === 'POST' && derivedTokenMatch) {
    assertInternalToken(req, config);
    if (!runner.mcp) throw new BridgeHttpError(501, 'MCP_DISABLED', '桥未启用 MCP 绑定链');
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const allowedTools = Array.isArray(body.allowedTools) ? (body.allowedTools as string[]) : [];
    const ttlMs = body.ttlMs === undefined ? config.mcp!.derivedTokenTtlMs : Number(body.ttlMs);
    try {
      const issued = runner.mcp.derived.issue({
        mainTokenId: asString(body.mainTokenId) ?? '',
        userId: asString(body.userId) ?? '',
        pluginId: asString(body.pluginId) ?? '',
        sessionId: asString(body.sessionId) ?? '',
        server: asString(body.server) ?? '',
        allowedTools,
        ttlMs,
      });
      sendJson(res, 200, issued);
    } catch (err) {
      throw new BridgeHttpError(400, 'INVALID_TOKEN_INPUT', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  const signMatch = path.match(/^\/internal\/mcp\/fragment\/sign$/);
  if (req.method === 'POST' && signMatch) {
    assertInternalToken(req, config);
    if (!runner.mcp) throw new BridgeHttpError(501, 'MCP_DISABLED', '桥未启用 MCP 绑定链');
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const pluginId = asString(body.pluginId);
    const fragment = body.fragment && typeof body.fragment === 'object' ? body.fragment : undefined;
    if (!pluginId || !fragment) {
      throw new BridgeHttpError(400, 'INVALID_FRAGMENT', 'pluginId 与 fragment 为必填');
    }
    sendJson(res, 200, runner.mcp.signFragment(pluginId, fragment as never));
    return;
  }

  sendError(res, 404, 'NOT_FOUND', `路径不存在: ${path}`);
}

