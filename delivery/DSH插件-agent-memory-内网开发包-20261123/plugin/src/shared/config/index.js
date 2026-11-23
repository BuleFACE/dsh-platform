/**
 * 配置加载 → 深合并 → schema 校验 → 不可变对象（设计 §3.1 / §3.3）。
 *
 * 生效优先级（高 → 低）：DSH patch 行 `config:` ＞ 运行期侧车 `<configDir>/plugin.yaml`
 * ＞ 包内 `config/base.yaml`。侧车文件每轮 stat+read，不缓存旧值（设计 §3.1 / F §Q8）。
 *
 * 本模块不做 `${ENV}` 插值；环境变量只能由 DSH loader 在 `!!js` 表达式内求值后传入
 * （F §Q7），本层不扩展任何自定义插值机制。
 */
import { CONFIG_SCHEMA } from "./schema.js";
import { resolvePackagePath, resolveSidecarPath } from "../types.js";

/** 解析报错的统一前缀。 */
const PREFIX = "[memory-plugin]";

function fail(message) {
  return new Error(message);
}

/* -------------------------------------------------------------------------- */
/* 极简 YAML 子集解析（仅覆盖本包 base.yaml 所需：嵌套 map + 标量；纯 JS 零依赖） */
/* -------------------------------------------------------------------------- */

function parseScalar(raw) {
  const text = raw.trim();
  if (text === "" || text === "~" || text === "null") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d*\.\d+$/.test(text)) return Number(text);
  return text;
}

/**
 * 解析受约束的 YAML 子集为普通对象。
 * 不支持：行内序列/映射、多文档、锚点、转义字符串内的复杂结构（本包配置不需要）。
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseYaml(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  const lines = String(text ?? "").split(/\r?\n/);
  for (const rawLine of lines) {
    const noComment = stripComment(rawLine);
    if (noComment.trim() === "") continue;
    const indent = noComment.match(/^\s*/)[0].length;
    const line = noComment.trim();
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().replace(/^['"]|['"]$/g, "");
    const value = line.slice(colon + 1).trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].node;
    if (value === "") {
      parent[key] = {};
      stack.push({ indent, node: parent[key] });
    } else {
      parent[key] = parseScalar(value);
    }
  }
  return root;
}

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

/* -------------------------------------------------------------------------- */
/* 深合并与校验 */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [key, src] of Object.entries(source ?? {})) {
    if (isPlainObject(src) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], src);
    } else {
      out[key] = src;
    }
  }
  return out;
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function issue(path, message) {
  return { path, message: `${PREFIX} ${message}` };
}

function validateNode(schemaNode, value, path, issues) {
  if (schemaNode.t === "object") {
    if (!isPlainObject(value)) {
      issues.push(issue(path, `config key "${path.join(".") || "<root>"}" expected object, got ${typeOf(value)}`));
      return;
    }
    for (const key of Object.keys(value)) {
      if (!(key in schemaNode.children)) {
        issues.push(issue([...path, key], `unknown config key "${[...path, key].join(".")}"`));
      }
    }
    for (const [childKey, childSchema] of Object.entries(schemaNode.children)) {
      if (childKey in value) {
        validateNode(childSchema, value[childKey], [...path, childKey], issues);
      }
    }
    return;
  }

  if (value === undefined) return; // 缺省由 base.yaml 提供；缺侧车时调用方按降级处理

  const dotted = path.join(".");
  switch (schemaNode.t) {
    case "bool":
      if (typeof value !== "boolean") {
        issues.push(issue(path, `config key "${dotted}" expected bool, got ${typeOf(value)}`));
      }
      return;
    case "int":
      if (!Number.isInteger(value)) {
        issues.push(issue(path, `config key "${dotted}" expected int, got ${typeOf(value)}`));
      } else if (value < schemaNode.min || value > schemaNode.max) {
        issues.push(issue(path, `config key "${dotted}" out of range: ${value}, allowed ${schemaNode.min}..${schemaNode.max}`));
      }
      return;
    case "number":
      if (typeof value !== "number" || Number.isNaN(value)) {
        issues.push(issue(path, `config key "${dotted}" expected number, got ${typeOf(value)}`));
      } else if (value < schemaNode.min || value > schemaNode.max) {
        issues.push(issue(path, `config key "${dotted}" out of range: ${value}, allowed ${schemaNode.min}..${schemaNode.max}`));
      }
      return;
    case "string":
      if (typeof value !== "string") {
        issues.push(issue(path, `config key "${dotted}" expected string, got ${typeOf(value)}`));
      }
      return;
    case "enum":
      if (!schemaNode.enum.includes(value)) {
        issues.push(issue(path, `config key "${dotted}" invalid enum: ${JSON.stringify(value)}, allowed [${schemaNode.enum.join(", ")}]`));
      }
      return;
    default:
      return;
  }
}

