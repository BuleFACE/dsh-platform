#!/usr/bin/env node
/**
 * B30-I26 · e2e 自检纯函数库（node 内置模块零依赖；与主编排解耦，便于干跑 / 单测复核）。
 *
 * 覆盖三类断言口径：
 *   1. dump-config 四标记核对（`--dump-config` 产物 grep，缺一即 FAIL，不是 SKIP / warn）；
 *   2. 回声 `history=<n>` 计数解析与两轮递增断言；
 *   3. 会话事件回放断言：sessionId 一致、业务 sequence 从 0 连续无洞、末条含本轮收尾标记。
 *
 * 本文件不读写盘、不发网络请求、不拉起子进程；所有输入都是内存里的文本 / 对象。
 */

/** dump-config 必中四标记（issue #137 判据 2；I25 产物形状）。 */
export const DUMP_MARKS = Object.freeze([
  { mark: 'dsh-sdk-jsonrpc-server', label: 'SDK JSON-RPC 宿主 bundle' },
  { mark: 'dsh-mcp-client', label: 'MCP 客户端插件包' },
  { mark: 'llm-echo.mjs', label: '回声本地脚本' },
  { mark: 'agent-preset-registry', label: '预设注册表启用覆盖行' },
]);

/** 自检 / 断言错误码（回执与 README 判读表同源）。 */
export const CHECK_CODE = Object.freeze({
  DUMP_MARK_MISSING: 'DUMP_MARK_MISSING',
  DUMP_PATCH_DIR_MISSING: 'DUMP_PATCH_DIR_MISSING',
  DUMP_CHECK_UNAVAILABLE: 'DUMP_CHECK_UNAVAILABLE',
  EVENT_STREAM_EMPTY: 'EVENT_STREAM_EMPTY',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
  SESSION_SEQ_GAP: 'SESSION_SEQ_GAP',
  TURN_END_MISSING: 'TURN_END_MISSING',
  HISTORY_MISSING: 'HISTORY_MISSING',
  HISTORY_NOT_INCREMENTED: 'HISTORY_NOT_INCREMENTED',
  HISTORY_MARKER_UNPARSEABLE: 'HISTORY_MARKER_UNPARSEABLE',
  NO_PYTHON: 'NO_PYTHON',
  BRIDGE_PRESET_LOG_MISSING: 'BRIDGE_PRESET_LOG_MISSING',
});

/** 运行时插件 schema 接受的 MCP transport（B30-I38；`http` 为废弃旧值，必须显式报错）。 */
export const MCP_TRANSPORTS = Object.freeze(['stdio', 'streamable-http']);

/**
 * 校验 MCP transport 取值。
 *
 * @param {string} transport
 * @returns {{ ok: boolean, transport: string, message: string }}
 *   传废弃值 `http` 时明确报错并提示改用 `streamable-http`，不静默接受。
 */
export function validateMcpTransport(transport) {
  const t = String(transport ?? '').trim().toLowerCase();
  if (t === 'http') {
    return { ok: false, transport: t, message: 'mcpTransport=http 已废弃：运行时插件 schema 只接受 stdio / streamable-http，请改用 streamable-http' };
  }
  if (MCP_TRANSPORTS.includes(t)) return { ok: true, transport: t, message: '' };
  return { ok: false, transport: t, message: `mcpTransport 只支持 stdio / streamable-http，收到 ${t || '(空)'}` };
}

/**
 * 探测 Python 驱动二进制（B30-I38）。
 *
 * 解析顺序：`DSH_PYTHON` 显式值优先 → `python3` 存在 → `python` 存在 → 都没有。
 * **不硬编 `python3`**：存在性由注入的 `probe` 判定（便于纯函数自检）；调用方在真机侧
 * 传 `spawnSync(bin, ['--version'])` 探测。
 *
 * @param {{ DSH_PYTHON?: string }} env
 * @param {(bin: string) => boolean} probe 二进制存在性探测；返回 true 表示可执行
 * @returns {{
 *   bin: string, source: 'env' | 'python3' | 'python' | 'none', probed: string[],
 * }}
 *   `bin === ''` 表示三个候选都不可用，调用方判 FAIL 并把 `probed` 写进 detail。
 */
export function resolvePythonBin(env, probe) {
  const exists = typeof probe === 'function' ? probe : () => false;
  const explicit = String(env?.DSH_PYTHON ?? '').trim();
  if (explicit !== '') {
    return { bin: explicit, source: 'env', probed: [explicit] };
  }
  if (exists('python3')) return { bin: 'python3', source: 'python3', probed: ['python3'] };
  if (exists('python')) return { bin: 'python', source: 'python', probed: ['python'] };
  return { bin: '', source: 'none', probed: ['python3', 'python'] };
}

