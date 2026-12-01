import type { CanonicalEventEnvelope, Sensitivity } from '../events/types.js';
import {
  AgUiProjectionError,
  isJsonObject,
  type AgUiDropReason,
  type AgUiProjectionOptions,
  type AgUiProjectionPolicy,
  type AgUiJsonObject,
  type AgUiJsonValue,
} from './types.js';

export const DEFAULT_MAX_SENSITIVITY: Sensitivity = 'sensitive';
export const DEFAULT_MAX_REDACTION_DEPTH = 12;
export const DEFAULT_MAX_ARGUMENT_CHARS = 8 * 1024;
export const DEFAULT_MAX_RESULT_CHARS = 4 * 1024;
export const DEFAULT_MAX_TEXT_CHARS = 32 * 1024;

const SENSITIVITY_RANK: Readonly<Record<Sensitivity, number>> = {
  public: 0,
  internal: 1,
  sensitive: 2,
  restricted: 3,
};

const SECRET_KEY =
  /(token|secret|password|passwd|credential|authorization|cookie|api[-_]?key|access[-_]?key|private[-_]?key|prompt)/i;

const SECRET_ASSIGNMENT =
  /(api[-_]?key|access[-_]?key|secret|password|passwd|token|authorization|system[_-]?prompt|prompt)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9._~+/=-]{1,})/gi;

const URL_CREDENTIALS = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

const TEXT_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const DEFAULT_REDACTED_ARGUMENT_KEYS: readonly string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'apiKey',
  'api_key',
  'accessToken',
  'refreshToken',
  'password',
];

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/**
 * Redact secret-like text. This is a defence-in-depth filter, not a substitute
 * for keeping credentials out of event payloads in the first place.
 */
export function redactAgUiText(value: string): string {
  let result = value.replace(TEXT_SECRET_PATTERNS[0]!, '[REDACTED_PRIVATE_KEY]');
  for (let index = 1; index < TEXT_SECRET_PATTERNS.length; index += 1) {
    result = result.replace(TEXT_SECRET_PATTERNS[index]!, '[REDACTED]');
  }
  result = result.replace(URL_CREDENTIALS, '$1[REDACTED]@');
  result = result.replace(SECRET_ASSIGNMENT, '$1=[REDACTED]');
  return result;
}

