/**
 * 桥内 MCP 绑定链运行时装配。
 *
 * 与 platform-core McpModule 工厂口径一致：HMAC 片段校验 + nonce 一次性消费 +
 * 主/派生令牌联动 + 绑定记录库存 + 内存审计。段 2 收敛为共享库后此处改为引用。
 */
import path from 'node:path';
import type { BridgeMcpConfig } from '../types.js';
import {
  HmacFragmentVerifier,
  McpFragmentService,
  type McpFragment,
  type SignedFragment,
} from './fragment.js';
import { FileNonceStore } from './nonce-store.js';
import { DerivedTokenService, MainTokenService } from './tokens.js';
import { McpAuditLog } from './audit.js';
import { SessionBindStore } from './bind.js';
import { BindService, type SessionBindPort } from './bind-service.js';

export interface BridgeMcpRuntime {
  main: MainTokenService;
  derived: DerivedTokenService;
  fragment: McpFragmentService;
  audit: McpAuditLog;
  store: SessionBindStore;
  service: BindService;
  /** 段 1 探针/自测助手：按配置密钥签名片段；真实签发在平台侧（§7.4）。 */
  signFragment(pluginId: string, fragment: McpFragment): SignedFragment;
}

export function createBridgeMcpRuntime(cfg: BridgeMcpConfig, port: SessionBindPort): BridgeMcpRuntime {
  const nonce = new FileNonceStore({
    filePath: path.join(cfg.patchStateDir, 'fragment-nonces.json'),
  });
  const main = new MainTokenService();
  const derived = new DerivedTokenService(main);
  const verifier = new HmacFragmentVerifier(cfg.hmacSecret);
  const fragment = new McpFragmentService(
    verifier,
    { endpointWhitelist: cfg.endpointWhitelist, tokenRefNamespaceWhitelist: cfg.tokenRefNamespaceWhitelist },
    nonce,
  );
  const audit = new McpAuditLog();
  const store = new SessionBindStore();
  const service = new BindService(store, fragment, derived, audit, port, {
    platformAllow: cfg.platformToolAllowlist,
  });
  return {
    main,
    derived,
    fragment,
    audit,
    store,
    service,
    signFragment: (pluginId: string, frag: McpFragment): SignedFragment => ({
      pluginId,
      fragment: frag,
      signature: verifier.sign(pluginId, frag),
    }),
  };
}
