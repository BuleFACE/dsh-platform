/**
 * 上下文视图压缩：只作用于“送入模型的上下文视图”，产出新的视图对象。
 *
 * 硬约束：压缩器不持有任何仓储 / Mongo 引用，绝不回写 LibreChat Mongo 或四库仓库；
 * 落库仍由显式的写入端口完成。
 */
import type { MergedEntry, ResolvedParam } from '../fourlib/fourlib.types.js';
import type { ContextView, ContextViewConflict } from './context-view.js';
import type { MemoryRecallHit } from './ports.js';

export interface CompressOptions {
  maxMemory?: number;
  maxKnowledge?: number;
  maxRules?: number;
  maxValueChars?: number;
}

function truncate(value: string, maxChars?: number): string {
  if (!maxChars || value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}…`;
}

function trimEntry(entry: MergedEntry, maxValueChars?: number): MergedEntry {
  return {
    ...entry,
    active: { ...entry.active, value: truncate(entry.active.value, maxValueChars) },
    layers: entry.layers.map((l) => ({ ...l, resource: { ...l.resource, value: truncate(l.resource.value, maxValueChars) } })),
  };
}

export function compressView(view: ContextView, options: CompressOptions = {}): ContextView {
  const memory: MemoryRecallHit[] = view.memory
    .slice(0, options.maxMemory)
    .map((h) => ({ ...h, value: truncate(h.value, options.maxValueChars) }));
  const knowledge = view.knowledge
    .slice(0, options.maxKnowledge)
    .map((e) => trimEntry(e, options.maxValueChars));
  const rules = view.rules
    .slice(0, options.maxRules)
    .map((e) => trimEntry(e, options.maxValueChars));
  const keptKeys = new Set([...knowledge.map((e) => e.key), ...rules.map((e) => e.key)]);
  const conflicts: ContextViewConflict[] = view.conflicts.filter((c) => keptKeys.has(c.key));
  const params: ResolvedParam[] = view.params;

  return { context: view.context, memory, knowledge, rules, params, conflicts };
}
