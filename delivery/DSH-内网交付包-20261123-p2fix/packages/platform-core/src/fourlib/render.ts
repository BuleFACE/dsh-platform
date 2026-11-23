/**
 * 最小模板 token 渲染。
 *
 * 渲染语法：`{{param:key}}`，key 允许字母、数字、`_`、`-`、`.`。
 * - 取值来自参数解析结果（`resolveParams`），解析结果已按上下文做过作用域隔离，
 *   渲染器本身只接收当前上下文可见的参数表，不会访问其他用户/项目的参数；
 * - 未命中 key 的处理策略 `onMissing`：
 *   - `keep`（默认）：原样保留占位符，key 记入 `missing`；
 *   - `empty`：替换为空串，key 记入 `missing`；
 *   - `throw`：抛 `FourLibValidationError`（reason = missing-param）。
 * - 形如 `{{param:}}`、`{{other:x}}` 的非法/未知占位不匹配本语法，原样保留。
 */
import { FourLibValidationError, type ResolvedParam } from './fourlib.types.js';

const TOKEN_RE = /\{\{param:([A-Za-z0-9_.-]+)\}\}/g;

export type MissingTokenPolicy = 'keep' | 'empty' | 'throw';

export interface RenderOptions {
  onMissing?: MissingTokenPolicy;
}

export interface RenderResult {
  text: string;
  missing: string[];
}

function toValueMap(params: Map<string, ResolvedParam> | Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  if (params instanceof Map) {
    for (const [key, entry] of params) map.set(key, entry.value);
  } else {
    for (const [key, value] of Object.entries(params)) map.set(key, value);
  }
  return map;
}

export function renderTemplate(
  template: string,
  params: Map<string, ResolvedParam> | Record<string, string>,
  options: RenderOptions = {},
): RenderResult {
  const policy: MissingTokenPolicy = options.onMissing ?? 'keep';
  const values = toValueMap(params);
  const missing: string[] = [];

  const text = template.replace(TOKEN_RE, (placeholder, key: string) => {
    const hit = values.get(key);
    if (hit !== undefined) return hit;
    missing.push(key);
    switch (policy) {
      case 'empty':
        return '';
      case 'throw':
        throw new FourLibValidationError(`缺少参数: ${key}`, 'param');
      case 'keep':
      default:
        return placeholder;
    }
  });

  return { text, missing };
}
