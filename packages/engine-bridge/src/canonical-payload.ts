/**
 * Canonical 事件 payload 的字段级截断。
 *
 * 预算统一按 UTF-8 字节计算：序列化后的内联 payload <= 16KiB，任意字符串
 * （含 preview）<= 8KiB。控制字段（outcome/callId/status/errorCode 等）永远保留；
 * 大文本、tool 参数与结果只保留受控 preview，并显式带 `truncated: true`。
 * 截断按 Unicode 码点边界推进，不产生孤立代理项。不可 JSON 序列化的 payload
 * 也先提取控制字段再标记 `unserializable: true`，不得退化成只有一个占位对象。
 */

import { Buffer } from 'node:buffer';

/** 与 shared canonical 校验保持一致：内联 payload 总预算（UTF-8 字节）。 */
export const MAX_CANONICAL_PAYLOAD_BYTES = 16 * 1024;
/** 与 shared canonical 校验保持一致：任意字符串预算（UTF-8 字节）。 */
export const MAX_CANONICAL_STRING_BYTES = 8 * 1024;
/** 兼容旧调用方的常量名；数值已统一为字节。 */
export const MAX_CANONICAL_PAYLOAD_CHARS = MAX_CANONICAL_PAYLOAD_BYTES;

const MAX_TOP_LEVEL_PREVIEW_BYTES = 1 * 1024;
const MAX_SMALL_FIELD_BYTES = 512;
const PREVIEW_OVERHEAD_BYTES = 128;
const MAX_CONTROL_STRING_BYTES = MAX_CANONICAL_STRING_BYTES;

const CONTROL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'run.finished': ['outcome'],
  'run.error': ['code'],
  'tool.call.started': ['callId', 'tool', 'toolName'],
  'tool.call.finished': ['callId', 'tool', 'toolName', 'status', 'errorCode'],
  'text.delta': ['index', 'nativeType'],
  'thinking.delta': ['index', 'nativeType'],
  'user.message': ['turnId'],
  'step.started': ['phase', 'step', 'turn'],
  'step.finished': ['phase', 'step', 'turn'],
  'run.cancel.requested': ['reason'],
  'run.cancel.accepted': ['reason'],
};

const CONTENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'run.finished': ['text'],
  'run.error': ['message', 'stderr'],
  'tool.call.started': ['input'],
  'tool.call.finished': ['result'],
  'text.delta': ['text'],
  'thinking.delta': ['text'],
};

const OUTPUT_METADATA_FIELDS = new Set([
  'truncated',
  'originalLength',
  'originalType',
  'unserializable',
  'preview',
]);

type JsonObject = Record<string, unknown>;

type Serialized =
  | { readonly ok: true; readonly json: string; readonly parsed: unknown }
  | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : utf8Bytes(json);
}

function safeStringify(value: unknown): Serialized {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return { ok: false, reason: 'value is not representable as JSON' };
    return { ok: true, json, parsed: JSON.parse(json) as unknown };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message.slice(0, 256) : String(error).slice(0, 256),
    };
  }
}

/** 把孤立代理项替换为 U+FFFD，保证后续按码点截断不会产出坏字符。 */
function toWellFormed(value: string): string {
  const parts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        parts.push(value[index] ?? '', value[index + 1] ?? '');
        index += 1;
      } else {
        parts.push('\uFFFD');
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      parts.push('\uFFFD');
    } else {
      parts.push(value[index] ?? '');
    }
  }
  return parts.join('');
}

/**
 * 按 Unicode 码点截断字符串，同时满足原始 UTF-8 字节和 JSON 转义后字节上限。
 * 迭代 `for...of`，不会把代理对拆成半个字符。
 */
function takeString(value: string, maxRawBytes: number, maxJsonBytes: number): string {
  if (maxRawBytes <= 0 || maxJsonBytes <= 2) return '';
  const source = toWellFormed(value);
  if (
    utf8Bytes(source) <= maxRawBytes &&
    utf8Bytes(JSON.stringify(source)) <= maxJsonBytes
  ) {
    return source;
  }

  const parts: string[] = [];
  let rawUsed = 0;
  let escapedUsed = 2;
  for (const codePoint of source) {
    const rawCost = utf8Bytes(codePoint);
    const escapedCost = utf8Bytes(JSON.stringify(codePoint)) - 2;
    if (rawUsed + rawCost > maxRawBytes || escapedUsed + escapedCost > maxJsonBytes) break;
    parts.push(codePoint);
    rawUsed += rawCost;
    escapedUsed += escapedCost;
  }
  return parts.join('');
}

function hasOnlyAllowedStrings(value: unknown, maxBytes: number): boolean {
  if (typeof value === 'string') return utf8Bytes(value) <= maxBytes;
  if (Array.isArray(value)) return value.every((item) => hasOnlyAllowedStrings(item, maxBytes));
  if (isRecord(value)) {
    return Object.values(value).every((item) => hasOnlyAllowedStrings(item, maxBytes));
  }
  return true;
}

