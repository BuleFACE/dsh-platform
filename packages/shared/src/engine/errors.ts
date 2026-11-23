/** 引擎侧统一错误码，便于调度器判断是否重建会话（不可重试即需重建） */
export type EngineErrorCode =
  | 'ENGINE_UNAVAILABLE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_CLOSED'
  | 'SESSION_BUSY'
  | 'STREAM_TIMEOUT'
  | 'CLIENT_ABORTED'
  | 'TOOL_FAILED'
  | 'PROTOCOL_ERROR'
  | 'POOL_QUEUE_FULL'
  | 'UNKNOWN';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly retryable: boolean;
  /** 调度器排队满额时建议的等待秒数（对应 429 error.retryAfterSeconds）；无则 undefined */
  readonly retryAfterSeconds?: number;

  constructor(code: EngineErrorCode, message: string, retryable = false, retryAfterSeconds?: number) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.retryable = retryable;
    if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
}
