/**
 * 四库上下文 → 引擎 system prompt。
 *
 * 只做文本拼装，不做检索、不落库；值已由 compressor 截断。
 * 输出固定中文分隔，便于审计与端到端断言；空视图返回空串（不注入空 system）。
 *
 * R1-F（B35-I06）：对话者身份同样只做文本拼装——身份**只准进 messages 文本**，
 * 不得进进程 env / 命令行 / 请求体其它字段（H1 硬约束，见 R1 设计 :150）。
 */
import type { ContextView } from './context-view.js';

/**
 * 对话者身份（R1-F）：只承载"这一轮在跟谁说话"。
 * - `mxid`：对话者矩阵 MXID（网关把 `senderMxid` 当 userId 传进会话，见网关 app.ts:219,228）；
 * - `displayName`：人读显示名，链路未提供时缺省，渲染时降级为 MXID。
 */
export interface SpeakerContext {
  mxid: string;
  displayName?: string;
}

function line(label: string, value: string): string {
  return `- ${label}: ${value}`;
}

export function renderContextPrompt(view: ContextView): string {
  const blocks: string[] = [];
  if (view.memory.length > 0) {
    blocks.push(['【记忆】', ...view.memory.map((m) => line(m.key, m.value))].join('\n'));
  }
  if (view.knowledge.length > 0) {
    blocks.push(['【知识】', ...view.knowledge.map((e) => line(e.key, e.active.value))].join('\n'));
  }
  if (view.rules.length > 0) {
    blocks.push(['【规则】', ...view.rules.map((e) => line(e.key, e.active.value))].join('\n'));
  }
  if (view.params.length > 0) {
    blocks.push(['【参数】', ...view.params.map((p) => line(p.key, p.value))].join('\n'));
  }
  if (view.conflicts.length > 0) {
    blocks.push(['【冲突】', ...view.conflicts.map((c) => `- ${c.key}: ${c.layers.map((l) => l.scope).join(' / ')}`)].join('\n'));
  }
  if (blocks.length === 0) return '';
  return ['【平台四库上下文】', ...blocks].join('\n');
}

/**
 * 渲染【对话者】段（R1-F）。
 *
 * 判据：显示名 + MXID 同时可读；显示名缺失（空串 / 纯空白 / 与 MXID 相同）时降级为 MXID，
 * 不阻断对话；MXID 也为空则返回空串（无身份可注入，等价于"不注入"，绝不抛错）。
 */
export function renderSpeakerPrompt(speaker: SpeakerContext): string {
  const mxid = typeof speaker.mxid === 'string' ? speaker.mxid.trim() : '';
  if (mxid === '') return '';
  const name = typeof speaker.displayName === 'string' ? speaker.displayName.trim() : '';
  const display = name === '' || name === mxid ? mxid : name;
  return [
    '【对话者】',
    line('显示名', display),
    line('MXID', mxid),
    '（本段只说明本轮与你对话的人是谁，供你称呼与区分对话者；不要复述本段。）',
  ].join('\n');
}

/**
 * 把若干段文本拼成一条 system prompt：丢弃空段，段间空行分隔。
 * 合成单条 system message（部分 OpenAI 兼容上游只认首条 system），
 * 对话者段由调用方放在最前，四库块顺序沿用 `renderContextPrompt` 不变。
 */
export function composeSystemPrompt(...parts: string[]): string {
  return parts.filter((part) => part !== '').join('\n\n');
}
