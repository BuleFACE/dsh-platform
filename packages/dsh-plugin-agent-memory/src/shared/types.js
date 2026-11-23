import { isAbsolute, join } from "node:path";

/**
 * 跨模块公共类型与纯函数（shared/types 是唯一允许被其它 shared 模块依赖的共享层）。
 *
 * 边界（设计 §8.2 / 判据 6）：本模块只承载四级作用域对象的透传结构与载体校验，
 * 不做任何 Space 标识拼接；层级上携带的 spaceRef 原样保留，交由 memory-port 透传。
 *
 * @typedef {Object} ContractScope
 * @property {"platform"|"user"|"project"|"assistant"} level
 * @property {string} [userId]
 * @property {string} [projectId]
 * @property {string} [assistantId]
 * @property {string} [spaceRef] 上游下发的 Space 引用，原样透传，不在本层编码派生
 *
 * @typedef {"preference"|"decision"|"fact"|"insight"|"context"|"general"} MnemonCategory
 *
 * @typedef {Object} CandidateDTO
 * @property {string} id
 * @property {"memory"|"knowledge"|"rules"|"params"} lib
 * @property {string} scopeLevel
 * @property {string} content
 * @property {number} score
 * @property {number} [normalizedScore]
 * @property {string[]} [tags]
 * @property {string[]} [entities]
 * @property {string} [createdAt]
 * @property {string} [provenance]
 * @property {string} [category]
 * @property {string} [key] 库内去重键（同 key 同 scope 取最新）
 */

export const SCOPE_LEVELS = Object.freeze(["platform", "user", "project", "assistant"]);

export const LIBS = Object.freeze(["memory", "knowledge", "rules", "params"]);

/** 本项目六类 → dsh-mnemon category 映射（设计 §5.5）。 */
export const CATEGORY_TO_MNEMON = Object.freeze({
  fact: "fact",
  preference: "preference",
  lesson: "decision",
  decision: "decision",
  temp: "context",
  evidence: "insight",
});

/** 六类是否允许写入 Memory Space（temp 只进候选/队列，设计 §5.5）。 */
export const CATEGORY_WRITES_SPACE = Object.freeze({
  fact: true,
  preference: true,
  lesson: true,
  decision: true,
  temp: false,
  evidence: true,
});

/** 项目类别 → 半衰期类型键名（设计 §5.5 表；decision→work_fact，temp→task_conclusion）。 */
export const CATEGORY_HALF_LIFE_KEY = Object.freeze({
  preference: "preference",
  fact: "fact",
  lesson: "lesson",
  evidence: "evidence",
  decision: "work_fact",
  temp: "task_conclusion",
});

/**
 * 解析并校验 scope 载体（设计 §8.1）。
 * 支持 carrierVersion 1/2；v2 层级条目可带 spaceRef，原样保留。
 *
 * @param {unknown} raw 载体文件解析后的对象
 * @returns {{ sessionId: string|null, actor: {kind:string,id:string}|null, scopes: ContractScope[], carrierVersion:number }}
 * @throws {Error} 结构非法时抛出，错误码 CARRIER_INVALID
 */
export function parseScopeCarrier(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw carrierInvalid("carrier root must be an object");
  }
  const carrierVersion = Number(raw.carrierVersion ?? 1);
  const sessionId = typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null;
  const actor =
    raw.actor && typeof raw.actor === "object" && typeof raw.actor.id === "string"
      ? { kind: String(raw.actor.kind ?? "user"), id: raw.actor.id }
      : null;

  if (!Array.isArray(raw.scopes)) {
    throw carrierInvalid("scopes must be an array");
  }
  const scopes = [];
  for (const entry of raw.scopes) {
    if (!entry || typeof entry !== "object") continue;
    if (!SCOPE_LEVELS.includes(entry.level)) continue; // 非法层级该条跳过（§8.1）
    const scope = { level: entry.level };
    if (typeof entry.userId === "string" && entry.userId) scope.userId = entry.userId;
    if (typeof entry.projectId === "string" && entry.projectId) scope.projectId = entry.projectId;
    if (typeof entry.assistantId === "string" && entry.assistantId) scope.assistantId = entry.assistantId;
    if (typeof entry.spaceRef === "string" && entry.spaceRef) scope.spaceRef = entry.spaceRef;
    scopes.push(scope);
  }
  if (scopes.length === 0) {
    throw carrierInvalid("no valid scope level in carrier");
  }
  return { sessionId, actor, scopes, carrierVersion };
}

function carrierInvalid(detail) {
  const err = new Error(`[memory-plugin] carrier invalid: ${detail}`);
  err.code = "CARRIER_INVALID";
  return err;
}

/** 取 scope 的稳定层级标签（审计/装配用，不派生任何下游标识）。 */
export function scopeLevelLabel(scope) {
  return scope?.level ?? "unknown";
}

/** 估算文本 token：1 汉字 ≈ 1 token 保守计（设计 §4.8，从严可 1.2 折算，此处取 1.0）。 */
export function estimateTokens(text) {
  if (!text) return 0;
  return String(text).length;
}

/** 文本归一化：小写、折叠空白，供 2-gram 比较。 */
export function normalizeText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** 解析侧车路径：绝对路径原样返回；相对路径相对 baseDir 解析（只拼一次，不二次拼接）。 */
export function resolveSidecarPath(baseDir, p) {
  if (!p) return baseDir;
  return isAbsolute(p) ? p : join(baseDir, p);
}

/**
 * 包内侧车路径解析（D3）：绝对路径原样使用；相对路径统一相对**包目录**解析，
 * 不依赖进程 cwd。`configDir` 下的子路径（如 scopeCarrier.path）由调用方先解析出
 * configDir 再用 {@link resolveSidecarPath} 拼一次，禁止重复拼 configDir 段（D4）。
 */
export function resolvePackagePath(packageDir, p) {
  if (!p) return packageDir;
  return isAbsolute(p) ? p : join(packageDir, p);
}

/** 字符 2-gram 集合（不依赖分词器，aarch64 无额外依赖，设计 §4.6）。 */
export function bigramSet(text) {
  const norm = normalizeText(text);
  if (norm.length === 0) return new Set();
  if (norm.length === 1) return new Set([norm]);
  const grams = new Set();
  for (let i = 0; i < norm.length - 1; i += 1) {
    grams.add(norm.slice(i, i + 2));
  }
  return grams;
}

/** 两个 2-gram 集合的 Jaccard 相似度。 */
export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const g of a) {
    if (b.has(g)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