function fieldOverhead(key: string): number {
  // 逗号 + JSON key + 冒号；实际对象非空，按多算 1 字节保守估算。
  return utf8Bytes(JSON.stringify(key)) + 3;
}

function fitsField(
  target: JsonObject,
  key: string,
  value: unknown,
  limit = MAX_CANONICAL_PAYLOAD_BYTES,
): boolean {
  return jsonBytes(target) + fieldOverhead(key) + jsonBytes(value) <= limit;
}

function capStrings(value: unknown, maxBytes: number): unknown {
  if (typeof value === 'string') return takeString(value, maxBytes, maxBytes);
  if (Array.isArray(value)) return value.map((item) => capStrings(item, maxBytes));
  if (isRecord(value)) {
    const capped: JsonObject = {};
    for (const [key, item] of Object.entries(value)) capped[key] = capStrings(item, maxBytes);
    return capped;
  }
  return value;
}

/**
 * 控制字段必须能进入 canonical envelope；若控制值本身不可序列化，退化为短字符串
 * 或显式占位，避免让整个事件不可发布。
 */
function controlValue(value: unknown): { readonly included: boolean; readonly value?: unknown } {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return { included: false };
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return { included: true, value };
  }
  if (typeof value === 'string') {
    return { included: true, value: takeString(value, MAX_CONTROL_STRING_BYTES, MAX_CONTROL_STRING_BYTES) };
  }
  if (typeof value === 'bigint') return { included: true, value: value.toString() };
  const serialized = safeStringify(value);
  if (serialized.ok) {
    return { included: true, value: capStrings(serialized.parsed, MAX_CONTROL_STRING_BYTES) };
  }
  return { included: true, value: `[unserializable ${typeof value}]` };
}

function addControlFields(type: string, source: JsonObject, target: JsonObject): void {
  for (const field of CONTROL_FIELDS[type] ?? []) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    const copied = controlValue(source[field]);
    if (!copied.included) continue;

    const fixedReserve = MAX_TOP_LEVEL_PREVIEW_BYTES + PREVIEW_OVERHEAD_BYTES;
    const available =
      MAX_CANONICAL_PAYLOAD_BYTES -
      fixedReserve -
      jsonBytes(target) -
      fieldOverhead(field) -
      jsonBytes(copied.value);
    if (available >= 0) {
      target[field] = copied.value;
      continue;
    }

    // 极端超长控制值：保留 key，值降级为受控字符串，避免突破总预算。
    const budget = Math.max(
      0,
      MAX_CANONICAL_PAYLOAD_BYTES - fixedReserve - jsonBytes(target) - fieldOverhead(field),
    );
    if (budget <= 2) {
      target[field] = '';
    } else if (typeof copied.value === 'string') {
      target[field] = takeString(copied.value, Math.min(MAX_CONTROL_STRING_BYTES, budget - 2), budget);
    } else {
      const serialized = safeStringify(copied.value);
      target[field] = takeString(
        serialized.ok ? serialized.json : String(copied.value),
        Math.min(MAX_CONTROL_STRING_BYTES, budget - 2),
        budget,
      );
    }
  }
}

function addPreviewField(
  out: JsonObject,
  key: string,
  raw: unknown,
  serialized: Extract<Serialized, { ok: true }>,
  limit: number,
): boolean {
  const available =
    limit - jsonBytes(out) - fieldOverhead(key);
  if (available <= 4) return false;

  const isTextField =
    (key === 'text' || key === 'message' || key === 'stderr') && typeof raw === 'string';
  if (isTextField) {
    const preview = takeString(
      raw,
      Math.min(MAX_CANONICAL_STRING_BYTES, available - 2),
      available,
    );
    if (preview === '' && raw !== '') return false;
    if (!fitsField(out, key, preview, limit)) return false;
    out[key] = preview;
    return true;
  }

  const wrapperBase = {
    truncated: true,
    originalLength: utf8Bytes(serialized.json),
    preview: '',
  };
  const wrapperOverhead = jsonBytes(wrapperBase);
  if (available <= wrapperOverhead + 2) return false;
  const previewBudget = available - wrapperOverhead;
  const preview = takeString(
    serialized.json,
    Math.min(MAX_CANONICAL_STRING_BYTES, previewBudget),
    previewBudget,
  );
  if (preview === '' && serialized.json !== '') return false;
  const value = { ...wrapperBase, preview };
  if (!fitsField(out, key, value, limit)) return false;
  out[key] = value;
  return true;
}

