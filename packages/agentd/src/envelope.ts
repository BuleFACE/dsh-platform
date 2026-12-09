/**
 * B33-I06 · 命令信封校验（复用冻结 schema，不另立字段表）。
 *
 * 唯一真相：`docs/design/schemas/b33-command-envelope.v1.json`（draft-07，
 * `schemaVersion=1.0`，`additionalProperties:false`）。本模块只承载
 * draft-07 子集求值器（type / required / properties / additionalProperties /
 * items / enum / const / pattern / minLength / maxLength / minimum / maximum /
 * 本地 `$ref`）与跨字段语义补校（`type === command.<verb>`），判据与
 * `scripts/ci/validate-command-envelope.mjs` 一致；字段约束一律回 schema JSON。
 *
 * 分类口径（继承 I02，A2）：issues>0 => `invalid`；通过且带 `payload.dsh` =>
 * `valid`；通过但无 `payload.dsh` => `degraded`（显式降级，合法但不是失败）。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CommandEnvelope, EnvelopeStatus, ValidationIssue, ValidationResult } from './types.js';

/** 冻结 schema 的仓内相对路径（唯一真相文件）。 */
export const SCHEMA_PATH = 'docs/design/schemas/b33-command-envelope.v1.json';

function repoRoot(): string {
  // src: <root>/packages/agentd/src；dist: <root>/packages/agentd/dist；上溯三级即仓根。
  return resolve(dirname(__filename), '..', '..', '..');
}

let cachedSchema: Record<string, unknown> | null = null;

/** 读取并缓存冻结 schema JSON（运行期读文件，不内联字段表）。 */
export function loadEnvelopeSchema(): Record<string, unknown> {
  if (cachedSchema === null) {
    cachedSchema = JSON.parse(readFileSync(resolve(repoRoot(), SCHEMA_PATH), 'utf8')) as Record<string, unknown>;
  }
  return cachedSchema;
}

type SchemaNode = Record<string, unknown>;

function resolveRef(rootSchema: SchemaNode, ref: string): SchemaNode {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new Error(`只支持本地 $ref（#/...），收到: ${String(ref)}`);
  }
  let node: unknown = rootSchema;
  for (const rawSeg of ref.slice(2).split('/')) {
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    node = (node as SchemaNode)?.[seg];
    if (node === undefined) throw new Error(`$ref 解析失败: ${ref}`);
  }
  return node as SchemaNode;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

function pushIssue(issues: ValidationIssue[], path: string, message: string): void {
  issues.push({ path: path || '/', message });
}

function validate(
  schemaNode: SchemaNode,
  value: unknown,
  at: string,
  rootSchema: SchemaNode,
  issues: ValidationIssue[],
): void {
  let node = schemaNode;
  if (node && typeof node.$ref === 'string') node = resolveRef(rootSchema, node.$ref);
  if (!node || typeof node !== 'object') return;

  const typeField = node.type;
  if (typeField !== undefined) {
    const expected = Array.isArray(typeField) ? (typeField as string[]) : [typeField as string];
    if (!expected.some((t) => matchesType(value, t))) {
      pushIssue(issues, at, `type 应为 ${expected.join('|')}，实际 ${typeOf(value)}`);
      return; // 类型不对就停在这一层，避免级联噪声
    }
  }

  if (Array.isArray(node.enum)) {
    const hit = (node.enum as unknown[]).some((candidate) => JSON.stringify(candidate) === JSON.stringify(value));
    if (!hit) pushIssue(issues, at, `取值不在闭集 ${JSON.stringify(node.enum)} 内（实际 ${JSON.stringify(value)}）`);
  }
  if (node.const !== undefined && JSON.stringify(node.const) !== JSON.stringify(value)) {
    pushIssue(issues, at, `应为常量 ${JSON.stringify(node.const)}`);
  }

  if (typeof value === 'string') {
    if (typeof node.pattern === 'string' && !new RegExp(node.pattern).test(value)) {
      pushIssue(issues, at, `不匹配 pattern ${node.pattern}`);
    }
    if (typeof node.minLength === 'number' && value.length < node.minLength) {
      pushIssue(issues, at, `长度小于 minLength ${node.minLength}`);
    }
    if (typeof node.maxLength === 'number' && value.length > node.maxLength) {
      pushIssue(issues, at, `长度大于 maxLength ${node.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof node.minimum === 'number' && value < node.minimum) {
      pushIssue(issues, at, `小于 minimum ${node.minimum}`);
    }
    if (typeof node.maximum === 'number' && value > node.maximum) {
      pushIssue(issues, at, `大于 maximum ${node.maximum}`);
    }
  }

  if (Array.isArray(value) && node.items) {
    value.forEach((item, index) => validate(node.items as SchemaNode, item, `${at}/${index}`, rootSchema, issues));
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(node.required)) {
      for (const key of node.required as string[]) {
        if (!(key in record)) pushIssue(issues, at, `缺少必填字段 ${key}`);
      }
    }
    const props = (node.properties ?? {}) as SchemaNode;
    for (const [key, child] of Object.entries(record)) {
      const childPath = `${at}/${key}`;
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validate(props[key] as SchemaNode, child, childPath, rootSchema, issues);
      } else if (node.additionalProperties === false) {
        pushIssue(issues, at, `不允许的字段 ${key}（顶层字段集合已冻结，新增字段只能加在 payload 内）`);
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        validate(node.additionalProperties as SchemaNode, child, childPath, rootSchema, issues);
      }
    }
  }
}

/** 跨字段语义补校：`type` 必须等于 `command.<verb>`（JSON Schema 子集不表达跨字段相等）。 */
function semanticChecks(envelope: Partial<CommandEnvelope>, issues: ValidationIssue[]): void {
  const verb = envelope?.verb;
  if (typeof verb === 'string' && typeof envelope.type === 'string' && envelope.type !== `command.${verb}`) {
    pushIssue(issues, '/type', `应与 verb 一致，期望 command.${verb}，实际 ${envelope.type}`);
  }
}

function classify(envelope: Partial<CommandEnvelope>, issues: ValidationIssue[]): EnvelopeStatus {
  if (issues.length > 0) return 'invalid';
  return envelope?.payload?.dsh ? 'valid' : 'degraded';
}

/**
 * 校验一条命令信封。`schema` 可注入（测试用）；默认读仓内冻结 schema。
 * 解析失败（非法 JSON）按 `invalid` 返回，issues 记录解析错误。
 */
export function validateEnvelope(input: unknown, schema?: Record<string, unknown>): ValidationResult {
  const issues: ValidationIssue[] = [];
  let envelope: Partial<CommandEnvelope> | null = null;
  if (typeof input === 'string') {
    try {
      envelope = JSON.parse(input) as Partial<CommandEnvelope>;
    } catch (error) {
      pushIssue(issues, '/', `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    envelope = (input ?? null) as Partial<CommandEnvelope> | null;
    if (envelope === null || typeof envelope !== 'object') {
      pushIssue(issues, '/', '信封不是对象');
    }
  }
  if (issues.length === 0 && envelope !== null) {
    validate(schema ?? loadEnvelopeSchema(), envelope, '', schema ?? loadEnvelopeSchema(), issues);
    semanticChecks(envelope, issues);
  }
  return { status: classify(envelope ?? {}, issues), issues };
}