function freezeDeep(value) {
  if (!isPlainObject(value)) return value;
  for (const key of Object.keys(value)) freezeDeep(value[key]);
  return Object.freeze(value);
}

/** 收集配置校验问题（Standard Schema issue：path 为数组，message 为文案）。 */
function collectIssues(merged) {
  const issues = [];
  validateNode({ t: "object", children: CONFIG_SCHEMA }, merged ?? {}, [], issues);

  // 跨字段校验：各库额度 ≤ 总预算（§3.2）
  const budget = merged?.budget;
  if (isPlainObject(budget) && Number.isInteger(budget.totalTokens)) {
    for (const key of ["memoryTokens", "knowledgeTokens", "rulesTokens", "paramsTokens"]) {
      if (Number.isInteger(budget[key]) && budget[key] > budget.totalTokens) {
        issues.push(
          issue(["budget", key], `config key "budget.${key}" out of range: ${budget[key]}, allowed 0..${budget.totalTokens}`),
        );
      }
    }
  }
  return issues;
}

/**
 * 合并并校验配置。
 * @param {Record<string, unknown>} patch DSH patch 行 config（最高优先级）
 * @param {{ base?: Record<string,unknown>, overlay?: Record<string,unknown> }} sources
 * @returns {Readonly<Record<string, unknown>>} 冻结后的配置
 * @throws {Error} 任一校验失败即 fail-fast（启动致命错误，§3.3）
 */
export function loadConfig(patch = {}, { base = {}, overlay = {} } = {}) {
  const merged = deepMerge(deepMerge(base, overlay), patch);
  const issues = collectIssues(merged);
  if (issues.length > 0) {
    throw fail(issues.map((i) => i.message).join("; "));
  }
  return freezeDeep(merged);
}

/**
 * Standard Schema v1 同步校验（D2）：宿主 cordis `resolveConfig` 调用
 * `Config["~standard"].validate(config)`，要求**同步**返回 `{value}` 或 `{issues}`，
 * 不允许 Promise。issues 元素形如 `{path: string[], message: string}`。
 * @param {unknown} input
 * @returns {{ value: Readonly<Record<string, unknown>> } | { issues: Array<{path: string[], message: string}> }}
 */
export function standardValidate(input) {
  if (!isPlainObject(input)) {
    return { issues: [{ path: [], message: `${PREFIX} config root must be an object, got ${typeOf(input)}` }] };
  }
  const issues = collectIssues(input);
  if (issues.length > 0) {
    return { issues };
  }
  return { value: freezeDeep(input) };
}

/**
 * 每轮读取侧车 YAML（stat+read，不缓存）。文件缺失返回 null；解析失败抛出带 CARRIER 类错误。
 * @param {object} io
 * @param {import('node:fs')} io.fs
 * @param {string} io.filePath
 * @returns {{ text: string, mtimeMs: number, data: Record<string,unknown> } | null}
 */
export function readSidecarYaml({ fs, filePath }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const text = fs.readFileSync(filePath, "utf8");
  return { text, mtimeMs: stat.mtimeMs, data: parseYaml(text) };
}

/**
 * 侧车路径归一（D3/D4）：绝对路径原样使用；相对路径统一相对**包目录**解析，
 * 不依赖进程 cwd。`scopeCarrier.path` 作为 `configDir` 的子路径，只拼一次，
 * 杜绝 `<configDir>/<configDir>/scope.json` 的二次拼接。
 * @param {Readonly<Record<string, unknown>>} cfg 已冻结运行配置
 * @param {{ packageDir: string }} io
 * @returns {Readonly<Record<string, unknown>>}
 */
export function resolveSidecarConfig(cfg, { packageDir }) {
  const configDir = resolvePackagePath(packageDir, cfg.configDir);
  const resolved = {
    ...cfg,
    configDir,
    prompts: { ...cfg.prompts, dir: resolvePackagePath(packageDir, cfg.prompts.dir) },
    scopeCarrier: {
      ...cfg.scopeCarrier,
      path: resolveSidecarPath(configDir, cfg.scopeCarrier.path),
    },
    write: { ...cfg.write, queuePath: resolvePackagePath(packageDir, cfg.write.queuePath) },
    observability: {
      ...cfg.observability,
      auditPath: resolvePackagePath(packageDir, cfg.observability.auditPath),
      metricsPath: resolvePackagePath(packageDir, cfg.observability.metricsPath),
    },
  };
  return freezeDeep(resolved);
}
