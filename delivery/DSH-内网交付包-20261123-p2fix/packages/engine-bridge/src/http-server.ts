import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { BridgeConfig, TurnRequest } from './types.js';
import { BridgeHttpError, EngineRunner } from './runner.js';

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

export function createServer(runner: EngineRunner, config: BridgeConfig): http.Server {
  const server = http.createServer((req, res) => {
    void handle(req, res, runner, config).catch((err: unknown) => {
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
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true, engine: 'dsh', version: runner.version });
    return;
  }

  if (req.method === 'POST' && path === '/v1/sessions') {
    const body = await parseJsonBody(req, config.maxBodyBytes);
    const sessionId = asString(body.sessionId);
    const cwd = asString(body.cwd);
    const env = body.env && typeof body.env === 'object' ? (body.env as Record<string, string>) : undefined;
    if (sessionId !== undefined && !SESSION_ID_RE.test(sessionId)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
    const record = runner.openSession({ sessionId, cwd, env });
    sendJson(res, 200, { sessionId: record.sessionId, cwd: record.cwd });
    return;
  }

  const turnMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)\/turns$/);
  if (req.method === 'POST' && turnMatch) {
    const sid = turnMatch[1] as string;
    if (!SESSION_ID_RE.test(sid)) {
      throw new BridgeHttpError(400, 'INVALID_SESSION_ID', 'sessionId 含非法字符');
    }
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
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });

    let finished = false;
    const sink = {
      writeLine: (line: string) => {
        if (!finished) res.write(`${line}\n`);
      },
      endWithError: (event: { type: string; code: string; message: string; stderr?: string }) => {
        if (finished) return;
        finished = true;
        res.write(`${JSON.stringify(event)}\n`);
        res.end();
      },
      end: () => {
        if (finished) return;
        finished = true;
        res.end();
      },
    };

    sink.writeLine(JSON.stringify({ type: 'bridge.session', sessionId: record.sessionId, cwd: record.cwd }));
    runner.startTurn(sid, turn.input, sink);

    // BLK-3：以响应体 close + writableEnded 判定真实断连；响应未正常写完才中止子进程。
    res.on('close', () => {
      if (!finished && !res.writableEnded) {
        finished = true;
        runner.abortSession(sid);
      }
    });
    return;
  }

  const deleteMatch = path.match(/^\/v1\/sessions\/([A-Za-z0-9._-]+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const sid = deleteMatch[1] as string;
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

  sendError(res, 404, 'NOT_FOUND', `路径不存在: ${path}`);
}
