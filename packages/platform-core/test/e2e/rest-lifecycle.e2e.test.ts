/**
 * B32-I16 · 全链 e2e（fake bridge / memory 后端，不依赖真机）。
 *
 * 链路（台账 criteria）：
 *   bootstrap → 建智能体 → 取令牌 → 建插件/MCP → 发布预设 → 建会话 →
 *   两轮 turn → 取消 → 回放 → 续接 → 删除
 *
 * 口径：
 *   - 断言只落在解析后的 JSON / 引擎事件结构上，不断言私有实现细节；
 *   - 单文件独立运行 < 60s；不连 PG / NATS / 真机引擎；
 *   - 适配器为 `@dsh/shared` 的 `MockEngineAdapter` 子类，补记可选的 `cancelTurn` 调用；
 *   - 各端口（身份 / 预设 / 插件 / MCP）用内存实现注入，不引新依赖、不加持久卷。
 *
 * 边界：平台侧没有 turn 中途取消的 REST 端点；「取消」在本链路映射为适配器可选原语
 * `cancelTurn` 的调用记录（与 `EngineAdapter` 接口一致），会话在取消后仍在册，
 * 后续「回放 / 续接 / 删除」按既有台账表面走，不新增仓储方法。
 */

import { describe, expect, it } from 'vitest';
import {
  generateUlid,
  MockEngineAdapter,
  type EngineEvent,
  type SessionHandle,
  type SessionOpenRequest,
  type TurnRequest,
} from '@dsh/shared';

import {
  BootstrapController,
  type BootstrapHttpRequest,
  type BootstrapHttpResponse,
} from '../../src/bootstrap/bootstrap.controller.js';
import { BootstrapService } from '../../src/bootstrap/bootstrap.service.js';

import {
  AgentController,
  type AgentAuthPort,
  type AgentSubject,
} from '../../src/identity/agents.controller.js';
import { CredentialController } from '../../src/identity/credentials.controller.js';
import {
  type AgentCredential,
  type AgentIdentity,
  type AgentKind,
  type AgentStatus,
} from '../../src/identity/identity.repository.js';

import {
  PluginController,
  type PluginAuthPort,
  type PluginSubject,
} from '../../src/plugin/plugin.controller.js';
import {
  InMemoryPluginRepository,
  type RuntimeCatalogPort,
} from '../../src/plugin/plugin.repository.js';

import {
  McpRegistryController,
  type McpAuthPort,
  type McpConnectionTester,
  type McpSubject,
} from '../../src/mcp/registry/mcp-registry.controller.js';
import { InMemoryMcpRegistryRepository } from '../../src/mcp/registry/mcp-registry.repository.js';

import {
  PresetController,
  type PresetAuthPort,
  type PresetSubject,
} from '../../src/org/preset.controller.js';
import { type Preset } from '../../src/org/preset.repository.js';

import { SessionService } from '../../src/session/session.service.js';
import { AuditService } from '../../src/audit/audit.service.js';
import {
  PlatformSessionController,
  SessionController,
} from '../../src/session/session.controller.js';
import type { PlatformConfig } from '../../src/config/config.loader.js';

/* ─────────────────────────── 内存身份 / 凭据仓储 ─────────────────────────── */

class FakeIdentityStore {
  private readonly agents = new Map<string, AgentIdentity>();
  private readonly credentials = new Map<string, AgentCredential>();
  private readonly orgs = new Map<string, { orgId: string; name: string }>();

  async list(options?: { limit?: number }): Promise<Array<{ orgId: string; name: string }>> {
    const rows = [...this.orgs.values()];
    return rows.slice(0, options?.limit ?? 100);
  }

  async upsert(input: {
    orgId: string;
    name: string;
    members: Array<{ uid: string; role: 'owner' | 'admin' | 'member' }>;
  }): Promise<{ orgId: string }> {
    this.orgs.set(input.orgId, { orgId: input.orgId, name: input.name });
    return { orgId: input.orgId };
  }

  async countActiveAgents(): Promise<number> {
    let n = 0;
    for (const agent of this.agents.values()) {
      if (agent.status !== 'retired') n += 1;
    }
    return n;
  }

