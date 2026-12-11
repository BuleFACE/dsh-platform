/**
 * B33-I06 / B33-L03 · 命令信封校验（复用冻结 schema，不另立字段表）。
 *
 * 唯一真相：v1 `docs/design/schemas/b33-command-envelope.v1.json`（`schemaVersion=1.0`）、
 * v2 `docs/design/schemas/b33-command-envelope.v2.json`（`schemaVersion=2.0`）。本模块承载
 * draft-07 子集求值器（type / required / properties / additionalProperties /
 * items / enum / const / pattern / minLength / maxLength / minimum / maximum /
 * 本地 `$ref`）与跨字段语义补校（`type === command.<verb>`），判据与
 * `scripts/ci/validate-command-envelope.mjs` 一致；字段约束一律回 schema JSON。
 *
 * 双版本分流（契约 §三（三）v1 兼容读规则）：
 * - `1.0`：按 v1 schema 校验通过后，补齐 v2 新增必填项（domain/type/deadlineMs/caller/payload），
 *   记 `upgraded=true` 再执行；
 * - `2.0`：按 v2 schema 严格校验，缺必填即非法，不猜不补；
 * - 其余 / 缺省 `schemaVersion`：非法信封（TERM，不重试）。
 *
 * 分类口径（继承 I02，A2）：issues>0 => `invalid`；通过且带 `payload.dsh` =>
 * `valid`；通过但无 `payload.dsh` => `degraded`（显式降级，合法但不是失败）。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CommandEnvelope, EnvelopeStatus, ValidationIssue, ValidationResult } from './types.js';

/** v1 冻结 schema 的仓内相对路径（兼容旧导出，唯一真相文件之一）。 */
export const SCHEMA_PATH = 'docs/design/schemas/b33-command-envelope.v1.json';
/** v2 冻结 schema 的仓内相对路径。 */
export const SCHEMA_PATH_V2 = 'docs/design/schemas/b33-command-envelope.v2.json';

/** v1 兼容窗口补全口径：缺省超时（ms），与门面 `DEFAULT_DEADLINE_MS` 对齐。 */
export const DEFAULT_DEADLINE_MS = 120_000;
/** v1 兼容窗口补全口径：缺省审计主体 `{kind:'rest', id:'unknown'}`（记录并告警，不拒绝）。 */
export const DEFAULT_CALLER = { kind: 'rest', id: 'unknown' } as const;

/** 命令主题 orgId 字符集（契约 §一（3））：平台分配，调用方不得自定义。 */
export const ORG_ID_PATTERN = /^[a-z0-9-]{2,32}$/;

function repoRoot(): string {
  // src: <root>/packages/agentd/src；dist: <root>/packages/agentd/dist；上溯三级即仓根。
  return resolve(dirname(__filename), '..', '..', '..');
}

const cachedSchemas: Partial<Record<'1.0' | '2.0', Record<string, unknown>>> = {};

