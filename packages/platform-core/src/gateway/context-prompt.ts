/**
 * 四库上下文 → 引擎 system prompt。
 *
 * 只做文本拼装，不做检索、不落库；值已由 compressor 截断。
 * 输出固定中文分隔，便于审计与端到端断言；空视图返回空串（不注入空 system）。
 */
import type { ContextView } from './context-view.js';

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