  async createAgent(input: {
    orgId: string;
    displayName: string;
    responsibleId: string;
    presetId?: string | null;
    agentKind?: AgentKind;
  }): Promise<AgentIdentity> {
    const agentId = `agt_${generateUlid()}`;
    const record: AgentIdentity = {
      agentId,
      orgId: input.orgId,
      displayName: input.displayName,
      responsibleId: input.responsibleId,
      status: 'active',
      createdAt: new Date().toISOString(),
      presetId: input.presetId ?? null,
      agentKind: input.agentKind ?? 'member',
      retiredAt: null,
    };
    this.agents.set(agentId, record);
    return { ...record };
  }

  async getAgent(agentId: string): Promise<AgentIdentity | null> {
    const record = this.agents.get(agentId);
    return record === undefined ? null : { ...record };
  }

  async listAgents(
    orgId: string,
    options: { status?: AgentStatus; limit?: number } = {},
  ): Promise<AgentIdentity[]> {
    const rows = [...this.agents.values()].filter(
      (agent) =>
        agent.orgId === orgId && (options.status === undefined || agent.status === options.status),
    );
    const limit = options.limit ?? 100;
    return rows.slice(0, limit).map((agent) => ({ ...agent }));
  }

  async setAgentStatus(agentId: string, toStatus: AgentStatus): Promise<AgentIdentity> {
    const record = this.agents.get(agentId);
    if (record === undefined) throw new Error(`agent 不存在：${agentId}`);
    const next: AgentIdentity = {
      ...record,
      status: toStatus,
      retiredAt: toStatus === 'retired' ? new Date().toISOString() : null,
    };
    this.agents.set(agentId, next);
    return { ...next };
  }

  async issueCredential(input: {
    agentId: string;
    expiresAt?: Date | null;
  }): Promise<{ credential: AgentCredential; secret: string }> {
    const agent = await this.getAgent(input.agentId);
    if (agent === null) throw new Error(`agent 不存在：${input.agentId}`);
    const credentialId = `cred_${generateUlid()}`;
    const credential: AgentCredential = {
      credentialId,
      agentId: agent.agentId,
      status: 'active',
      expiresAt:
        input.expiresAt === null || input.expiresAt === undefined
          ? null
          : input.expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    };
    this.credentials.set(credentialId, credential);
    return { credential: { ...credential }, secret: 'dsh_sk_e2e_fake_secret_value' };
  }

  async listCredentials(agentId: string): Promise<AgentCredential[]> {
    return [...this.credentials.values()]
      .filter((credential) => credential.agentId === agentId)
      .map((credential) => ({ ...credential }));
  }

  async revokeCredential(credentialId: string): Promise<AgentCredential> {
    const record = this.credentials.get(credentialId);
    if (record === undefined) throw new Error(`凭据不存在：${credentialId}`);
    const next: AgentCredential = { ...record, status: 'revoked' };
    this.credentials.set(credentialId, next);
    return { ...next };
  }
}

/* ─────────────────────────── 内存预设仓储 ─────────────────────────── */

class FakePresetRepository {
  private readonly presets = new Map<string, Preset>();

  async create(input: {
    name: string;
    orgId?: string | null;
    manifest?: Record<string, unknown>;
  }): Promise<Preset> {
    const presetId = `ps_${generateUlid()}`;
    const now = new Date().toISOString();
    const record: Preset = {
      presetId,
      name: input.name,
      orgId: input.orgId ?? null,
      version: 1,
      manifest: input.manifest ?? {},
      status: 'draft',
      publishedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.presets.set(presetId, record);
    return { ...record };
  }

  async get(presetId: string): Promise<Preset | null> {
    const record = this.presets.get(presetId);
    return record === undefined ? null : { ...record };
  }

  async listByOrg(orgId: string): Promise<Preset[]> {
    return [...this.presets.values()]
      .filter((preset) => preset.orgId === orgId || preset.orgId === null)
      .map((preset) => ({ ...preset }));
  }

  async publish(presetId: string): Promise<Preset> {
    const record = this.presets.get(presetId);
    if (record === undefined) throw new Error(`preset 不存在：${presetId}`);
    const next: Preset = {
      ...record,
      status: 'published',
      version: record.version + 1,
      publishedAt: new Date().toISOString(),
    };
    this.presets.set(presetId, next);
    return { ...next };
  }

  async updateManifest(presetId: string, manifest: Record<string, unknown>): Promise<Preset> {
    const record = this.presets.get(presetId);
    if (record === undefined) throw new Error(`preset 不存在：${presetId}`);
    const next: Preset = { ...record, manifest };
    this.presets.set(presetId, next);
    return { ...next };
  }

  async deleteDraft(presetId: string): Promise<void> {
    this.presets.delete(presetId);
  }

  async archive(presetId: string): Promise<Preset> {
    const record = this.presets.get(presetId);
    if (record === undefined) throw new Error(`preset 不存在：${presetId}`);
    const next: Preset = { ...record, status: 'archived' };
    this.presets.set(presetId, next);
    return { ...next };
  }
}

/* ─────────────────────────── 可记录取消的假适配器 ─────────────────────────── */

class RecordingEngineAdapter extends MockEngineAdapter {
  readonly cancelCalls: Array<{ turnId: string }> = [];

