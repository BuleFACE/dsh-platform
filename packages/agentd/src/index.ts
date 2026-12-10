/** B33-I07 · agentd worker 公共出口。 */
export { AgentdWorker, DEFAULT_STREAM_NAME, DEFAULT_DURABLE_NAME, DEFAULT_MAX_INFLIGHT } from './worker.js';
export { validateEnvelope, loadEnvelopeSchema, SCHEMA_PATH } from './envelope.js';
export { SessionChains } from './session-chain.js';
export {
  EngineBridgeClient,
  BridgeUpstreamError,
  type EngineBridgeClientConfig,
  type BridgeTurnResult,
} from './bridge/engine-bridge-client.js';
export {
  NatsSessionHeaderStore,
  DEFAULT_SESSION_HEADERS_KV_NAME,
  type SessionHeaderQuery,
} from './bridge/session-header-store.js';
export {
  createEngineBridgeHandler,
  DEFAULT_HANDLER_DEADLINE_MS,
  type EngineBridgeHandlerDeps,
} from './bridge/handler.js';
export {
  DEFAULT_STATE_KV_NAME,
  STATE_KV_TTL_MS,
  STATE_KV_HISTORY,
  IdempotencyService,
  NatsCommandStateStore,
  isTerminal,
  makeAcceptedRecord,
  toTerminalRecord,
  type CommandStateStore,
} from './idempotency.js';
export type {
  CommandEnvelope,
  CommandVerb,
  EnvelopeStatus,
  ValidationIssue,
  ValidationResult,
  CommandOutcome,
  CommandOutcomeStatus,
  CommandError,
  CommandResultRef,
  CommandStateRecord,
  CommandStateStatus,
  CommandHandler,
  IngestedCommand,
  WorkerConfig,
  IdempotencyHook,
  IdempotencyDecision,
} from './types.js';