/** 读取并缓存冻结 schema JSON（运行期读文件，不内联字段表）。 */
export function loadEnvelopeSchema(version: '1.0' | '2.0' = '1.0'): Record<string, unknown> {
  const cached = cachedSchemas[version];
  if (cached !== undefined) return cached;
  const path = version === '2.0' ? SCHEMA_PATH_V2 : SCHEMA_PATH;
  const parsed = JSON.parse(readFileSync(resolve(repoRoot(), path), 'utf8')) as Record<string, unknown>;
  cachedSchemas[version] = parsed;
  return parsed;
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

/** 解析后的命令主题（四段新主题 / 三段旧主题兼容窗口）。 */
export interface ParsedCommandSubject {
  /** 主题 orgId；三段旧主题取部署默认组织。 */
  orgId: string;
  sessionId: string;
  verb: string;
  /** 三段旧主题兼容窗口接入（`dsh.cmd.<sid>.<verb>`）。 */
  legacy: boolean;
}

/**
 * 解析命令主题：
 * - 四段 `dsh.cmd.<orgId>.<sid>.<verb>`：校验 orgId 字符集 `[a-z0-9-]{2,32}`；
 * - 三段 `dsh.cmd.<sid>.<verb>`：兼容窗口接入，orgId 取部署默认组织；缺默认组织判非法；
 * - 其余形状（前缀不符 / 段数不对 / 空段）返回 `null`，按非法信封 TERM。
 */
export function parseCommandSubject(subject: string, defaultOrgId?: string): ParsedCommandSubject | null {
  const parts = subject.split('.');
  if (parts.length < 2 || parts[0] !== 'dsh' || parts[1] !== 'cmd') return null;

  if (parts.length === 5) {
    const orgId = parts[2] ?? '';
    const sessionId = parts[3] ?? '';
    const verb = parts[4] ?? '';
    if (!ORG_ID_PATTERN.test(orgId) || sessionId === '' || verb === '') return null;
    return { orgId, sessionId, verb, legacy: false };
  }

  if (parts.length === 4) {
    const sessionId = parts[2] ?? '';
    const verb = parts[3] ?? '';
    const orgId = defaultOrgId ?? '';
    if (sessionId === '' || verb === '') return null;
    if (orgId === '' || !ORG_ID_PATTERN.test(orgId)) return null;
    return { orgId, sessionId, verb, legacy: true };
  }

  return null;
}

/** v1 缺失补全（契约 §三（三）右侧列）：只补 v2 新增必填项，不改既有字段。 */
function upgradeV1(raw: Partial<CommandEnvelope>): CommandEnvelope {
  const verb = typeof raw.verb === 'string' ? raw.verb : '';
  const completed: Partial<CommandEnvelope> = {
    ...raw,
    domain: raw.domain ?? 'business',
    type: raw.type ?? `command.${verb}`,
    deadlineMs: raw.deadlineMs ?? DEFAULT_DEADLINE_MS,
    caller: raw.caller ?? { ...DEFAULT_CALLER },
    payload: raw.payload ?? {},
    upgraded: true,
  };
  // 必填项已由 v1 schema 校验通过，此处按 CommandEnvelope 收口类型。
  return completed as CommandEnvelope;
}

/**
 * 校验一条命令信封，按 `schemaVersion` 双版本分流：
 * - `1.0`：v1 schema 校验通过后补全 v2 必填项，记 `upgraded=true`；
 * - `2.0`：v2 schema 严格校验，不猜不补；
 * - 其余 / 缺省：非法信封。
 * 解析失败（非法 JSON / 非对象）按 `invalid` 返回，issues 记录解析错误。
 */
export function validateEnvelope(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  let raw: Partial<CommandEnvelope> | null = null;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input) as Partial<CommandEnvelope>;
    } catch (error) {
      pushIssue(issues, '/', `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    raw = (input ?? null) as Partial<CommandEnvelope> | null;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      pushIssue(issues, '/', '信封不是对象');
    }
  }

  if (issues.length > 0 || raw === null) {
    return { status: 'invalid', issues, upgraded: false, envelope: null };
  }

  const version = raw.schemaVersion;
  if (version === '1.0') {
    const schema = loadEnvelopeSchema('1.0');
    validate(schema, raw, '', schema, issues);
    semanticChecks(raw, issues);
    if (issues.length > 0) return { status: 'invalid', issues, upgraded: false, envelope: null };
    const envelope = upgradeV1(raw);
    return { status: classify(envelope, issues), issues, upgraded: true, envelope };
  }

  if (version === '2.0') {
    const schema = loadEnvelopeSchema('2.0');
    validate(schema, raw, '', schema, issues);
    semanticChecks(raw, issues);
    if (issues.length > 0) return { status: 'invalid', issues, upgraded: false, envelope: null };
    const envelope = raw as CommandEnvelope;
    return { status: classify(envelope, issues), issues, upgraded: false, envelope };
  }

  pushIssue(issues, '/schemaVersion', `不支持的 schemaVersion: ${String(version)}`);
  return { status: 'invalid', issues, upgraded: false, envelope: null };
}
