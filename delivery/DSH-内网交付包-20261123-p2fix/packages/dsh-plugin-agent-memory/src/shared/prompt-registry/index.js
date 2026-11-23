/**
 * 提示词模板注册表（设计 §6）。
 *
 * - 模板清单（id → 文件）来自包内 `prompts/manifest.json`，每轮 stat+read；
 * - Q1：manifest 是变量 schema 的唯一准绳，条目形如
 *   `{id, version, file, required[], optional[], output:{format:"json", schema:{...}}}`；
 *   文件头注释仅做版本交叉校验，required/optional/输出 schema 以 manifest 为准；
 * - 加载期校验：缺变量声明、版本不一致、输出 schema 非法、正文占位符未声明，均报错；
 * - 配置 `prompts.version` 非空时与 manifest 版本比对，不一致即拒绝启用该阶段；
 * - 渲染缺必填变量抛错，禁止运行时静默填空（§6.2）。
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "[memory-plugin]";
const HEADER_RE = /<!--([\s\S]*?)-->/;
const PLACEHOLDER_RE = /\{\{\s*#?if\s+([a-zA-Z0-9_]+)\s*\}\}|\{\{\s*([a-zA-Z0-9_]+)\s*\}\}|\{\{\s*\/if\s*\}\}/g;

/** 解析模板头部注释（仅用于版本交叉校验；变量声明以 manifest 为准）。 */
export function parseHeader(text) {
  const match = text.match(HEADER_RE);
  if (!match) throw new Error(`${PREFIX} prompt header missing: expected <!-- version/required/optional --> block`);
  const header = match[1];
  const get = (key) => {
    const line = header.split(/\r?\n/).find((l) => l.trim().startsWith(`${key}:`));
    if (!line) return null;
    return line.slice(line.indexOf(":") + 1).trim();
  };
  const version = get("version");
  if (!version) throw new Error(`${PREFIX} prompt header missing version`);
  return { version };
}

function splitList(value) {
  if (!value) return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/** 提取正文内全部普通占位符变量名（不含 #if 指令）。 */
export function bodyPlaceholders(body) {
  const names = new Set();
  for (const m of body.matchAll(PLACEHOLDER_RE)) {
    if (m[2]) names.add(m[2]);
  }
  return names;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asStringArray(value, label) {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`${PREFIX} manifest entry "${label}" must declare string array ${label}`);
  }
  return value;
}

/** 校验单条 manifest 条目结构（Q1 加载期报错）。 */
function validateEntry(entry, index) {
  const label = entry?.id ?? `#${index}`;
  if (!isPlainObject(entry)) throw registryMismatch(label, "entry must be an object");
  if (typeof entry.id !== "string" || !entry.id) throw registryMismatch(label, "id must be a non-empty string");
  if (typeof entry.file !== "string" || !entry.file) throw registryMismatch(label, "file must be a non-empty string");
  if (typeof entry.version !== "string" || !entry.version) throw registryMismatch(label, "version must be a non-empty string");
  const required = asStringArray(entry.required ?? [], "required");
  const optional = asStringArray(entry.optional ?? [], "optional");
  if (!isPlainObject(entry.output) || entry.output.format !== "json") {
    throw registryMismatch(label, 'output.format must be "json"');
  }
  if (!isPlainObject(entry.output.schema) || !isPlainObject(entry.output.schema.properties)) {
    throw registryMismatch(label, "output.schema must be an object with properties");
  }
  return { ...entry, required, optional };
}

/**
 * 加载整个模板清单。
 * @param {object} io
 * @param {string} io.dir prompts 目录
 * @param {string} [io.expectedVersion] 配置 `prompts.version`，空串 = 不比对
 * @param {import('node:fs')} [io.fs] 可注入文件系统（测试用）
 * @returns {Map<string, {id:string, file:string, version:string, required:string[], optional:string[], output:object, body:string}>}
 */
export function loadRegistry({ dir, expectedVersion = "", fs = { readFileSync, statSync } }) {
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const templates = new Map();
  for (const rawEntry of manifest.templates ?? []) {
    const entry = validateEntry(rawEntry, templates.size);
    const filePath = join(dir, entry.file);
    fs.statSync(filePath); // stat+read，文件缺失直接抛错
    const text = fs.readFileSync(filePath, "utf8");
    const header = parseHeader(text);

    // 文件头版本与 manifest 版本交叉校验；变量/输出 schema 以 manifest 为准。
    if (header.version !== entry.version) {
      throw registryMismatch(entry.id, `header version ${header.version} != manifest version ${entry.version}`);
    }
    if (expectedVersion && entry.version !== expectedVersion) {
      throw registryMismatch(entry.id, `version ${entry.version} != configured ${expectedVersion}`);
    }

    const body = text.replace(HEADER_RE, "").trim();
    const declared = new Set([...entry.required, ...entry.optional]);
    const used = bodyPlaceholders(body);
    for (const name of entry.required) {
      if (!used.has(name)) {
        throw registryMismatch(entry.id, `required variable "{{${name}}}" not present in body`);
      }
    }
    for (const name of used) {
      if (!declared.has(name)) {
        throw registryMismatch(entry.id, `body placeholder "{{${name}}}" not declared in required/optional`);
      }
    }
    templates.set(entry.id, {
      id: entry.id,
      file: entry.file,
      version: entry.version,
      required: entry.required,
      optional: entry.optional,
      output: entry.output,
      body,
    });
  }
  return templates;
}

function registryMismatch(id, detail) {
  return new Error(`${PREFIX} prompt "${id}" version/var mismatch: ${detail}`);
}

/**
 * 渲染模板。条件块 `{{#if var}}...{{/if}}`：变量提供且非空时保留内部，否则整块移除。
 * @param {{body:string, required:string[], optional:string[]}} template
 * @param {Record<string, unknown>} vars
 * @returns {string}
 */
export function renderTemplate(template, vars = {}) {
  for (const name of template.required) {
    if (!(name in vars)) {
      throw new Error(`${PREFIX} prompt "${template.id}" missing required variable "{{${name}}}"`);
    }
  }
  let out = template.body;
  out = out.replace(/\{\{\s*#if\s+([a-zA-Z0-9_]+)\s*\}\}([\s\S]*?)\{\{\s*\/if\s*\}\}/g, (_, name, inner) => {
    const value = vars[name];
    return value === undefined || value === null || value === "" ? "" : inner;
  });
  out = out.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, name) => {
    const value = vars[name];
    if (value === undefined || value === null) {
      if (template.required.includes(name)) {
        throw new Error(`${PREFIX} prompt "${template.id}" missing required variable "{{${name}}}"`);
      }
      return "";
    }
    return String(value);
  });
  return out;
}

// 保留 splitList 导出以兼容既有测试（头部解析不再消费变量列表）。
export { splitList };
