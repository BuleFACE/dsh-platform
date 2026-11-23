/**
 * 演示链路（单进程 vitest demo，全 mock provider，不连网）：
 * 会话 → 注入 scope → 四库检索合并 → 参数渲染 → 派生令牌 → 三级交集 → 审计 principal。
 * 输出由回执脚本采集到 _probe/phase2/segment1/gateway-token-demo.txt。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { renderTemplate } from '../fourlib/render.js';
import { DshMnemonClient, type MnemonTransport, type MnemonRecallResponse } from './memory/mnemon-client.js';
import { createGateway } from './gateway.js';
import { assembleContextView } from './context-view.js';
import { MainTokenService, DerivedTokenService } from '../mcp/tokens.js';
import { HmacFragmentVerifier, McpFragmentService, type McpFragment } from '../mcp/fragment.js';
import { FileNonceStore } from '../mcp/nonce-store.js';
import { intersectTools } from '../mcp/tool-intersection.js';
import { McpAuditLog } from '../mcp/audit.js';

const log = (line: string): void => console.log(`[demo] ${line}`);

class StubMnemonTransport implements MnemonTransport {
  async add(): Promise<void> {}
  async recall(): Promise<MnemonRecallResponse> {
    return {
      hits: [{ key: 'm-1', value: '召回的项目记忆', scope: 'user' as const, scopeId: 'u1', score: 0.92 }],
    };
  }
}

describe('演示链路：网关 + 令牌（全 mock）', () => {
  it('会话 → scope → 四库合并 → 渲染 → 派生令牌 → 三级交集 → 审计', async () => {
    // 1. 会话与 scope
    const ctx = { userId: 'u1', assistantId: 'a1', projectId: 'p1' };
    const sessionId = 's-1';
    const pluginId = 'p-dsh';
    log(`1. 会话上下文 userId=${ctx.userId} assistantId=${ctx.assistantId} projectId=${ctx.projectId} sessionId=${sessionId}`);

    // 2. 装配 mock 网关（fourlib 内存仓库 + mnemon stub 通路）
    const fourlib = new FourLibService(new MemoryFourLibProvider());
    await fourlib.upsert({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb-user', value: '用户知识' });
    await fourlib.upsert({ resourceType: 'knowledge', scope: 'project', scopeId: 'p1', key: 'kb-proj', value: '项目知识' });
    await fourlib.upsert({ resourceType: 'rule', scope: 'assistant', scopeId: 'a1', key: 'rule-asst', value: '助手规则' });
    await fourlib.upsert({ resourceType: 'rule', scope: 'platform', key: 'rule-plat', value: '平台规则' });
    await fourlib.upsert({ resourceType: 'param', scope: 'user', scopeId: 'u1', key: 'userName', value: '阿一' });
    await fourlib.upsert({ resourceType: 'param', scope: 'project', scopeId: 'p1', key: 'env', value: '测试环境' });
    await fourlib.upsert({ resourceType: 'param', scope: 'platform', key: 'greeting', value: '你好' });
    await fourlib.upsert({ resourceType: 'param', scope: 'platform', key: 'platformName', value: 'DSH' });

    const gateway = createGateway({ fourlib, mnemon: new DshMnemonClient(new StubMnemonTransport()) });

    // 3. 四库检索合并（视图，不落库）
    const view = await assembleContextView(gateway, ctx);
    log(`3. 四库合并 memory=${view.memory.length} knowledge=${view.knowledge.length} rules=${view.rules.length} params=${view.params.length} conflicts=${view.conflicts.length}`);
    log(`   knowledge=${view.knowledge.map((e) => `${e.key}@${e.active.scope}`).join(', ')}`);
    log(`   rules=${view.rules.map((e) => `${e.key}@${e.active.scope}`).join(', ')}`);

    // 4. 参数渲染
    const paramMap = new Map(view.params.map((p) => [p.key, p]));
    const rendered = renderTemplate('{{param:greeting}} {{param:userName}} @ {{param:env}} / {{param:platformName}}', paramMap);
    log(`4. 渲染结果="${rendered.text}" missing=[${rendered.missing.join(',')}]`);

    // 5. 主令牌 → 派生令牌（scope 限 server + allowedTools，TTL 跟会话）
    const mainTokens = new MainTokenService();
    const mainIssued = mainTokens.issue(ctx.userId);
    const derivedTokens = new DerivedTokenService();
    const server = 'mcp-hub-weknora';
    const derived = derivedTokens.issue({
      mainTokenId: mainIssued.tokenId,
      userId: ctx.userId,
      pluginId,
      sessionId,
      server,
      allowedTools: ['search', 'read'],
      ttlMs: 60_000,
    });
    const derivedRecord = derivedTokens.verify(derived.plaintext);
    log(`5. 主令牌 tokenId=${mainIssued.tokenId}（明文不落库）；派生令牌 tokenId=${derived.tokenId} server=${server} tools=[${derivedRecord?.allowedTools.join(',')}] session=${sessionId}`);

    // 6. fragment 验签 + 三级交集（BLK-8：nonce/expiresAt/principal 入签，nonce 一次性消费）
    const verifier = new HmacFragmentVerifier('demo-fragment-secret');
    const nonceStore = new FileNonceStore({
      filePath: path.join(mkdtempSync(path.join(tmpdir(), 'dsh-demo-')), 'nonces.json'),
    });
    const fragmentService = new McpFragmentService(
      verifier,
      {
        endpointWhitelist: ['http://mcphub.local/weknora'],
        tokenRefNamespaceWhitelist: ['mcp:hub:'],
      },
      nonceStore,
    );
    const fragmentBody: McpFragment = {
      endpoint: 'http://mcphub.local/weknora',
      tokenRef: 'mcp:hub:weknora-key',
      allowedTools: ['search', 'read', 'upload'],
      lazy: true,
      timeout: 5000,
      nonce: randomBytes(12).toString('hex'),
      expiresAt: Date.now() + 60_000,
      principal: ctx.userId,
    };
    const fragment = fragmentService.validate(
      { pluginId, fragment: fragmentBody, signature: verifier.sign(pluginId, fragmentBody) },
      ctx.userId,
    );
    const platformAllow = ['search', 'read', 'admin'];
    const intersection = intersectTools(platformAllow, fragment.allowedTools, derivedRecord?.allowedTools ?? []);
    log(`6. 三级交集 platform=[${platformAllow}] plugin=[${fragment.allowedTools}] token=[${derivedRecord?.allowedTools.join(',')}] → allowed=[${intersection.allowed}] excluded=[${intersection.excluded}]`);

    // 7. 审计 principal（不落明文）
    const audit = new McpAuditLog();
    audit.recordVerified(
      { userId: ctx.userId, pluginId, tokenId: derived.tokenId },
      'mcp.tool.call',
      { server, tools: intersection.allowed, result: 'ok' },
    );
    const row = audit.export()[0];
    log(`7. 审计 principal=${JSON.stringify(row?.principal)} tools=[${row?.tools}] 明文泄漏=${audit.containsPlaintext(derived.plaintext)}`);

    // 链路断言
    expect(rendered.text).toBe('你好 阿一 @ 测试环境 / DSH');
    expect(intersection.allowed).toEqual(['read', 'search']);
    expect(intersection.excluded).toEqual(['admin', 'upload']);
    expect(row?.principal).toEqual({ user_id: 'u1', plugin_id: 'p-dsh', token_id: derived.tokenId });
    expect(audit.containsPlaintext(derived.plaintext)).toBe(false);
    expect(audit.containsPlaintext(mainIssued.plaintext)).toBe(false);
  });
});