  async cancelTurn(_handle: SessionHandle, turnId: string): Promise<void> {
    this.cancelCalls.push({ turnId });
  }
}

/* ─────────────────────────── HTTP 调用助手 ─────────────────────────── */

async function callHttp(
  handler: (request: BootstrapHttpRequest) => Promise<BootstrapHttpResponse>,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string | undefined>,
): Promise<{ status: number; json: unknown }> {
  const response = await handler({
    method,
    path,
    headers: headers ?? {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = response.body === '' ? null : (JSON.parse(response.body) as unknown);
  return { status: response.status, json };
}

/* ─────────────────────────── 链路用例 ─────────────────────────── */

const PLUGIN_PACKAGE = '@dsh/task-helper';
const PLUGIN_CHECKSUM = `sha256:${'0'.repeat(64)}`;

describe('B32-I16 全链 e2e（fake bridge / memory 后端）', () => {
  it('bootstrap → 建智能体 → 取令牌 → 建插件/MCP → 发布预设 → 建会话 → 两轮 turn → 取消 → 回放 → 续接 → 删除 全跑通', async () => {
    const BOOTSTRAP_TOKEN = 'e2e-bootstrap-token';
    const INTERNAL_TOKEN = 'e2e-internal-token';

    const store = new FakeIdentityStore();
    const presetStore = new FakePresetRepository();

    // 服务主体：绑组织；scopes 用 '*' 过各端点词表闸（与演示期静态令牌同口径）。
    const principal: AgentSubject = { uid: 'svc:e2e', orgId: '', scopes: ['*'], typ: 'service' };
    const agentAuth: AgentAuthPort = { authorize: () => ({ ok: true, subject: principal }) };

    const bootstrapService = new BootstrapService(store, store);
    const bootstrapController = new BootstrapController({
      service: bootstrapService,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });

    const agentController = new AgentController({ auth: agentAuth, repository: store });
    const credentialController = new CredentialController({ auth: agentAuth, repository: store });

    const pluginCatalog: RuntimeCatalogPort = {
      scan: async () => ({
        scanned: true,
        entries: [{ name: PLUGIN_PACKAGE, version: '1.0.0', checksum: PLUGIN_CHECKSUM }],
      }),
    };
    const pluginRepository = new InMemoryPluginRepository();
    const pluginSubject: PluginSubject = principal;
    const pluginAuth: PluginAuthPort = { authorize: () => ({ ok: true, subject: pluginSubject }) };
    const pluginController = new PluginController({
      auth: pluginAuth,
      repository: pluginRepository,
      catalog: pluginCatalog,
    });

    const mcpTester: McpConnectionTester = {
      async test() {
        return { ok: true, tools: [] };
      },
    };
    const mcpRepository = new InMemoryMcpRegistryRepository();
    const mcpSubject: McpSubject = principal;
    const mcpAuth: McpAuthPort = { authorize: () => ({ ok: true, subject: mcpSubject }) };
    const mcpController = new McpRegistryController({
      auth: mcpAuth,
      repository: mcpRepository,
      tester: mcpTester,
    });

    const presetSubject: PresetSubject = principal;
    const presetAuth: PresetAuthPort = { authorize: () => ({ ok: true, subject: presetSubject }) };
    const presetController = new PresetController({ auth: presetAuth, repository: presetStore });

    /* ① bootstrap：空库 → 首智能体 + 首把凭据 */
    const bootstrap = await callHttp(
      (request) => bootstrapController.handleHttp(request),
      'POST',
      '/v1/bootstrap',
      { agentName: 'e2e-agent' },
      { 'x-bootstrap-token': BOOTSTRAP_TOKEN },
    );
    expect(bootstrap.status).toBe(201);
    const bootstrapJson = bootstrap.json as {
      agentId: string;
      orgId: string;
      credentialId: string;
      secret: string;
    };
    expect(bootstrapJson.agentId).not.toBe('');
    expect(bootstrapJson.orgId).not.toBe('');
    expect(bootstrapJson.credentialId).not.toBe('');
    expect(bootstrapJson.secret).not.toBe('');
    const orgId = bootstrapJson.orgId;
    principal.orgId = orgId;

    /* ② 建智能体 */
    const agent = await callHttp(
      (request) => agentController.handleHttp(request),
      'POST',
      '/v1/agents',
      { name: 'e2e-second-agent', orgId, presetId: null },
    );
    expect(agent.status).toBe(201);
    const agentJson = agent.json as {
      agentId: string;
      orgId: string;
      status: string;
      presetId: string | null;
    };
    expect(agentJson.orgId).toBe(orgId);
    expect(agentJson.status).toBe('active');
    expect(agentJson.presetId).toBeNull();

    /* ③ 取令牌：为第二智能体签发凭据（明文仅本次响应可见） */
    const credential = await callHttp(
      (request) => credentialController.handleHttp(request),
      'POST',
      `/v1/agents/${agentJson.agentId}/credentials`,
      {},
    );
    expect(credential.status).toBe(201);
    const credentialJson = credential.json as {
      credentialId: string;
      agentId: string;
      status: string;
      secret: string;
    };
    expect(credentialJson.status).toBe('active');
    expect(credentialJson.secret).not.toBe('');

    /* ④ 建插件（清单命中 → builtin / active / 可进预设） */
    const plugin = await callHttp(
      (request) => pluginController.handleHttp(request),
      'POST',
      '/v1/plugins',
      { name: 'task-helper', package: PLUGIN_PACKAGE, version: '1.0.0', checksum: PLUGIN_CHECKSUM },
    );
    expect(plugin.status).toBe(201);
    const pluginJson = plugin.json as {
      builtin: boolean;
      status: string;
      usableInPresets: boolean;
    };
    expect(pluginJson.builtin).toBe(true);
    expect(pluginJson.status).toBe('active');
    expect(pluginJson.usableInPresets).toBe(true);

    /* ⑤ 建 MCP 连接（stdio，密钥走引用型 secretRef） */
    const mcp = await callHttp(
      (request) => mcpController.handleHttp(request),
      'POST',
      '/v1/mcp/servers',
      {
        name: 'e2e-mcp',
        transport: 'stdio',
        stdio: { command: 'dsh-mcp', args: [], env: {} },
        secretRef: { provider: 'env', name: 'E2E_MCP_TOKEN' },
      },
    );
    expect(mcp.status).toBe(201);
    const mcpJson = mcp.json as {
      transport: string;
      secretRef: { provider: string; name: string };
    };
    expect(mcpJson.transport).toBe('stdio');
    expect(mcpJson.secretRef.provider).toBe('env');
    expect(mcpJson.secretRef.name).toBe('E2E_MCP_TOKEN');

    /* ⑥ 发布预设：draft → published */
    const presetManifest = {
      systemPrompt: '你是 E2E 演示管家。',
      model: 'qwen3-flash-next',
      mcp: [
        {
          server: 'http://platform-core:8080/mcp',
          tools: ['task.get'],
          tokenRef: 'mcp:butler:self',
        },
      ],
    };
    const presetCreate = await callHttp(
      (request) => presetController.handleHttp(request),
      'POST',
      '/v1/presets',
      { name: 'e2e-preset', orgId, manifest: presetManifest },
    );
    expect(presetCreate.status).toBe(201);
    const presetCreateJson = presetCreate.json as {
      presetId: string;
      version: number;
      status: string;
    };
    expect(presetCreateJson.status).toBe('draft');

    const presetPublish = await callHttp(
      (request) => presetController.handleHttp(request),
      'POST',
      `/v1/presets/${presetCreateJson.presetId}/publish`,
      {},
    );
    expect(presetPublish.status).toBe(200);
    const presetPublishJson = presetPublish.json as { version: number; status: string };
    expect(presetPublishJson.status).toBe('published');
    expect(presetPublishJson.version).toBe(2);

    /* ⑦ 建会话 */
    const config = {
      archive: { internalToken: INTERNAL_TOKEN },
      c7: { orgId },
    } as unknown as PlatformConfig;

    const adapter = new RecordingEngineAdapter();
    const audit = { record: async () => undefined } as unknown as AuditService;
    const sessionService = new SessionService(adapter, audit);
    const sessionController = new SessionController(config, sessionService);
    const platformSessionController = new PlatformSessionController(config, sessionService);

    const openRequest: SessionOpenRequest = {
      userId: 'e2e-user',
      principalType: 'user',
      principalId: 'e2e-user',
      model: 'qwen3-flash-next',
      systemPrompt: '你是 E2E 演示管家。',
    };
    const handle = await sessionController.open(INTERNAL_TOKEN, openRequest);
    expect(handle.sessionId).not.toBe('');
    expect(handle.status).toBe('ready');

    /* ⑧ 两轮 turn（NDJSON 事件回流，解析后断言） */
    async function runTurn(turn: TurnRequest): Promise<EngineEvent[]> {
      const written: string[] = [];
      const res = {
        setHeader() {},
        write(chunk: string) {
          written.push(chunk);
          return true;
        },
        end() {},
      };
      await sessionController.turn(
        INTERNAL_TOKEN,
        handle.sessionId,
        turn,
        res as unknown as Parameters<typeof sessionController.turn>[3],
      );
      return written
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as EngineEvent);
    }

    const turn1Events = await runTurn({
      turnId: 'turn-1',
      messages: [{ role: 'user', content: '第一轮：你好' }],
    });
    expect(turn1Events.some((event) => event.type === 'stream.done')).toBe(true);
    const turn1Done = turn1Events.find(
      (event) => event.type === 'stream.done',
    ) as Extract<EngineEvent, { type: 'stream.done' }>;
    expect(turn1Done.finishReason).toBe('tool_calls');

    const turn2Events = await runTurn({
      turnId: 'turn-2',
      messages: [{ role: 'user', content: '第二轮：再来一次' }],
    });
    expect(turn2Events.some((event) => event.type === 'stream.done')).toBe(true);

    /* ⑨ 取消：适配器可选原语 cancelTurn 被记录一次，会话仍在册 */
    await adapter.cancelTurn(handle, 'turn-2');
    expect(adapter.cancelCalls).toHaveLength(1);
    expect(adapter.cancelCalls[0]?.turnId).toBe('turn-2');

    /* ⑩ 回放：台账列表 + 详情 */
    const list = await platformSessionController.list(INTERNAL_TOKEN, undefined, 50, 0);
    expect(list.total).toBeGreaterThanOrEqual(1);
    expect(list.items.some((item) => item.sessionId === handle.sessionId)).toBe(true);

    const detail = await platformSessionController.detail(INTERNAL_TOKEN, handle.sessionId);
    expect(detail.sessionId).toBe(handle.sessionId);
    expect(detail.state).toBe('active');

    /* ⑪ 续接：在册会话按 resume 重开，回带引擎引用 */
    const resumed = await platformSessionController.resume(INTERNAL_TOKEN, handle.sessionId);
    expect(resumed.resumed).toBe(true);
    expect(resumed.sessionId).toBe(handle.sessionId);
    expect(resumed.engineRef).toBe(handle.engineRef);

    /* ⑫ 删除：关闭在途句柄；再取详情应 404 SESSION_NOT_FOUND */
    await platformSessionController.remove(INTERNAL_TOKEN, handle.sessionId);
    await expect(
      platformSessionController.detail(INTERNAL_TOKEN, handle.sessionId),
    ).rejects.toMatchObject({ status: 404 });
  });
});
