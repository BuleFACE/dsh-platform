/**
 * 网关聚合装配：fourlib 端口 + mnemon 记忆端口。
 * 所有外部连接参数由 Options 注入；本文件不读配置文件、不硬编码环境地址。
 */
import type { FourLibService } from '../fourlib/fourlib.service.js';
import type { FourLibGateway } from './ports.js';
import { FourLibKnowledgePort, FourLibParamPort, FourLibRulePort } from './fourlib-ports.js';
import type { DshMnemonClient } from './memory/mnemon-client.js';
import { MnemonMemoryPort } from './memory/mnemon-memory-port.js';

export interface GatewayOptions {
  fourlib: FourLibService;
  mnemon: DshMnemonClient;
}

export function createGateway(options: GatewayOptions): FourLibGateway {
  return {
    memory: new MnemonMemoryPort(options.mnemon),
    knowledge: new FourLibKnowledgePort(options.fourlib),
    rule: new FourLibRulePort(options.fourlib),
    param: new FourLibParamPort(options.fourlib),
  };
}
