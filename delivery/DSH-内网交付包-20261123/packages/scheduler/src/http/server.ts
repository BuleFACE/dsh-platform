import http from 'node:http';
import type { SchedulerConfig } from '../config/types.js';
import type { PoolService, SchedulerError } from '../pool/pool-service.js';
import type { AuditLog } from '../audit/audit-log.js';

const MAX_BODY_BYTES = 1 << 20;

interface ServerDeps {
  config: SchedulerConfig;
  pool: PoolService;
  audit: AuditLog;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, { error: { code, message, ...(extra ?? {}) } });
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createServer(deps: ServerDeps): http.Server {
  const { config, pool, audit } = deps;

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    // 健康检查不鉴权（k8s liveness 探测使用）
    if (method === 'GET' && url.pathname === '/healthz') {
      const status = pool.status();
      return sendJson(res, 200, { ok: true, ready: status.pool.ready, max: status.pool.max });
    }

    // 鉴权：X-Scheduler-Token
    const token = req.headers['x-scheduler-token'];
    if (token !== config.token) {
      return sendError(res, 401, 'unauthorized', 'missing or invalid X-Scheduler-Token');
    }

    try {
      if (method === 'POST' && url.pathname === '/v1/allocate') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId ?? '');
        const affinity = body.affinity === undefined ? undefined : String(body.affinity);
        const userId = body.userId === undefined ? '' : String(body.userId);
        const result = await pool.allocate(sessionId, affinity, userId);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && url.pathname === '/v1/release') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId ?? '');
        if (!sessionId) return sendError(res, 400, 'bad_request', 'sessionId 必填');
        pool.release(sessionId);
        res.writeHead(204);
        return res.end();
      }

      const busyMatch = /^\/v1\/sessions\/([^/]+)\/busy$/.exec(url.pathname);
      if (method === 'POST' && busyMatch && busyMatch[1]) {
        const sessionId = decodeURIComponent(busyMatch[1]);
        const body = await readBody(req);
        const busy = body.busy !== false;
        const ttlSeconds =
          body.ttlSeconds === undefined ? undefined : Number(body.ttlSeconds);
        pool.setBusy(sessionId, busy, Number.isFinite(ttlSeconds) ? ttlSeconds : undefined);
        res.writeHead(204);
        return res.end();
      }

      if (method === 'GET' && url.pathname === '/v1/status') {
        const status = pool.status();
        return sendJson(res, 200, { ...status, audit: audit.list().slice(-20) });
      }

      return sendError(res, 404, 'not_found', `no route for ${method} ${url.pathname}`);
    } catch (err) {
      const schedulerErr = err as SchedulerError & { retryAfterSeconds?: number };
      if (typeof schedulerErr.status === 'number') {
        const extra =
          typeof schedulerErr.retryAfterSeconds === 'number'
            ? { retryAfterSeconds: schedulerErr.retryAfterSeconds }
            : undefined;
        return sendError(
          res,
          schedulerErr.status,
          schedulerErr.code ?? schedulerErr.name ?? 'error',
          schedulerErr.message,
          extra,
        );
      }
      audit.record('internal-error', '未处理异常', { detail: { message: String(err) } });
      return sendError(res, 500, 'internal', 'internal server error');
    }
  });
}