/**
 * 07 轮次收尾事件判定（按驱动真实产出的类型，不臆造类型名）。
 *
 * 口径对齐 `sdk_round.py` 汇总：`final`（桥原生收尾行）/ `stream.done`（归一化收尾）/
 * `turn/end`（SDK 原生行）任一出现即算本轮有收尾。
 *
 * @param {{ typeCounts?: Record<string, number> }} summary
 * @returns {{ ok: boolean, endMarker: string | null }}
 */
export function detectRoundEnd(summary) {
  const counts = summary && typeof summary === 'object' && summary.typeCounts && typeof summary.typeCounts === 'object'
    ? summary.typeCounts
    : {};
  for (const type of ['final', 'stream.done', 'turn/end']) {
    if (Number(counts[type] || 0) > 0) return { ok: true, endMarker: type };
  }
  return { ok: false, endMarker: null };
}

/**
 * 桥日志预设命中判定（B30-I38 / I42 口径）。
 *
 * 命中任一即算桥侧预设链路成立：
 * - `[bridge-preset] 预设解析命中 via=agent`（agentId → 绑定 presetId 回查）；
 * - `[bridge-preset] 预设解析命中 via=direct`（presetId 直查）；
 * - `mount=skipped reason=platform-id`（I42：`agt_`/`ps_` 平台标识跳过引擎 mount，只走 patch 渲染）。
 *
 * 注意：**mount 成功不再是 07 判据**；桥返回的 mount 状态文本只如实带出（`mountLines`），
 * 不参与 ok 判定。
 *
 * @param {string} text `docker logs` 全文（stdout + stderr）
 * @returns {{ ok: boolean, match: string | null, line: string | null, mountLines: string[] }}
 */