function compactRecord(
  type: string,
  source: JsonObject,
  originalJson: string | undefined,
  unserializableReason?: string,
): JsonObject {
  const out: JsonObject = {};
  addControlFields(type, source, out);
  out.truncated = true;
  if (originalJson === undefined) {
    out.unserializable = true;
    out.originalType = 'object';
    if (unserializableReason !== undefined && unserializableReason !== '') {
      out.reason = takeString(
        unserializableReason,
        MAX_CANONICAL_STRING_BYTES,
        MAX_CANONICAL_STRING_BYTES,
      );
    }
  } else {
    out.originalLength = utf8Bytes(originalJson);
  }

  const contentFields = new Set(CONTENT_FIELDS[type] ?? []);
  // 为顶层 preview 预留固定空间；字段 preview 仍可接近 8KiB。
  const fieldLimit =
    MAX_CANONICAL_PAYLOAD_BYTES - MAX_TOP_LEVEL_PREVIEW_BYTES - PREVIEW_OVERHEAD_BYTES;

  for (const [key, raw] of Object.entries(source)) {
    if (Object.prototype.hasOwnProperty.call(out, key)) continue;
    if (OUTPUT_METADATA_FIELDS.has(key)) continue;
    const serialized = safeStringify(raw);
    if (!serialized.ok) {
      if (!contentFields.has(key)) continue;
      const available = fieldLimit - jsonBytes(out) - fieldOverhead(key);
      const marker = {
        truncated: true,
        unserializable: true,
        preview: `[unserializable ${typeof raw}]`,
      };
      if (available > jsonBytes(marker) && fitsField(out, key, marker, fieldLimit)) {
        out[key] = marker;
      }
      continue;
    }

    if (
      serialized.json.length <= MAX_SMALL_FIELD_BYTES &&
      utf8Bytes(serialized.json) <= MAX_SMALL_FIELD_BYTES &&
      !contentFields.has(key) &&
      fitsField(out, key, serialized.parsed, fieldLimit)
    ) {
      out[key] = serialized.parsed;
      continue;
    }

    if (contentFields.has(key)) addPreviewField(out, key, raw, serialized, fieldLimit);
  }

  const previewRoom = MAX_CANONICAL_PAYLOAD_BYTES - jsonBytes(out) - fieldOverhead('preview') - 1;
  if (previewRoom > 4) {
    const source = originalJson ?? '[unserializable payload]';
    const preview = takeString(
      source,
      Math.min(MAX_TOP_LEVEL_PREVIEW_BYTES, previewRoom),
      Math.min(previewRoom, MAX_CANONICAL_STRING_BYTES),
    );
    if (preview !== '') out.preview = preview;
  }
  return out;
}

function enforceBudget(out: JsonObject, type: string): JsonObject {
  if (jsonBytes(out) <= MAX_CANONICAL_PAYLOAD_BYTES) return out;
  delete out.preview;
  const protectedKeys = new Set([
    ...(CONTROL_FIELDS[type] ?? []),
    ...OUTPUT_METADATA_FIELDS,
  ]);
  const removable = Object.keys(out).filter((key) => !protectedKeys.has(key));
  while (jsonBytes(out) > MAX_CANONICAL_PAYLOAD_BYTES && removable.length > 0) {
    const key = removable.pop();
    if (key !== undefined) delete out[key];
  }
  return out;
}

/**
 * 将任意 payload 压缩到 canonical 上限内。返回值必须是 JSON 可序列化对象；
 * 超过上限时控制字段仍保留，并带 `truncated: true` 与受控 `preview`。
 */
export function compactCanonicalPayload(type: string, value: unknown): unknown {
  const serialized = safeStringify(value);
  if (
    serialized.ok &&
    utf8Bytes(serialized.json) <= MAX_CANONICAL_PAYLOAD_BYTES &&
    hasOnlyAllowedStrings(serialized.parsed, MAX_CANONICAL_STRING_BYTES)
  ) {
    return serialized.parsed;
  }

  if (isRecord(value)) {
    return enforceBudget(
      compactRecord(
        type,
        value,
        serialized.ok ? serialized.json : undefined,
        serialized.ok ? undefined : serialized.reason,
      ),
      type,
    );
  }

  if (serialized.ok) {
    return enforceBudget(
      {
        truncated: true,
        originalLength: utf8Bytes(serialized.json),
        originalType: value === null ? 'null' : typeof value,
        preview: takeString(
          serialized.json,
          MAX_TOP_LEVEL_PREVIEW_BYTES,
          MAX_CANONICAL_STRING_BYTES,
        ),
      },
      type,
    );
  }

  return enforceBudget(
    {
      truncated: true,
      unserializable: true,
      originalType: typeof value,
      reason: takeString(serialized.reason, MAX_CANONICAL_STRING_BYTES, MAX_CANONICAL_STRING_BYTES),
      preview: '[unserializable payload]',
    },
    type,
  );
}
