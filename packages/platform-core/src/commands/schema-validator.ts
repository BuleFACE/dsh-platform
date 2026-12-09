/**
 * B33-I08 · 命令信封 v1 校验（复用冻结 schema，不另立字段表）。
 *
 * 唯一真相：`docs/design/schemas/b33-command-envelope.v1.json`（draft-07，
 * `schemaVersion=1.0`，`additionalProperties:false`）。本模块承载 draft-07 子集求值器
 * （type / required / properties / additionalProperties / items / enum / pattern /
 * minLength / maxLength / minimum）与跨字段语义补校（`type === command.<verb>`），
 * 判据与 `scripts/ci/validate-command-envelope.mjs`、agentd `envelope.ts` 一致；
 * 字段约束一律回 schema JSON，不在代码里复述。
 *
 * 边界：本校验只判"信封合不合法"；`payload.dsh` 缺失属于合法降级（degraded），
 * 不是 invalid——读侧按显式降级处理，不补造、不抛未捕获错误。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** 冻结 schema 的仓内相对路径（唯一真相文件）。 */
export const COMMAND_SCHEMA_PATH = 'docs/design/schemas/b33-command-envelope.v1.json';

/** 旧口径：src/dist 源码树布局下，上溯四级即仓根。 */
function legacyRepoRoot(): string {
  return resolve(dirname(__filename), '..', '..', '..', '..');
}

/**
 * 定位 schema 文件：从产物所在目录逐级上溯，找首个含 `docs/design/schemas/` 标记的祖先目录。
 * 同时覆盖源码树布局（`<root>/packages/platform-core/dist/commands`）与镜像扁平布局
 * （`/app/dist/commands`，schema 由 Dockerfile 拷到 `/app/docs/design/schemas/`）；找不到再回退旧四级上溯。
 */
function resolveSchemaPath(): string {
  let cursor = dirname(__filename);
  for (;;) {
    const candidate = resolve(cursor, COMMAND_SCHEMA_PATH);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(cursor, '..');
    if (parent === cursor) break;
    cursor = parent;
  }
  return resolve(legacyRepoRoot(), COMMAND_SCHEMA_PATH);
}

let cachedSchema: Record<string, unknown> | null = null;

/** 读取并缓存冻结 schema JSON（运行期读文件，不内联字段表）。 */
export function loadCommandSchema(): Record<string, unknown> {
  if (cachedSchema === null) {
    cachedSchema = JSON.parse(readFileSync(resolveSchemaPath(), 'utf8')) as Record<string, unknown>;
  }
  return cachedSchema;
}

export interface CommandValidationIssue {
  path: string;
  message: string;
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

function pushIssue(issues: CommandValidationIssue[], path: string, message: string): void {
  issues.push({ path: path || '/', message });
}

function validate(
  schemaNode: SchemaNode,
  value: unknown,
  at: string,
  rootSchema: SchemaNode,
  issues: CommandValidationIssue[],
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
function semanticChecks(envelope: Partial<Record<string, unknown>>, issues: CommandValidationIssue[]): void {
  const verb = envelope?.verb;
  if (typeof verb === 'string' && typeof envelope.type === 'string' && envelope.type !== `command.${verb}`) {
    pushIssue(issues, '/type', `应与 verb 一致，期望 command.${verb}，实际 ${envelope.type}`);
  }
}

export interface CommandValidationResult {
  /** `ok=false` 即 invalid；`ok=true` 含 valid 与 degraded（无 `payload.dsh`）两种合法态。 */
  ok: boolean;
  issues: readonly CommandValidationIssue[];
}

/**
 * 校验一条命令信封。`schema` 可注入（测试用）；默认读仓内冻结 schema。
 * 非对象输入按 invalid 返回，issues 记录原因。
 */
export function validateCommandEnvelope(input: unknown, schema?: Record<string, unknown>): CommandValidationResult {
  const issues: CommandValidationIssue[] = [];
  const envelope = (input ?? null) as Partial<Record<string, unknown>> | null;
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    pushIssue(issues, '/', '信封不是对象');
    return { ok: false, issues };
  }
  const rootSchema = schema ?? loadCommandSchema();
  validate(rootSchema, envelope, '', rootSchema, issues);
  semanticChecks(envelope, issues);
  return { ok: issues.length === 0, issues };
}
