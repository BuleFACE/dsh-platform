import { EngineError } from '../engine/errors.js';
import type {
  ChatMessage,
  EngineAdapter,
  EngineEvent,
  FinishReason,
  SessionHandle,
  TokenUsage,
} from '../engine/types.js';

/** SSE 接收端抽象：HTTP 层（Nest/Node）与测试都可注入 */
export interface SseSink {
  write(chunk: string): void;
  end(): void;
}

export interface FacadeModelCard {
  id: string;
  displayName: string;
  contextLength?: number;
}

export interface OpenAIModelList {
  object: 'list';
  data: Array<{
    id: string;
    object: 'model';
    owned_by: string;
    created: number;
    context_length?: number;
  }>;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  user?: string;
  max_tokens?: number;
  temperature?: number;
  /** 可选会话 id 提示（仅幂等重放/探针关联用；主体仍由服务端派生）。 */
  sessionId?: string;
  /**
   * Agent 预设标识（snake_case 自定义字段）；优先于 model 别名解析。
   * 平台侧按预设清单落到 model/systemPrompt/工具白名单/四库作用域；不带预设时行为不变。
   */
  preset_id?: string;
  /** 门户会话映射 id（门户服务端上送；平台侧据此维护 conversation → session 映射）。 */
  conversation_id?: string;
}

/** OpenAI chat.completion.chunk 的字段子集（够 LibreChat 渲染即可） */
export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant' | 'tool';
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: FinishReason | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/**
 * 工具调用外显模式：
 * - `passthrough`（默认）：tool.call 映射为 `delta.tool_calls`，finishReason 保留 `tool_calls`，供 API/Agent 直连消费；
 * - `suppress`：不向外输出 `delta.tool_calls` / `finish_reason=tool_calls`；工具仍在引擎内部执行、正文增量照常，
 *   最终 finish_reason 归一为 `stop`。用于 LibreChat 门户——门户会把收到的 tool_calls 当本地工具表执行，
 *   查不到引擎内部工具（如 bash）即报 "Tool not found"。
 */
export type ToolCallMode = 'passthrough' | 'suppress';

/** 门户消息挂载的产物条目（平台存档侧回传，shared 不反向依赖 platform-core）。 */
export interface FacadeArtifactMeta {
  relPath: string;
  checksum: string;
  size: number;
  ref: string;
}

export interface PipeOptions {
  /** 生成 chunk id 前缀，便于日志关联 */
  idPrefix?: string;
  /** 间隔心跳（毫秒），0 表示不发心跳 */
  heartbeatMs?: number;
  /** 工具调用外显模式，默认 passthrough */
  toolCallMode?: ToolCallMode;
  /** suppress 模式下是否在正文末尾附一行轻量工具提示（默认 false，不污染正文主体） */
  annotateSuppressedTools?: boolean;
  /** 客户端断连信号；abort 后不再向 sink 补发 error 帧 / finish / [DONE] */
  signal?: AbortSignal;
  /** 本轮会话已回传的 out/ 产物清单；在收尾帧前以附件段落挂到助手消息 */
  artifacts?: FacadeArtifactMeta[];
}

export function buildModelList(models: FacadeModelCard[], owner = 'dsh'): OpenAIModelList {
  return {
    object: 'list',
    data: models.map((m) => ({
      id: m.id,
      object: 'model' as const,
      owned_by: owner,
      created: 0,
      ...(m.contextLength ? { context_length: m.contextLength } : {}),
    })),
  };
}

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function mapUsage(usage?: TokenUsage): ChatCompletionChunk['usage'] | undefined {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    ...(usage.cacheReadTokens ? { cached_tokens: usage.cacheReadTokens } : {}),
  };
}

/**
 * OpenAI 兼容 facade 最小实现：把引擎事件流透传成 chat.completion.chunk SSE。
 * 用于 LibreChat custom endpoint 冒烟（任务四）。
 *
 * 语义说明（契约 v0 落后于真实 OpenAI 行为的地方，记入差距表）：
 * - 引擎内部执行的 tool-call 以 delta.tool_calls 形式外显，不再要求调用方二次执行；
 * - 不支持 tools 参数回传的“客户端执行”模式；
 * - 不做 token 计数校准，usage 直接来自引擎上报。
 */
