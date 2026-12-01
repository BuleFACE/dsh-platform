#!/usr/bin/env node
/**
 * 薄驱动（rc.3 形态）：预设装载 ＋ 预设会话 turn（19 批主线一 / 20 批主线）。
 *
 * 职责：在**进程内**引导一个 DSH profile（与 CLI 同一 app-boot 路径），经引擎 agents 工厂
 * `agents.create` / `agents.resume` 建立/续接会话，并在 `setup` 回调内 `agentPresets.mount(agentCtx, id)`
 * 装载预设。
 *
 * 两种模式：
 * - `--mode mount`（缺省，19 批）：装载/续接一个预设会话，从持久化投影回读 header.agentPreset 作为证据；
 *   stdout 最后一行为单行 JSON 结果，退出码 0=装载成功、2=失败。
 * - `--mode turn`（20 批）：对**已存在**的预设会话跑完整一轮——`agents.resume` 冷读续跑 → 从 stdin 读用户输入
 *   → 事件以 NDJSON 逐行吐 stdout → flush → 退出。**事件契约与 headless `--json` 逐字同构**：本模式直接复用
 *   引擎自身的投影实现 `@deepseek-ai/dsh-headless/lib/json-stream-*.js` 的 `projectJsonRun`（不是自造映射），
 *   因此 status/thinking/text/tool_call/tool_result/final 行的字段与语义与 headless 完全一致。
 *   退出码 0=本轮 reason.kind==='completed'，1=失败（与 headless 一致）；诊断信息只走 stderr，stdout 保持纯契约。
 *
 * 为什么不走 headless：rc.3 `@deepseek-ai/dsh-headless/lib/index.js:223` 对带预设的会话直接抛错
 * （`runs under agent preset "...", which the one-shot runner does not compose`）。
 * 依据：设计说明书 §7.1.2、设计基线 §10.8、决策台账 BL-H09；实测依据 E4（研究记录-20261126）。
 *
 * 凭据口径：本脚本**不做真实模型推理**。父进程（engine-bridge 预设通道）显式清空 DEEPSEEK_API_KEY，
 * 脚本内只注册进程内 stub provider（无网络、无凭据）；turn 模式亦同（回声 stub，用于无凭据端到端实证）。
 *
 * 用法：
 *   node preset-driver.mjs [--mode mount|turn] --runtime <rc.3闭包根> --profile <profile名> \
 *        --session <sid> --preset <presetId> [--resume] [--home <DSH_HOME>] [--cwd <workdir>] [--timeout-ms N]
 *   turn 模式的用户输入从 stdin 读入（与 headless `--profile headless --json -` 一致）。
 */
import { pathToFileURL } from 'node:url';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const STUB_PROVIDER = 'dsh-bridge-preset-stub';
const STUB_MODEL = 'preset-mount-stub-1';