export function matchBridgePresetLog(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const mountLines = lines
    .filter((l) => /mounted["=:]*|mount=|agentPreset|status[=:]["']?(mounted|dormant|unwired|failed)/.test(l))
    .slice(-3);
  for (const line of lines) {
    if (line.includes('预设解析命中 via=agent')) {
      return { ok: true, match: 'via=agent', line, mountLines };
    }
    if (line.includes('预设解析命中 via=direct')) {
      return { ok: true, match: 'via=direct', line, mountLines };
    }
    if (/mount=skipped\s+reason=platform-id/.test(line)) {
      return { ok: true, match: 'mount=skipped:platform-id', line, mountLines };
    }
  }
  return { ok: false, match: null, line: null, mountLines };
}

/**
 * 桥侧 patch 产物清单归类（07 判据：`/tmp/dsh-patches/*.yml` 至少能列出一份产物）。
 *
 * @param {string[] | string} lines `docker exec … ls -t /tmp/dsh-patches/*.yml` 输出
 * @returns {{ ok: boolean, products: string[] }}
 */
export function classifyPatchListing(lines) {
  const products = (Array.isArray(lines) ? lines : String(lines ?? '').split(/\r?\n/))
    .map((l) => l.trim())
    .filter((l) => l !== '' && l.endsWith('.yml'));
  return { ok: products.length > 0, products };
}

/**
 * 按 I25 渲染形状合成一份 e2e 预设 patch 产物 YAML。
 *
 * 仅在桥侧产物不可得（旧镜像 / 未起栈 / 显式指定）时，用于验证 dump 自检机制本身；
 * 真机正式判读以桥渲染产物为准，合成产物不冒充真机结果。
 *
 * @param {{ pluginName: string; mcpUrl: string }} cfg
 * @returns {string}
 */
export function buildExpectedPatchYaml(cfg) {
  const serverName = String(cfg.pluginName || 'mcp-kb');
  const mcpUrl = String(cfg.mcpUrl || 'http://127.0.0.1:8300/mcp');
  return [
    '# B30-I26 · e2e 合成预设 patch 产物（镜像 I25 渲染形状；本文件不落盘、不冒充真机产物）',
    `# mcp 条目：serverName=${serverName} url=${mcpUrl}`,
    '- id: "agent-preset-registry"',
    '  disabled: false',
    '- insert:',
    `    - id: "mcp-${serverName}"`,
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    `        serverName: "${serverName}"`,
    '        transport: "streamable-http"',
    `        url: "${mcpUrl}"`,
    '        headers: {}',
    '    - id: "local-echo"',
    '      name: "/app/runtime/dsh/plugins/llm-echo.mjs"',
    '      config:',
    '        mode: "echo"',
    '',
  ].join('\n');
}

/**
 * 核对 dump-config 输出里的四标记。
 *
 * @param {string} dumpText 闭包 `--dump-config` 输出全文（stdout）。
 * @returns {{ ok: boolean, hits: Array<{mark: string, label: string, line: string}>, missing: string[] }}
 *   `missing` 为未命中标记名清单；非空即 FAIL（调用方不得降级为 SKIP）。
 */
export function checkDumpMarks(dumpText) {
  const text = String(dumpText ?? '');
  const hits = [];
  const missing = [];
  for (const { mark, label } of DUMP_MARKS) {
    const line = text.split(/\r?\n/).find((row) => row.includes(mark));
    if (line === undefined) {
      missing.push(mark);
    } else {
      hits.push({ mark, label, line: line.trim() });
    }
  }
  return { ok: missing.length === 0, hits, missing };
}

/**
 * 从一段文本里解析回声 `history=<n>` 计数；取不到返回 null。
 * @param {string} text
 * @returns {number | null}
 */
export function parseHistoryCount(text) {
  const match = String(text ?? '').match(/history=(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * 从一轮事件清单里提取 history 计数：优先 finalText / 各 text 帧拼接。
 * @param {{ finalText?: string; events?: Array<Record<string, unknown>> }} summary
 * @returns {number | null}
 */
export function historyCountFromSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const direct = parseHistoryCount(summary.finalText);
  if (direct !== null) return direct;
  const events = Array.isArray(summary.events) ? summary.events : [];
  const blob = events
    .map((event) => String(event?.text ?? event?.payload?.text ?? ''))
    .join('\n');
  return parseHistoryCount(blob);
}

/**
 * 判断一条 canonical / NDJSON 事件是否承载本轮收尾（turn/end）语义。
 *
 * 口径映射（`packages/engine-bridge/src/runner.ts` captureCanonical / projectSessionEvent）：
 * - canonical 终态：`run.finished`（payload.outcome=finished）；
 * - SDK 原生行：`turn/end`；
 * - 投影状态行：`status` 且 `phase=turn_end`；`step.finished` 且 `phase=final`；legacy `final`；
 * - 原因字段：`reason.kind=completed`。
 *
 * @param {Record<string, unknown>} event
 * @returns {string | null} 命中的标记描述；未命中返回 null。
 */
export function findEndMarker(event) {
  if (!event || typeof event !== 'object') return null;
  const type = String(event.type ?? '');
  const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload
    : {};
  const reason = payload.reason && typeof payload.reason === 'object' && !Array.isArray(payload.reason)
    ? payload.reason
    : {};

  if (type === 'run.finished') return `run.finished:outcome=${String(payload.outcome ?? '?')}`;
  if (type === 'turn/end') return 'turn/end';
  if (type === 'final') return 'final';
  const phase = String(payload.phase ?? '');
  if (phase === 'turn_end') return 'status.phase=turn_end';
  if (phase === 'final') return 'step.finished:phase=final';
  if (String(reason.kind ?? '') === 'completed') return 'reason.kind=completed';
  return null;
}

/**
 * 回放断言：sessionId 一致 + sequence 从 0 连续无洞 + 末条含收尾标记。
 *
 * @param {Array<Record<string, unknown>>} events 回放事件清单（来自 NATS 流 / 桥 replay 接口）。
 * @param {string} expectedSessionId 07 建出的会话 ID；空串表示不校验会话归属。
 * @returns {{
 *   ok: boolean,
 *   problems: Array<{code: string, message: string}>,
 *   lastEvent: Record<string, unknown> | null,
 *   seqRange: { first: number, last: number, count: number } | null,
 *   endMarker: string | null,
 * }}
 */
export function analyzeReplay(events, expectedSessionId) {
  const problems = [];
  if (!Array.isArray(events) || events.length === 0) {
    problems.push({ code: CHECK_CODE.EVENT_STREAM_EMPTY, message: '流内该会话事件数为 0' });
    return { ok: false, problems, lastEvent: null, seqRange: null, endMarker: null };
  }

  const sorted = [...events].sort((a, b) => {
    const sa = Number(a?.sequence ?? -1);
    const sb = Number(b?.sequence ?? -1);
    return sa - sb;
  });

  // 会话归属：任何一条回放事件都不该落到别的会话上。
  if (expectedSessionId) {
    const mismatched = sorted.filter((e) => typeof e?.sessionId === 'string' && e.sessionId !== expectedSessionId);
    if (mismatched.length > 0) {
      problems.push({
        code: CHECK_CODE.SESSION_MISMATCH,
        message: `回放含 ${mismatched.length} 条异会话事件（例：${String(mismatched[0].sessionId)}），期望 ${expectedSessionId}`,
      });
    }
  }

  // 业务 sequence 必须从 0 起连续，不允许跳号 / 重复（重复号由读侧去重后不在此判）。
  let gapAt = -1;
  for (let i = 0; i < sorted.length; i += 1) {
    const seq = Number(sorted[i]?.sequence);
    if (!Number.isSafeInteger(seq) || seq !== i) {
      gapAt = i;
      break;
    }
  }
  if (gapAt >= 0) {
    problems.push({
      code: CHECK_CODE.SESSION_SEQ_GAP,
      message: `sequence 断洞：位置 ${gapAt} 期望 ${gapAt}，实得 ${String(sorted[gapAt]?.sequence ?? '?')}`,
    });
  }

  const lastEvent = sorted[sorted.length - 1] ?? null;
  if (expectedSessionId && lastEvent && lastEvent.sessionId !== expectedSessionId) {
    problems.push({
      code: CHECK_CODE.SESSION_MISMATCH,
      message: `末条 sessionId=${String(lastEvent.sessionId)}，期望 ${expectedSessionId}`,
    });
  }

  const endMarker = sorted.map(findEndMarker).find(Boolean) ?? null;
  if (endMarker === null) {
    problems.push({ code: CHECK_CODE.TURN_END_MISSING, message: '回放事件中看不到该轮 turn/end 收尾标记' });
  }

  return {
    ok: problems.length === 0,
    problems,
    lastEvent,
    seqRange: { first: Number(sorted[0]?.sequence ?? -1), last: Number(lastEvent?.sequence ?? -1), count: sorted.length },
    endMarker,
  };
}

// ───────────────────────────── B30-I35 · agent 名解析 / 同名复用 / dump 阶段归类 ─────────────────────────────

/**
 * 从镜像 tag 取 suffix：去掉 `b30-` 前缀后取前 7 位；无前缀则直接取前 7 位。
 * @param {string} imageTag 形如 `b30-d1fda7b`
 * @returns {string} 空串表示取不到
 */
export function suffixFromImageTag(imageTag) {
  const raw = String(imageTag ?? '').trim();
  if (raw === '') return '';
  const stripped = raw.startsWith('b30-') ? raw.slice(4) : raw;
  return stripped.slice(0, 7);
}

/**
 * suffix 解析顺序（issue #165）：
 * `DSH_AGENT_SUFFIX` 显式值 → `IMAGE_TAG` 去 `b30-` 前缀前 7 位 → 仓内 HEAD 短 sha → `local`。
 * 本函数不读环境、不拉起子进程；sha 由调用方探测后注入，便于纯函数自检。
 *
 * @param {{ suffix?: string, imageTag?: string, headSha?: string }} sources
 * @returns {string}
 */
export function resolveAgentSuffix({ suffix, imageTag, headSha } = {}) {
  const explicit = String(suffix ?? '').trim();
  if (explicit !== '') return explicit;
  const fromTag = suffixFromImageTag(imageTag);
  if (fromTag !== '') return fromTag;
  const sha = String(headSha ?? '').trim();
  if (sha !== '') return sha;
  return 'local';
}

/**
 * 组装 agent 名：`DSH_AGENT_NAME` / `--agent-name` 全量覆盖；否则 `<prefix>-<suffix>`。
 * @param {{ override?: string, prefix: string, suffix: string }} args
 * @returns {string}
 */
export function resolveAgentName({ override, prefix, suffix } = {}) {
  const ov = String(override ?? '').trim();
  if (ov !== '') return ov;
  return `${prefix}-${suffix}`;
}

/**
 * 在列表项里按 `name` 精确匹配同名 agent（平台 `GET /v1/agents` 契约只认
 * `orgId` / `status` / `limit` / `cursor`，不支持 `?name=`，取回后在内存匹配）。
 *
 * @param {Array<{agentId?: string, name?: string}> | null | undefined} items
 * @param {string} name
 * @returns {{agentId: string, name: string} | null}
 */
export function pickAgentByName(items, name) {
  const target = String(name ?? '');
  if (!Array.isArray(items) || target === '') return null;
  const hit = items.find((it) => it && String(it.name ?? '') === target);
  return hit ? { agentId: String(hit.agentId ?? ''), name: String(hit.name ?? '') } : null;
}

/**
 * dump-selfcheck 失败阶段归类（把「执行手段不可用」「产物目录缺失」「产物在但缺标记」三码拆开，不得混报）。
 *
 * @param {{
 *   dockerAvailable: boolean,
 *   productSourceMissing?: boolean,
 *   cpFailed?: boolean,
 *   missingMarks?: string[],
 * }} args
 * @returns {string} `CHECK_CODE.DUMP_CHECK_UNAVAILABLE` / `CHECK_CODE.DUMP_PATCH_DIR_MISSING` /
 *   `CHECK_CODE.DUMP_MARK_MISSING` / `'OK'`
 */
export function classifyDumpStage({ dockerAvailable, productSourceMissing, cpFailed, missingMarks } = {}) {
  if (!dockerAvailable) return CHECK_CODE.DUMP_CHECK_UNAVAILABLE;
  if (productSourceMissing || cpFailed) return CHECK_CODE.DUMP_PATCH_DIR_MISSING;
  if ((missingMarks ?? []).length > 0) return CHECK_CODE.DUMP_MARK_MISSING;
  return 'OK';
}
