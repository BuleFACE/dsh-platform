/**
 * 降级记录（**不落身份**）。
 *
 * 平台侧四库有正式审计面（`AuditService`），但那在 platform-core 进程里；本插件跑在引擎进程，
 * 够不到该服务，也**不允许**把 orgId / token / userId 写进引擎进程的日志（H1 口径：
 * orgId 不进 env / 命令行 / 日志明文）。
 *
 * 因此这里只做「结构化一行 ndjson 到 stderr」：字段只有事件名、降级原因、HTTP 状态码、
 * 与计数（各块条目数），并在落盘前统一过一遍 `redact()`——令牌、`org_*` 形态的标识、
 * `Bearer <...>` 一律打码。审计侧若要与平台对账，只按 `event` + `reason` + 时间聚合即可。
 */

/** 单次降级记录允许的字段（白名单，避免顺手把上下文正文写进日志）。 */
export interface DegradeFields {
  /** 降级原因（机器可读枚举，见 `DegradeReason`）。 */
  reason: string;
  /** 细因（HTTP 状态码 / 错误码等，非自由文本正文）。 */
  detail?: string;
  /** 本轮各块条目数（只在成功取数但内容为空时用得到）。 */
  counts?: Record<string, number>;
}

/** 降级原因枚举。 */
export type DegradeReason =
  | 'not_configured'
  | 'timeout'
  | 'transport_error'
  | 'http_error'
  | 'shape_invalid'
  | 'context_register_failed'
  | 'hook_register_failed';

/** 日志出口（缺省 stderr 一行 ndjson；测试注入以断言）。 */
export type LogSink = (line: string) => void;

export interface Logger {
  degrade(fields: DegradeFields): void;
}

/** 需要整段打码的键名（大小写不敏感）。 */
const SENSITIVE_KEYS = /token|secret|authorization|orgid|userid|assistantid|projectid/i;

/** 自由文本里的敏感形态：`org_xxx`、`Bearer xxx`、`ghp_xxx`。 */
const SENSITIVE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/org_[A-Za-z0-9_-]+/g, 'org_***'],
  [/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***'],
  [/ghp_[A-Za-z0-9]+/g, 'ghp_***'],
];

function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function redactValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEYS.test(key)) return '***';
  if (typeof value === 'string') return redactText(value);
  return value;
}

function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[key] = redactValue(key, value);
  return out;
}

/**
 * 造一个降级记录器。
 *
 * @param sink 行出口，缺省写 stderr（`process.stderr.write`，不额外引入依赖）
 */
export function createLogger(sink?: LogSink): Logger {
  const write: LogSink =
    sink ??
    ((line) => {
      process.stderr.write(`${line}\n`);
    });

  return {
    degrade(fields) {
      const payload = redactRecord({
        ts: new Date().toISOString(),
        event: 'fourlib-context.degrade',
        reason: fields.reason,
        ...(fields.detail === undefined ? {} : { detail: fields.detail }),
        ...(fields.counts === undefined ? {} : { counts: fields.counts }),
      });
      try {
        write(JSON.stringify(payload));
      } catch {
        // 日志写不出去也不阻断对话（连 stderr 都炸了就不再挣扎）。
      }
    },
  };
}