function parseArgs(argv) {
  const out = { resume: false, timeoutMs: 60_000, mode: 'mount' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => argv[++i];
    switch (key) {
      case '--mode': out.mode = next(); break;
      case '--runtime': out.runtime = next(); break;
      case '--profile': out.profile = next(); break;
      case '--session': out.session = next(); break;
      case '--preset': out.preset = next(); break;
      case '--home': out.home = next(); break;
      case '--cwd': out.cwd = next(); break;
      case '--timeout-ms': out.timeoutMs = Number(next()) || 60_000; break;
      case '--resume': out.resume = true; break;
      default: break;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const mode = args.mode === 'turn' ? 'turn' : 'mount';
const startedAt = Date.now();
const result = {
  ok: false,
  mode: mode === 'turn' ? 'turn' : (args.resume === true ? 'resume' : 'create'),
  runtimeDir: args.runtime ?? null,
  profile: args.profile ?? null,
  sessionId: args.session ?? null,
  requestedPresetId: args.preset ?? null,
  resolvedPresetId: null,
  headerAgentPreset: null,
  presetRoster: null,
  verifiedBy: null,
  durationMs: null,
  engineVersion: null,
  error: null,
};

function fail(stage, error) {
  result.error = {
    stage,
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? String(error.stack).split('\n').slice(0, 6).join('\n') : undefined,
  };
}

/** turn 模式诊断：只走 stderr，stdout 必须保持纯 NDJSON 契约行。 */
function diag(payload) {
  process.stderr.write(`[preset-turn] ${JSON.stringify(payload)}\n`);
}

/** turn 模式错误行：与 headless `fail()` 同构（stdout 一行 {type:'error',message}）。 */
function turnErrorLine(message) {
  process.stdout.write(`${JSON.stringify({ type: 'error', message })}\n`);
  process.stderr.write(`dsh: ${message}\n`);
}

const hardTimer = setTimeout(() => {
  const elapsed = Date.now() - startedAt;
  if (mode === 'turn') {
    turnErrorLine(`薄驱动 turn 超过 ${String(args.timeoutMs)}ms 未完成（已运行 ${String(elapsed)}ms）`);
    exitTurn(1);
    return;
  }
  result.durationMs = elapsed;
  if (!result.ok) fail('timeout', new Error(`薄驱动超过 ${String(args.timeoutMs)}ms 未完成装载`));
  console.log(JSON.stringify(result));
  process.exit(2);
}, Math.max(1_000, Number(args.timeoutMs) || 60_000));
hardTimer.unref?.();

function emit(code) {
  clearTimeout(hardTimer);
  result.durationMs = Date.now() - startedAt;
  console.log(JSON.stringify(result));
  setTimeout(() => process.exit(code), 150).unref?.();
}

/**
 * turn 模式退出：stdout 是管道，先确保尾行写出再退出，避免 NDJSON 被截断
 * （截断会让桥侧 canonical 终态与客户端流不一致）。
 */
function exitTurn(code) {
  clearTimeout(hardTimer);
  const force = setTimeout(() => process.exit(code), 2_000);
  force.unref?.();
  try {
    if (process.stdout.writableNeedDrain) {
      process.stdout.once('drain', () => process.exit(code));
      return;
    }
  } catch {
    /* 落回直接退出 */
  }
  process.exit(code);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function shutdown(booted) {
  try {
    await booted?.shutdown?.shutdown?.(0);
  } catch {
    /* 关闭失败不影响结论 */
  }
}

/** 引导 profile 并取回本模式所需服务（与 CLI 同一 app-boot 路径）。 */
async function bootProfile(runtime) {
  const deepseekNm = path.join(runtime, 'node_modules', '@deepseek-ai');
  const { runProfile } = await import(pathToFileURL(path.join(runtime, 'lib', 'profile-boot.js')).href);
  const { loadLayeredEnv } = await import(pathToFileURL(path.join(deepseekNm, 'dsh-app-boot', 'lib', 'index.js')).href);
  const llmMod = await import(pathToFileURL(path.join(deepseekNm, 'dsh-llm', 'lib', 'index.js')).href);
  const agentMod = await import(pathToFileURL(path.join(deepseekNm, 'dsh-agent', 'lib', 'index.js')).href);

  const environment = loadLayeredEnv('dsh', process.cwd(), () => {});
  const booted = await runProfile({ environment, profile: String(args.profile), patchFiles: [], args: [] });
  const ctx = booted.ctx;
  const loader = ctx.get('loader');
  if (loader !== undefined && loader !== null) await loader.await();
  return { booted, ctx, llmMod, agentMod, deepseekNm };
}

function prepareWorkdir() {
  if (args.home && String(args.home).trim() !== '') {
    process.env.DSH_HOME = path.resolve(String(args.home));
  }
  const workdir = args.cwd && String(args.cwd).trim() !== ''
    ? path.resolve(String(args.cwd))
    : path.join(process.env.DSH_HOME ?? process.cwd(), 'work');
  mkdirSync(workdir, { recursive: true });
  process.chdir(workdir);
  result.cwd = workdir;
  return workdir;
}

function checkArgs() {
  for (const required of ['runtime', 'profile', 'session', 'preset']) {
    if (!args[required] || String(args[required]).trim() === '') {
      throw Object.assign(new Error(`缺少必填参数 --${required}`), { stage: 'args' });
    }
  }
  return path.resolve(String(args.runtime));
}

/** 进程内 stub provider：不联网、不需凭据。turn 模式回声用户输入并回报历史消息数（多轮记忆证据）。 */
function stubAdapterClass(llmMod) {
  return class PresetStubAdapter extends llmMod.LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: 'preset stub (in-process, no network)' };
    }
    resolveModel(provider, model) {
      return Promise.resolve({
        provider,
        id: model,
        name: model,
        context: { contextWindow: 32768 },
        inputModalities: ['text'],
      });
    }
    async *stream(options) {
      const messages = options?.messages ?? [];
      let user = '';
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role !== 'user') continue;
        const content = messages[i]?.content;
        const text = Array.isArray(content)
          ? content.map((b) => (b?.type === 'text' ? b.text : '')).join(' ')
          : String(content ?? '');
        if (text.trim() !== '') { user = text.trim(); break; }
      }
      const text = mode === 'turn'
        ? `[preset-turn-stub] history=${String(messages.length)} echo: "${user.slice(0, 160)}"`
        : '[preset-mount-stub] no model call is performed by the preset loading channel';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: text.length, totalTokens: 1 + text.length } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  };
}