export async function pipeChatCompletion(
  adapter: EngineAdapter,
  handle: SessionHandle,
  request: ChatCompletionRequest,
  sink: SseSink,
  options: PipeOptions = {},
): Promise<void> {
  const created = Math.floor(Date.now() / 1000);
  const id = `${options.idPrefix ?? 'chatcmpl'}-${created}-${Math.random().toString(36).slice(2, 8)}`;
  const model = request.model;
  const mode: ToolCallMode = options.toolCallMode ?? 'passthrough';
  let toolCallIndex = 0;
  const suppressedToolNames: string[] = [];
  /** stream.done 是否已出站：避免循环结束后再补发一条 stop chunk */
  let doneEmitted = false;
  /** 流内 error 事件或抛出异常：收尾不再补发 finish / [DONE] */
  let errored = false;

  const writeSafely = (chunk: string): void => {
    try {
      sink.write(chunk);
    } catch {
      // 连接已断开 / 背压写失败：继续写无益，静默吞掉，收尾由断连归因处理
    }
  };

  const emit = (delta: ChatCompletionChunk['choices'][number]['delta'], finish: FinishReason | null = null, usage?: ChatCompletionChunk['usage']) => {
    const chunk: ChatCompletionChunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    };
    writeSafely(sseChunk(chunk));
  };

  // 首帧：role
  emit({ role: 'assistant', content: '' });

  let heartbeat: NodeJS.Timeout | undefined;
  if (options.heartbeatMs && options.heartbeatMs > 0) {
    heartbeat = setInterval(() => writeSafely(': ping\n\n'), options.heartbeatMs);
    heartbeat.unref?.();
  }

  const signal = options.signal;

  try {
    const turn = {
      messages: request.messages,
      ...(request.max_tokens !== undefined ? { maxTokens: request.max_tokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };

    for await (const event of adapter.streamTurn(handle, turn, signal)) {
      handleEvent(event);
    }

    // 正常收尾：done 已出站则不再补发 stop；流内 error 已置 errored，不再补 finish/[DONE]
    if (!errored && !signal?.aborted) {
      if (!doneEmitted) emit({}, 'stop');
      writeSafely('data: [DONE]\n\n');
    }
  } catch (error) {
    // 客户端已断连：不再补发 error 帧 / finish / [DONE]（连接已关闭，写无益且可能 EPIPE）；
    // 断连归 CLIENT_ABORTED，由上层审计记 failure，不在 SSE 内补 success 收尾。
    if (signal?.aborted) return;
    errored = true;
    const err = error instanceof EngineError ? error : new EngineError('UNKNOWN', String(error));
    writeSafely(
      sseChunk({
        error: {
          message: err.message,
          type: err.code,
          code: err.code,
          ...(err.retryAfterSeconds ? { retry_after: err.retryAfterSeconds } : {}),
        },
      }),
    );
    writeSafely('data: [DONE]\n\n');
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    sink.end();
  }

  function handleEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'stream.delta':
        if (event.text) emit({ content: event.text });
        break;
      case 'tool.call':
        if (mode === 'suppress') {
          suppressedToolNames.push(event.call.name);
          break;
        }
        emit({
          tool_calls: [
            {
              index: toolCallIndex,
              id: event.call.toolCallId,
              type: 'function',
              function: { name: event.call.name, arguments: JSON.stringify(event.call.arguments) },
            },
          ],
        });
        toolCallIndex += 1;
        break;
      case 'tool.result':
        if (mode === 'suppress') break;
        emit({ content: '' });
        break;
      case 'stream.done': {
        doneEmitted = true;
        let finish: FinishReason | null = event.finishReason;
        if (mode === 'suppress' && finish === 'tool_calls') finish = 'stop';
        if (
          mode === 'suppress' &&
          options.annotateSuppressedTools &&
          suppressedToolNames.length > 0
        ) {
          const names = [...new Set(suppressedToolNames)].join('、');
          emit({ content: `\n（引擎内部执行工具：${names}）` });
        }
        const artifacts = options.artifacts ?? [];
        if (artifacts.length > 0) {
          const lines = artifacts.map(
            (a) => `- ${a.relPath}（${a.size} B，sha256:${a.checksum.slice(0, 12)}）`,
          );
          emit({ content: `\n\n📎 本轮产物：\n${lines.join('\n')}` });
        }
        emit({}, finish, mapUsage(event.usage));
        break;
      }
      case 'error':
        errored = true;
        writeSafely(sseChunk({ error: { message: event.message, type: event.code, code: event.code } }));
        break;
      default:
        break;
    }
  }
}
