#!/usr/bin/env node
/**
 * B33 命令信封校验门（G-4 / L01 双版本）：v1 样例与 v2 样例分别成组校验。
 *
 * 零三方依赖（只用 node 内置模块），可直接在 CI 的纯 node 环境跑。
 * 两条命令分别校验 v1 / v2 样例（不带参数即 v1）：
 *   node scripts/ci/validate-command-envelope.mjs
 *   node scripts/ci/validate-command-envelope.mjs \
 *     --schema docs/design/schemas/b33-command-envelope.v2.json \
 *     --samples docs/design/schemas/samples-v2
 * 可选参数：
 *   --schema <file>   默认 docs/design/schemas/b33-command-envelope.v1.json
 *   --samples <dir>   默认 docs/design/schemas/samples
 *
 * 校验分两层：
 *   1) JSON Schema（draft-07 子集：type/required/properties/additionalProperties/
 *      items/enum/const/pattern/minLength/maxLength/minimum/maximum/$ref，够本 schema 用）；
 *   2) 语义补校：type 必须等于 command.<verb>（JSON Schema 子集不表达跨字段相等）。
 * 结果分类：schema 不通过 => invalid；命令信封通过且带 payload.dsh => valid；
 *           通过但无 payload.dsh => degraded（BD36 显式降级，合法但不是失败）。
 * 反向交互样例（schema.definitions.interactionRequest）不属命令信封：issues=0 即 valid。
 * 任一样例的实际结果与期望不一致，退出码 1。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_SCHEMA = 'docs/design/schemas/b33-command-envelope.v1.json';
const DEFAULT_SAMPLES = 'docs/design/schemas/samples';

// 每条样例的期望结果。新增样例必须在此登记，否则按未登记处理并判失败（防止样例悄悄变成摆设）。
// 条目形态：'文件名': 'valid' | 'degraded' | 'invalid'；
// 反向交互信封走 schema.definitions 子节点，用 { expect, def } 登记。
const EXPECT = {
  // —— v1 命令信封（samples/，v1 schema）——
  'envelope-valid.json': 'valid',
  'envelope-degraded.json': 'degraded',
  'envelope-invalid.json': 'invalid',
  // B33-I05：命令 verb 样例（turn / close / resume），均为合法且带 payload.dsh。
  'command-turn.json': 'valid',
  'command-close.json': 'valid',
  'command-resume.json': 'valid',
  // —— v2 命令信封（samples-v2/，v2 schema）——
  // 两条命令样例均未带 payload.dsh，按 BD36 二分规则判 degraded（合法、不可 seam 回放）。
  'v2-command-turn.json': 'degraded',
  'v2-command-cancel.json': 'degraded',
  // 反向请求信封：校验节点取 definitions.interactionRequest，issues=0 即 valid。
  'v2-interaction-request.json': { expect: 'valid', def: 'interactionRequest' },
};

function entryOf(file) {
  const raw = EXPECT[file];
  if (raw === undefined) return undefined;
  return typeof raw === 'string' ? { expect: raw, def: undefined } : raw;
}

function parseArgs(argv) {
  const opts = { schema: DEFAULT_SCHEMA, samples: DEFAULT_SAMPLES };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--schema' && argv[i + 1]) {
      opts.schema = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--samples' && argv[i + 1]) {
      opts.samples = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      process.stdout.write('用法: node scripts/ci/validate-command-envelope.mjs [--schema <file>] [--samples <dir>]\n');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${argv[i]}`);
    }
  }
  return opts;
}

function resolveRef(schema, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new Error(`只支持本地 $ref（#/...），收到: ${String(ref)}`);
  }
  let node = schema;
  for (const rawSeg of ref.slice(2).split('/')) {
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node?.[seg];
    if (node === undefined) throw new Error(`$ref 解析失败: ${ref}`);
  }
  return node;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

function pushIssue(issues, path, message) {
  issues.push({ path: path || '/', message });
}

function validate(schemaNode, value, at, rootSchema, issues) {
  let node = schemaNode;
  if (node && node.$ref) node = resolveRef(rootSchema, node.$ref);
  if (!node || typeof node !== 'object') return;

  if (node.type !== undefined) {
    const expected = Array.isArray(node.type) ? node.type : [node.type];
    if (!expected.some((t) => matchesType(value, t))) {
      pushIssue(issues, at, `type 应为 ${expected.join('|')}，实际 ${typeOf(value)}`);
      return; // 类型不对就停在这一层，避免级联噪声
    }
  }

  if (Array.isArray(node.enum)) {
    const hit = node.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value));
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
    value.forEach((item, index) => validate(node.items, item, `${at}/${index}`, rootSchema, issues));
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        if (!(key in value)) pushIssue(issues, at, `缺少必填字段 ${key}`);
      }
    }
    const props = node.properties || {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${at}/${key}`;
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validate(props[key], child, childPath, rootSchema, issues);
      } else if (node.additionalProperties === false) {
        pushIssue(issues, at, `不允许的字段 ${key}（顶层字段集合已冻结，新增字段只能加在 payload 内）`);
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        validate(node.additionalProperties, child, childPath, rootSchema, issues);
      }
    }
  }
}

function semanticChecks(envelope, issues) {
  const verb = envelope?.verb;
  // type 与 verb 必须一致；verb 本身不合法时也照报（两条缺陷各自可见）。
  if (typeof verb === 'string' && typeof envelope.type === 'string' && envelope.type !== `command.${verb}`) {
    pushIssue(issues, '/type', `应与 verb 一致，期望 command.${verb}，实际 ${envelope.type}`);
  }
}

function classify(envelope, issues, def) {
  if (issues.length > 0) return 'invalid';
  if (def) return 'valid'; // 反向交互信封无 payload.dsh 概念
  return envelope?.payload?.dsh ? 'valid' : 'degraded';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const schemaPath = resolve(REPO_ROOT, opts.schema);
  const samplesDir = resolve(REPO_ROOT, opts.samples);
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));

  const files = readdirSync(samplesDir).filter((name) => name.endsWith('.json')).sort();
  if (files.length === 0) {
    process.stdout.write(`FAIL  样例目录为空: ${samplesDir}\n`);
    process.exit(1);
  }

  process.stdout.write(`schema : ${opts.schema}\n`);
  process.stdout.write(`samples: ${opts.samples}\n\n`);

  let failures = 0;
  for (const file of files) {
    const entry = entryOf(file);
    let envelope = null;
    const issues = [];
    try {
      envelope = JSON.parse(readFileSync(join(samplesDir, file), 'utf8'));
    } catch (error) {
      pushIssue(issues, '/', `JSON 解析失败: ${error.message}`);
    }
    if (issues.length === 0) {
      const node = entry?.def ? schema.definitions[entry.def] : schema;
      validate(node, envelope, '', schema, issues);
      if (!entry?.def) semanticChecks(envelope, issues);
    }
    const got = classify(envelope, issues, entry?.def);
    const registered = entry !== undefined;
    const ok = registered && got === entry.expect;
    if (!ok) failures += 1;

    const verdict = ok ? 'PASS' : 'FAIL';
    const tail = registered ? `expected=${entry.expect} got=${got}` : 'expected=<未登记> got=' + got;
    process.stdout.write(`${verdict}  ${file.padEnd(26)} ${tail}  issues=${issues.length}\n`);
    for (const issue of issues) {
      process.stdout.write(`        - ${issue.path}: ${issue.message}\n`);
    }
  }

  const total = files.length;
  const passed = total - failures;
  process.stdout.write(`\n${passed}/${total} 样例符合预期\n`);
  if (failures > 0) {
    process.stdout.write('G-4 判据：schema 可校验登记样例 —— FAIL\n');
    process.exit(1);
  }
  process.stdout.write('G-4 判据：schema 可校验登记样例（valid / degraded / invalid 各型）—— PASS\n');
}

main();