/**
 * 定位引擎自身的 `--json` 投影实现（`dsh-headless/lib/json-stream-*.js` 的 `projectJsonRun`）。
 * 该 chunk 文件名带构建哈希但被包 `files` 字段固定发行，故按模式匹配 + 函数身份识别；
 * 定位失败**直接报错**，绝不回退到自造映射（那会破坏「与 headless 逐字同构」这一契约前提）。
 */
async function loadProjectJsonRun(deepseekNm) {
  const dir = path.join(deepseekNm, 'dsh-headless', 'lib');
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => /^json-stream-.*\.js$/.test(f));
  } catch (error) {
    throw new Error(`未找到 dsh-headless/lib（${dir}）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (files.length === 0) {
    throw new Error(`未找到 dsh-headless 的 --json 投影模块 lib/json-stream-*.js（dir=${dir}）`);
  }
  const mod = await import(pathToFileURL(path.join(dir, files[0])).href);
  const fn = Object.values(mod).find(
    (value) => typeof value === 'function' && (value.name === 'projectJsonRun' || value.length === 4),
  );
  if (typeof fn !== 'function') {
    throw new Error(`dsh-headless 投影模块未导出 projectJsonRun（file=${files[0]}）`);
  }
  return { projectJsonRun: fn, file: files[0] };
}

/** 复刻 headless `summarize`：本轮（firstSeq 起）最后一条 assistant 文本 ＋ turn/end reason。 */
function summarizeSession(session, firstSeq) {
  let started = false;
  let text = '';
  let reason;
  const length = session.seq;
  for (let seq = firstSeq; seq < length; seq += 1) {
    const event = session.eventAt(seq);
    if (event === undefined) {
      throw new Error(`turn 汇总无法读取 seq ${String(seq)}（已捕获长度 ${String(length)}）`);
    }
    if (event.type === 'turn/start') { started = true; continue; }
    if (!started) continue;
    if (event.type === 'assistant/message') {
      const joined = (event.data?.message?.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('');
      if (joined !== '') text = joined;
    }
    if (event.type === 'turn/end') reason = event.data?.reason;
  }
  return { text, reason };
}

// ---------------------------------------------------------------- mount 模式

async function mainMount(runtime) {
  const workdir = prepareWorkdir();
  const { booted, ctx, llmMod, agentMod } = await bootProfile(runtime);

  const agents = ctx.get('agents');
  const presets = ctx.get('agentPresets');
  const sessions = ctx.get('sessions');
  const query = ctx.get('sessionQuery');
  if (agents === undefined || presets === undefined) {
    fail('services', new Error(`引擎服务缺失：agents=${String(agents !== undefined)} agentPresets=${String(presets !== undefined)}（profile=${String(args.profile)}）`));
    await shutdown(booted);
    return 2;
  }

  const llm = ctx.get('llm');
  if (llm !== undefined && llm !== null && typeof llm.registerAdapter === 'function') {
    llm.registerAdapter([STUB_PROVIDER], new (stubAdapterClass(llmMod))());
  }

  const selection = { provider: STUB_PROVIDER, model: STUB_MODEL };
  const agentOptions = { provider: STUB_PROVIDER, model: STUB_MODEL };

  // 复刻 session-controller composeAgent 的组合动作（E4 取证：dsh-api-session-controller/lib/index.js:351-363）。
  const resolved = await presets.resolve(String(args.preset));
  const resolvedId = resolved?.id ?? String(args.preset);
  result.resolvedPresetId = resolvedId;
  try {
    result.presetRoster = (await presets.list?.()) ?? null;
  } catch (error) {
    result.presetRoster = `list-failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  const setup = async (agentCtx) => {
    if (typeof agentMod.installModelSelection === 'function') {
      agentMod.installModelSelection(agentCtx, { current: selection, assembled: undefined });
    }
    await presets.mount(agentCtx, resolvedId);
  };

  const handle = args.resume === true
    ? await agents.resume({ resumeSessionId: String(args.session), agentOptions, setup })
    : await agents.create({
        sessionId: String(args.session),
        meta: { cwd: workdir, agentPreset: resolvedId },
        agentOptions,
        setup,
      });

  // 装载证据：优先取持久化投影 header.agentPreset；取不到则退化为「工厂句柄已建立」。
  try {
    if (sessions !== undefined && sessions !== null && typeof sessions.flush === 'function' && handle?.agent?.session) {
      await sessions.flush(handle.agent.session);
    }
  } catch (error) {
    result.flushError = error instanceof Error ? error.message : String(error);
  }
  try {
    if (query !== undefined && query !== null && typeof query.observeSession === 'function') {
      const observed = await query.observeSession(String(args.session));
      result.headerAgentPreset = observed?.header?.agentPreset ?? null;
      result.eventCount = Array.isArray(observed?.events) ? observed.events.length : null;
      result.projectionAgentPreset = observed?.projections?.values?.agentPreset ?? null;
    }
  } catch (error) {
    result.observeError = error instanceof Error ? error.message : String(error);
  }

  const headerVerified = result.headerAgentPreset === resolvedId;
  result.verifiedBy = headerVerified ? 'header' : (handle?.agent !== undefined ? 'handle' : null);
  result.ok = headerVerified || handle?.agent !== undefined;
  if (!result.ok) {
    fail('mount', new Error('agents 工厂未返回 agent 句柄，且投影 header 无 agentPreset'));
  }

  try {
    if (typeof handle?.dispose === 'function') await handle.dispose();
  } catch (error) {
    result.disposeError = error instanceof Error ? error.message : String(error);
  }
  await shutdown(booted);
  return result.ok ? 0 : 2;
}

// ----------------------------------------------------------------- turn 模式

async function mainTurn(runtime) {
  const task = (await readStdin()).trim();
  if (task === '') {
    turnErrorLine('turn 输入为空（stdin 未收到用户输入）');
    return 1;
  }
  const workdir = prepareWorkdir();
  const { booted, ctx, llmMod, agentMod } = await bootProfile(runtime);

  const agents = ctx.get('agents');
  const presets = ctx.get('agentPresets');
  const sessions = ctx.get('sessions');
  const subagents = ctx.get('subagents');
  if (agents === undefined || presets === undefined) {
    turnErrorLine(`引擎服务缺失：agents=${String(agents !== undefined)} agentPresets=${String(presets !== undefined)}（profile=${String(args.profile)}）`);
    await shutdown(booted);
    return 1;
  }
  const { projectJsonRun, file: projectionFile } = await loadProjectJsonRun(
    path.join(runtime, 'node_modules', '@deepseek-ai'),
  );

  const llm = ctx.get('llm');
  if (llm !== undefined && llm !== null && typeof llm.registerAdapter === 'function') {
    llm.registerAdapter([STUB_PROVIDER], new (stubAdapterClass(llmMod))());
  }
  const selection = { provider: STUB_PROVIDER, model: STUB_MODEL };
  const agentOptions = { provider: STUB_PROVIDER, model: STUB_MODEL };

  const resolved = await presets.resolve(String(args.preset));
  const resolvedId = resolved?.id ?? String(args.preset);
  const setup = async (agentCtx) => {
    if (typeof agentMod.installModelSelection === 'function') {
      agentMod.installModelSelection(agentCtx, { current: selection, assembled: undefined });
    }
    await presets.mount(agentCtx, resolvedId);
  };

  let handle;
  let agent;
  try {
    // turn 恒为续接：会话由装载通道（agents.create）建立并持久化；每轮冷读 resume。
    handle = await agents.resume({ resumeSessionId: String(args.session), agentOptions, setup });
    agent = handle?.agent ?? handle;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    turnErrorLine(`agents.resume 失败（session=${String(args.session)}）：${message}`);
    await shutdown(booted);
    return 1;
  }
  if (agent === undefined || agent === null) {
    turnErrorLine(`agents.resume 未返回 agent 句柄（session=${String(args.session)}）`);
    await shutdown(booted);
    return 1;
  }

  await agent.whenIdle();
  const firstSeq = agent.session.seq;
  // 复用引擎自身投影：首行 {type:'session'} 由 projectJsonRun 写出，随后逐事件同构输出。
  const projection = projectJsonRun(ctx, agent, { write: (chunk) => process.stdout.write(chunk) }, { cwd: workdir });
  diag({
    stage: 'projection-armed',
    projectionFile,
    sessionId: String(agent.id ?? args.session),
    resolvedPresetId: resolvedId,
    headerAgentPreset: agent.session?.header?.agentPreset ?? null,
    firstSeq,
  });

  let failure;
  const stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
    if (subject === agent) failure = { error, atOffset: agent.session.seq };
  });
  const stopTerminals = ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'turn/end' && failure !== undefined && event.seq >= failure.atOffset) {
      failure = undefined;
    }
  });

  let code = 1;
  try {
    agent.followup(llmMod.createUserMessage({
      content: [{ type: 'text', text: task }],
      source: { kind: 'user' },
    }));
    for (;;) {
      await agent.whenIdle();
      const idleSeq = agent.session.seq;
      const childrenPending = typeof subagents?.waitForChildren === 'function'
        ? await subagents.waitForChildren(agent)
        : false;
      if (!childrenPending && agent.status === 'idle' && agent.session.seq === idleSeq) break;
    }
    if (sessions !== undefined && sessions !== null && typeof sessions.flush === 'function') {
      await sessions.flush(agent.session);
    }
    if (failure !== undefined) throw failure.error;
    const outcome = summarizeSession(agent.session, firstSeq);
    projection.finish(outcome.text);
    diag({
      stage: 'turn-done',
      sessionId: String(agent.id ?? args.session),
      resolvedPresetId: resolvedId,
      headerAgentPreset: agent.session?.header?.agentPreset ?? null,
      firstSeq,
      lastSeq: agent.session.seq,
      reason: outcome.reason ?? null,
      textChars: outcome.text.length,
      durationMs: Date.now() - startedAt,
    });
    code = outcome.reason?.kind === 'completed' ? 0 : 1;
    if (code !== 0) {
      process.stderr.write(`dsh: turn 结束原因非 completed：${JSON.stringify(outcome.reason ?? null)}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    turnErrorLine(message);
    diag({ stage: 'turn-failed', message, stack: String(error?.stack ?? '').split('\n').slice(0, 6).join(' | ') });
    code = 1;
  } finally {
    try { stopErrors(); } catch { /* noop */ }
    try { stopTerminals(); } catch { /* noop */ }
    try { projection.dispose(); } catch { /* noop */ }
    try { if (typeof handle?.dispose === 'function') await handle.dispose(); } catch { /* noop */ }
    await shutdown(booted);
  }
  return code;
}

let code = mode === 'turn' ? 1 : 2;
try {
  const runtime = checkArgs();
  code = mode === 'turn' ? await mainTurn(runtime) : await mainMount(runtime);
} catch (error) {
  const stage = error?.stage ?? 'main';
  if (mode === 'turn') {
    turnErrorLine(`${String(stage)}: ${error instanceof Error ? error.message : String(error)}`);
    code = 1;
  } else {
    fail(stage, error);
    code = 2;
  }
}
if (mode === 'turn') exitTurn(code);
else emit(code);
