#!/usr/bin/env node
/**
 * B30-I27 · 回声适配器插件（provider `dsh-echo`）。
 *
 * 用途：07/08 最小集演示在无真实模型凭据时，让常驻 SDK 进程能把「用户原话」回声回来，
 * 并在输出里带上 `history=<n>` 作为多轮记忆证据。**仅调试 / 演示档**：生产默认不开，
 * 由桥侧握手 env `DSH_ECHO_PROVIDER=1` 选到 `dsh-echo`；适配器本体经预设 patch 以
 * **绝对路径**挂进运行时（相对路径按 patch 文件目录解析，实测 ModuleNotFoundError）。
 *
 * 契约对齐既有进程内 stub（`driver/preset-driver.mjs` 的 PresetStubAdapter）：
 * - 继承引擎 `LlmAdapter` 基类（运行期在 `apply` 内动态取 `@deepseek-ai/dsh-llm`，
 *   模块本体不静态依赖引擎包，本地可独立 `import` 验收）；
 * - `providerInfo(provider)` / `resolveModel(provider, model)` / `stream(options)`；
 * - 出流帧序列：`block-start → text-delta → block-end → usage → finish{stop}`。
 *
 * 回声口径：从消息尾向前找最后一条 `role=user` 且非 `<system-reminder>` 开头的真实输入；
 * `<system-reminder>` 包裹的 user 消息（系统注入提示）一律跳过，不作为回声内容。
 * `history=<n>` 取当前请求消息总数（含被跳过的 reminder 消息），与既有 stub 口径一致。
 */

/** 回声 provider 标识；与桥侧握手 `DSH_ECHO_PROVIDER=1 → dsh-echo` 对齐。 */
export const ECHO_PROVIDER = 'dsh-echo';

/** 取消息 content 的纯文本：兼容字符串与 text blocks 数组两种形状。 */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block?.type === 'text' ? String(block.text ?? '') : ''))
      .join(' ');
  }
  return String(content ?? '');
}

/** 是否为 `<system-reminder>` 开头的系统注入 user 消息（trim 后判前缀）。 */
function isSystemReminder(text) {
  return text.trimStart().startsWith('<system-reminder>');
}

/** 从尾向前取最后一条真实用户输入；跳过 assistant/tool 与 system-reminder 消息。 */
function lastRealUserInput(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const text = messageText(message.content).trim();
    if (text === '') continue;
    if (isSystemReminder(text)) continue;
    return text;
  }
  return '';
}

/**
 * 适配器实现基类：方法挂在普通类上，便于本地单测直接实例化；
 * 挂引擎时由 `createEchoAdapter` 包一层继承引擎 `LlmAdapter`（继承基类默认的
 * `providerRetryPolicy` / `listModels` 等方法，避免注册期缺方法报错）。
 */
export class EchoAdapter {
  providerInfo(provider) {
    return { id: provider, name: 'dsh echo (in-process, no network)' };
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
    const user = lastRealUserInput(messages);
    const text = `[dsh-echo] history=${String(messages.length)} echo: "${user.slice(0, 160)}"`;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: text.length, totalTokens: 1 + text.length } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

/**
 * 适配器工厂：传入引擎 `LlmAdapter` 基类，返回继承它的回声适配器子类；
 * 基类缺省（本地单测 / 无引擎环境）时回落 `EchoAdapter` 自身。
 * 回声方法从 `EchoAdapter.prototype` 拷到子类原型——无引擎基类时方法不丢，
 * 有引擎基类时仍保留基类的 `providerRetryPolicy` / `listModels` 等默认实现。
 *
 * @param {typeof import('@deepseek-ai/dsh-llm').LlmAdapter} [LlmAdapter]
 * @returns {typeof EchoAdapter}
 */
export function createEchoAdapter(LlmAdapter) {
  const Base = LlmAdapter ?? EchoAdapter;
  class DshEchoAdapter extends Base {}
  for (const method of Object.getOwnPropertyNames(EchoAdapter.prototype)) {
    if (method === 'constructor') continue;
    DshEchoAdapter.prototype[method] = EchoAdapter.prototype[method];
  }
  return DshEchoAdapter;
}

/** 插件名（loader 诊断用；patch 行 `name` 为本文件绝对路径）。 */
export const name = 'dsh-echo-adapter';

/** 依赖服务：llm 注册表。 */
export const inject = ['llm'];

/**
 * Cordis 激活入口：把 `dsh-echo` 适配器注册进 llm 注册表。
 * `config.enabled === false` 时不注册；llm 服务不可用则静默回落（不阻断进程启动）。
 *
 * @param {object} ctx
 * @param {Record<string, unknown>} [config]
 */
export async function apply(ctx, config = {}) {
  if (config && config.enabled === false) return;
  const llm = ctx?.llm;
  if (llm === undefined || llm === null || typeof llm.registerAdapter !== 'function') return;
  const llmMod = await import('@deepseek-ai/dsh-llm');
  const Adapter = createEchoAdapter(llmMod.LlmAdapter);
  llm.registerAdapter([ECHO_PROVIDER], new Adapter());
}
