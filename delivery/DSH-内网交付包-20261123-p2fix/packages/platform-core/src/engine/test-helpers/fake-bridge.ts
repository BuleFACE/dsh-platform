import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * 开发期 fake 引擎桥：严格按 phase1-interfaces.md §1 的线格式实现
 * （POST /v1/sessions、POST /v1/sessions/{sid}/turns NDJSON、DELETE /v1/sessions/{sid}），
 * 供适配器单测/联调使用，不联网；真实链路对接引擎镜像线的桥。
 */

export interface BridgeRequest {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export type FakeBridgeMode = 'normal' | 'tools' | 'resume' | 'timeout' | 'abnormal' | 'broken';

const SCRIPTS: Record<Exclude<FakeBridgeMode, 'timeout' | 'broken'>, string[]> = {
  normal: [
    '{"type":"bridge.session","sessionId":"s-fake","cwd":"/root"}',
    '{"type":"status","phase":"turn_start","turn":1}',
    '{"type":"thinking","text":"用户想打个招呼，我来读一下上下文。"}',
    '{"type":"text","text":"你好"}',
    '{"type":"status","phase":"step_end","turn":1,"usage":{"inputTokens":10,"outputTokens":2,"totalTokens":12}}',
    '{"type":"final","text":"你好"}',
  ],
  tools: [
    '{"type":"bridge.session","sessionId":"s-fake","cwd":"/root"}',
    '{"type":"status","phase":"turn_start","turn":1}',
    '{"type":"tool_call","callId":"call_6iwu","tool":"read","input":{"file_path":"/tmp/a.txt"}}',
    '{"type":"tool_result","callId":"call_6iwu","status":"completed","result":"<content>PHASE0-HEADLESS-OK</content>"}',
    '{"type":"text","text":"文件第一行是 PHASE0-HEADLESS-OK"}',
    '{"type":"final","text":"文件第一行是 PHASE0-HEADLESS-OK"}',
  ],
  resume: [
    '{"type":"bridge.session","sessionId":"s-resume","cwd":"/root"}',
    '{"type":"status","phase":"turn_start","turn":3}',
    '{"type":"text","text":"续接后的回答"}',
    '{"type":"final","text":"续接后的回答"}',
  ],
  abnormal: [
    '{"type":"bridge.session","sessionId":"s-fake","cwd":"/root"}',
    '{"type":"status","phase":"turn_start","turn":1}',
    '{"type":"text","text":"写到一半"}',
    // 进程被强杀：连接关闭，无 final
  ],
};

export interface FakeBridge {
  url: string;
  requests: BridgeRequest[];
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
  });
}

export function startFakeBridge(mode: FakeBridgeMode): Promise<FakeBridge> {
  const requests: BridgeRequest[] = [];
  // 与真实桥一致：登记已创建会话；未知会话 DELETE 返回 404，便于观测重复关闭
  const sessions = new Set<string>();

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    requests.push({ method: req.method ?? 'GET', path: req.url ?? '', body, headers: req.headers });

    if (req.url === '/v1/sessions' && req.method === 'POST') {
      const payload = (body ?? {}) as { sessionId?: string };
      const sid = payload.sessionId ?? 's-fake';
      sessions.add(sid);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sessionId: sid, cwd: '/root' }));
      return;
    }

    const turnMatch = /^\/v1\/sessions\/([A-Za-z0-9._-]+)\/turns$/.exec(req.url ?? '');
    if (turnMatch && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (mode === 'timeout') {
        // 挂起不发任何事件，由适配器 idleTimeout 兜底
        return;
      }
      if (mode === 'broken') {
        res.write('{"type":"bridge.session","sessionId":"s-fake"}\n');
        res.write('{这不是合法 JSON\n');
        res.end();
        return;
      }
      const lines = SCRIPTS[mode];
      for (const line of lines) {
        res.write(`${line}\n`);
      }
      res.end();
      return;
    }

    const closeMatch = /^\/v1\/sessions\/([A-Za-z0-9._-]+)$/.exec(req.url ?? '');
    if (closeMatch && req.method === 'DELETE') {
      const sid = closeMatch[1] ?? '';
      if (!sessions.has(sid)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: `桥会话不存在: ${sid}` } }));
        return;
      }
      sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'fake bridge 404' } }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
