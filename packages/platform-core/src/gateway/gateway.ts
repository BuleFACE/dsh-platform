/**
 * 网关聚合装配：fourlib 端口 + mnemon 记忆端口。
 * 所有外部连接参数由 Options 注入；本文件不读配置文件、不硬编码环境地址。
 */
import type { FourLibService } from '../fourlib/fourlib.service.js';
import type { FourLibGateway, KnowledgePort, MemoryPort, ParamPort, RulePort } from './ports.js';
import { FourLibKnowledgePort, FourLibParamPort, FourLibRulePort } from './fourlib-ports.js';
import type { DshMnemonClient } from './memory/mnemon-client.js';
import { MnemonMemoryPort } from './memory/mnemon-memory-port.js';
import { NOOP_GATEWAY_AUDIT_SINK, type GatewayAuditSink } from './audit-sink.js';

export interface GatewayOptions {
  fourlib: FourLibService;
  mnemon: DshMnemonClient;
  /** 远端端口覆盖；未提供时使用本地 FourLibService 端口。 */
  knowledge?: KnowledgePort;
  rule?: RulePort;
  param?: ParamPort;
  memory?: MemoryPort;
  /** 越界召回命中审计下沉；缺省 no-op。 */
  auditSink?: GatewayAuditSink;
}

export function createGateway(options: GatewayOptions): FourLibGateway {
  return {
    memory: options.memory ?? new MnemonMemoryPort(options.mnemon, options.auditSink ?? NOOP_GATEWAY_AUDIT_SINK),
    knowledge: options.knowledge ?? new FourLibKnowledgePort(options.fourlib),
    rule: options.rule ?? new FourLibRulePort(options.fourlib),
    param: options.param ?? new FourLibParamPort(options.fourlib),
  };
}