export function truncateAgUiText(value: string, maxChars: number): string {
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new AgUiProjectionError('INVALID_PAYLOAD', 'max text length must be a non-negative integer');
  }
  if (value.length <= maxChars) return value;
  const marker = '...[truncated]';
  if (maxChars <= marker.length) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - marker.length)}${marker}`;
}

export function sanitizeAgUiText(value: string, maxChars: number = DEFAULT_MAX_TEXT_CHARS): string {
  return truncateAgUiText(redactAgUiText(value), maxChars);
}

function redactUnknown(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (depth > DEFAULT_MAX_REDACTION_DEPTH) return '[REDACTED:DEPTH]';
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redactAgUiText(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[REDACTED:CIRCULAR]';
    seen.add(value);
    const array = value.map((item) => {
      const sanitized = redactUnknown(item, depth + 1, seen);
      return sanitized === undefined ? null : sanitized;
    });
    seen.delete(value);
    return array;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[REDACTED:CIRCULAR]';
    seen.add(value);
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (isSecretKey(key)) {
        output[key] = '[REDACTED]';
        continue;
      }
      const sanitized = redactUnknown(item, depth + 1, seen);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    seen.delete(value);
    return output;
  }
  return undefined;
}

/**
 * Recursively redacts secret-like keys and values. Keeps plain objects and
 * arrays; drops undefined/functions/symbols and breaks cycles with a marker.
 */
export function sanitizeAgUiPayload(value: unknown): unknown {
  return redactUnknown(value, 0, new WeakSet<object>());
}

export function toJsonValue(value: unknown): AgUiJsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (isJsonObject(value)) {
    const output: AgUiJsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      output[key] = toJsonValue(item);
    }
    return output;
  }
  return String(value);
}

export function resolveAllowedArgumentKeys(
  toolName: string,
  policy: AgUiProjectionPolicy,
): ReadonlySet<string> | null {
  if (policy.allowedArgumentKeysByTool !== undefined) {
    const hasToolPolicy = Object.prototype.hasOwnProperty.call(policy.allowedArgumentKeysByTool, toolName);
    if (hasToolPolicy) {
      return new Set(policy.allowedArgumentKeysByTool[toolName] ?? []);
    }
  }
  if (policy.defaultAllowedArgumentKeys !== undefined) {
    return new Set(policy.defaultAllowedArgumentKeys);
  }
  return null;
}

export interface SanitizedToolArguments {
  readonly arguments: AgUiJsonObject;
  readonly redactedKeys: readonly string[];
  readonly omittedKeys: readonly string[];
}

/**
 * Allowlist tool arguments by top-level key, then redact values. Unknown tools
 * (when no global default allowlist exists) receive an empty argument object.
 * Invalid or oversized arguments raise an explicit projection error so the
 * caller can drop the event instead of leaking a partial object.
 */
export function sanitizeToolArguments(
  toolName: string,
  rawArguments: unknown,
  policy: AgUiProjectionPolicy = {},
): SanitizedToolArguments {
  if (rawArguments === undefined || rawArguments === null) {
    return { arguments: {}, redactedKeys: [], omittedKeys: [] };
  }
  if (!isJsonObject(rawArguments)) {
    throw new AgUiProjectionError('INVALID_PAYLOAD', `tool ${toolName} arguments must be a JSON object`);
  }

  const allowed = resolveAllowedArgumentKeys(toolName, policy);
  const explicitlyRedacted = new Set(policy.redactedArgumentKeys ?? DEFAULT_REDACTED_ARGUMENT_KEYS);
  const output: AgUiJsonObject = {};
  const redactedKeys: string[] = [];
  const omittedKeys: string[] = [];

  for (const [key, value] of Object.entries(rawArguments)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      omittedKeys.push(key);
      continue;
    }
    if (allowed === null || !allowed.has(key)) {
      omittedKeys.push(key);
      continue;
    }
    if (explicitlyRedacted.has(key) || isSecretKey(key)) {
      output[key] = '[REDACTED]';
      redactedKeys.push(key);
      continue;
    }
    output[key] = toJsonValue(sanitizeAgUiPayload(value));
  }

  const serialized = JSON.stringify(output);
  const maxArgumentChars = policy.maxArgumentChars ?? DEFAULT_MAX_ARGUMENT_CHARS;
  if (serialized.length > maxArgumentChars) {
    throw new AgUiProjectionError(
      'INVALID_PAYLOAD',
      `tool ${toolName} arguments exceed ${maxArgumentChars} characters after allowlisting`,
    );
  }

  return { arguments: output, redactedKeys, omittedKeys };
}

export function sanitizeToolResult(result: unknown, policy: AgUiProjectionPolicy = {}): string {
  const maxResultChars = policy.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') {
    const trimmed = result.trim();
    const looksLikeJson =
      result.length <= 1_000_000 &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')));
    if (looksLikeJson) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return sanitizeAgUiText(JSON.stringify(sanitizeAgUiPayload(parsed)), maxResultChars);
      } catch {
        // Fall through to text redaction for non-JSON strings.
      }
    }
    return sanitizeAgUiText(result, maxResultChars);
  }

  const sanitized = sanitizeAgUiPayload(result);
  const serialized = JSON.stringify(sanitized);
  return sanitizeAgUiText(serialized ?? String(result), maxResultChars);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export type AuthorizeProjectionResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: AgUiDropReason; readonly message: string };

export function isThinkingEvent(event: CanonicalEventEnvelope): boolean {
  return event.type === 'thinking.delta';
}

/**
 * Enforces tenant/principal/sensitivity boundaries before any payload is read.
 * Organization is mandatory unless the policy explicitly allows anonymous
 * internal streams. Restricted events never leave the service.
 */
export function authorizeProjection(
  event: CanonicalEventEnvelope,
  options: AgUiProjectionOptions,
): AuthorizeProjectionResult {
  const policy = options?.policy ?? {};
  const requirePrincipal = policy.requirePrincipal ?? true;
  const allowMissingOrgId = policy.allowMissingOrgId ?? false;
  const viewer = options?.viewer;
  if (requirePrincipal && (viewer === undefined || viewer === null || viewer.principal === undefined)) {
    return { allowed: false, reason: 'missing-principal', message: 'viewer has no attributable principal' };
  }
  const viewerOrgId = viewer?.orgId;
  const viewerPrincipal = viewer?.principal;
  const eventPrincipal = asRecord(event.principal);
  const eventOrgId = event.orgId;

  if (requirePrincipal && (!eventPrincipal || !isNonEmptyString(eventPrincipal.id) || !isNonEmptyString(eventPrincipal.type))) {
    return { allowed: false, reason: 'missing-principal', message: 'event has no attributable principal' };
  }
  if (requirePrincipal && (!viewerPrincipal || !isNonEmptyString(viewerPrincipal.id) || !isNonEmptyString(viewerPrincipal.type))) {
    return { allowed: false, reason: 'missing-principal', message: 'viewer has no attributable principal' };
  }

  if (!allowMissingOrgId) {
    if (!isNonEmptyString(eventOrgId)) {
      return { allowed: false, reason: 'missing-org', message: 'event has no organization boundary' };
    }
    if (!isNonEmptyString(viewerOrgId)) {
      return { allowed: false, reason: 'missing-org', message: 'viewer has no organization boundary' };
    }
  }
  if (isNonEmptyString(eventOrgId) && isNonEmptyString(viewerOrgId) && eventOrgId !== viewerOrgId) {
    return { allowed: false, reason: 'cross-org', message: 'event belongs to a different organization' };
  }

  if (eventPrincipal && viewerPrincipal) {
    const eventType = eventPrincipal.type;
    const isServiceActor = eventType === 'system' || eventType === 'service';
    const allowServicePrincipal = policy.allowSystemPrincipal ?? true;
    const samePrincipal =
      eventPrincipal.type === viewerPrincipal.type && eventPrincipal.id === viewerPrincipal.id;
    if (!samePrincipal && !(isServiceActor && allowServicePrincipal)) {
      return { allowed: false, reason: 'principal-mismatch', message: 'event belongs to a different principal' };
    }
  }

  const sensitivity = event.sensitivity;
  if (sensitivity === 'restricted') {
    return { allowed: false, reason: 'restricted', message: 'restricted events never leave the service' };
  }
  const maxSensitivity = policy.maxSensitivity ?? DEFAULT_MAX_SENSITIVITY;
  const eventRank = SENSITIVITY_RANK[sensitivity] ?? SENSITIVITY_RANK.restricted;
  const viewerRank = SENSITIVITY_RANK[maxSensitivity] ?? SENSITIVITY_RANK.restricted;
  if (eventRank > viewerRank) {
    return {
      allowed: false,
      reason: 'sensitivity-exceeded',
      message: `event sensitivity ${sensitivity} exceeds viewer limit ${maxSensitivity}`,
    };
  }

  return { allowed: true };
}

export function isToolNameAllowed(toolName: string, policy: AgUiProjectionPolicy): boolean {
  if (policy.allowedToolNames === undefined) return true;
  return policy.allowedToolNames.includes(toolName);
}
