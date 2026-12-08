import { describe, expect, it } from 'vitest';
import { PresetNameConflictError, type Preset } from '../org/preset.repository.js';
import {
  IdentityConflictError,
  type AgentIdentity,
  type IdentityRepository,
} from './identity.repository.js';
import {
  ButlerAgentResolveError,
  BUTLER_AGENT_DISPLAY_NAME,
  BUTLER_AGENT_RESPONSIBLE_ID,
  createButlerAgentService,
  type ButlerAgentConfig,
} from './butler-agent.service.js';
import { BUTLER_AGENT_PRESET_NAME_PREFIX } from './butler-agent.preset.js';

function presetRow(over: Partial<Preset> = {}): Preset {
  return {
    presetId: 'ps_01JTESTPRESET00000000000000',
    name: '管家预设-org-a',
    orgId: 'org-a',
    version: 2,
    manifest: {},
    status: 'published',
    publishedAt: '2026-12-06T00:00:00Z',
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

function agentRow(over: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'agt_01JTESTAGENT000000000000000',
    orgId: 'org-a',
    displayName: BUTLER_AGENT_DISPLAY_NAME,
    responsibleId: BUTLER_AGENT_RESPONSIBLE_ID,
    status: 'active',
    presetId: 'ps_01JTESTPRESET00000000000000',
    agentKind: 'butler',
    createdAt: '',
    retiredAt: null,
    ...over,
  };
}

class FakeAgents {
  byKind: AgentIdentity | null = null;
  readonly created: Array<Record<string, unknown>> = [];
  conflictOnCreate = false;

  async findActiveByKind(): Promise<AgentIdentity | null> {
    return this.byKind;
  }

  async createAgent(input: Record<string, unknown>): Promise<AgentIdentity> {
    if (this.conflictOnCreate) throw new IdentityConflictError('agent 已存在');
    this.created.push(input);
    return agentRow({ presetId: (input.presetId as string) ?? null });
  }
}

class FakePresets {
  byId: Preset | null = null;
  byName: Preset | null = null;
  readonly created: Array<{ name: string; orgId: string | null; manifest: Record<string, unknown> }> = [];
  readonly published: string[] = [];
  readonly findByNameCalls: Array<{ orgId: string; name: string; includeDraft?: boolean }> = [];
  conflictOnCreate = false;

  async get(): Promise<Preset | null> {
    return this.byId;
  }

  async findByName(orgId: string, name: string, opts?: { includeDraft?: boolean }): Promise<Preset | null> {
    this.findByNameCalls.push({ orgId, name, includeDraft: opts?.includeDraft });
    return this.byName;
  }

  async create(input: {
    name: string;
    orgId?: string | null;
    manifest?: Record<string, unknown>;
  }): Promise<Preset> {
    if (this.conflictOnCreate) throw new PresetNameConflictError(input.name, input.orgId ?? null);
    this.created.push({ name: input.name, orgId: input.orgId ?? null, manifest: input.manifest ?? {} });
    // 真实仓储 create 落 draft；publish 才翻 published（与 PresetRepository 口径一致）。
    return presetRow({
      presetId: 'ps_lazy000000000000000000000',
      name: input.name,
      orgId: input.orgId ?? null,
      status: 'draft',
      publishedAt: null,
    });
  }

  async publish(presetId: string): Promise<Preset> {
    this.published.push(presetId);
    return presetRow({ presetId });
  }
}

function setup(config?: ButlerAgentConfig) {
  const agents = new FakeAgents();
  const presets = new FakePresets();
  const service = createButlerAgentService({
    agents: agents as unknown as IdentityRepository,
    presets: presets as unknown as PresetRepository,
    // 缺省回声档：既有用例不钉模型取值；模型四级另起 describe 逐条钉。
    config: { echoProvider: true, ...config },
  });
  return { agents, presets, service };
}

function expectResolveError(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(ButlerAgentResolveError);
  expect((error as ButlerAgentResolveError).code).toBe(code);
}

describe('ensureButlerAgent（B30-I45a）', () => {
  it('已有管家 agent（已绑预设）：原样返回，不再查预设、不再建 agent', async () => {
    const { agents, presets, service } = setup();
    agents.byKind = agentRow({ agentId: 'agt_existing', presetId: 'ps_existing' });

    const ref = await service.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref).toEqual({ agentId: 'agt_existing', presetId: 'ps_existing' });
    expect(agents.created).toHaveLength(0);
    expect(presets.created).toHaveLength(0);
  });

  it('已有管家 agent 但未绑预设：抛 UNRESOLVED，禁止裸 profile', async () => {
    // 注：FakeAgents.byKind 直接给未绑定行
    const agents = new FakeAgents();
    agents.byKind = agentRow({ presetId: null });
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: new FakePresets() as unknown as PresetRepository,
    });

    await expect(svc.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_UNRESOLVED',
    });
  });

  it('一级：显式 ps_ 预设命中（组织自有 published）→ 建管家 agent 并绑定', async () => {
    const { agents, presets, service } = setup({ explicitPresetId: 'ps_explicit' });
    presets.byId = presetRow({ presetId: 'ps_explicit' });

    const ref = await service.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref).toEqual({ agentId: 'agt_01JTESTAGENT000000000000000', presetId: 'ps_explicit' });
    expect(agents.created).toHaveLength(1);
    expect(agents.created[0]).toMatchObject({
      orgId: 'org-a',
      displayName: BUTLER_AGENT_DISPLAY_NAME,
      responsibleId: BUTLER_AGENT_RESPONSIBLE_ID,
      presetId: 'ps_explicit',
      agentKind: 'butler',
    });
    expect(presets.created).toHaveLength(0);
  });

  it('一级：显式 id 非 ps_ 前缀 → PRESET_NOT_FOUND', async () => {
    const { service } = setup({ explicitPresetId: 'agt_123' });
    await expect(service.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_PRESET_NOT_FOUND',
    });
  });

  it('一级：显式预设不存在 → PRESET_NOT_FOUND', async () => {
    const { service } = setup({ explicitPresetId: 'ps_missing' });
    await expect(service.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_PRESET_NOT_FOUND',
    });
  });

  it('一级：显式预设是 draft → PRESET_NOT_FOUND', async () => {
    const presets = new FakePresets();
    presets.byId = presetRow({ status: 'draft', publishedAt: null });
    const svc = createButlerAgentService({
      agents: new FakeAgents() as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
      config: { explicitPresetId: 'ps_draft' },
    });
    await expect(svc.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_PRESET_NOT_FOUND',
    });
  });

  it('一级：显式预设属于别的组织 → PRESET_NOT_FOUND', async () => {
    const presets = new FakePresets();
    presets.byId = presetRow({ orgId: 'org-other' });
    const svc = createButlerAgentService({
      agents: new FakeAgents() as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
      config: { explicitPresetId: 'ps_other' },
    });
    await expect(svc.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_PRESET_NOT_FOUND',
    });
  });

  it('一级：平台通用预设（orgId=null）允许绑定本组织管家', async () => {
    const presets = new FakePresets();
    presets.byId = presetRow({ orgId: null, presetId: 'ps_common' });
    const agents = new FakeAgents();
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
      config: { explicitPresetId: 'ps_common' },
    });
    const ref = await svc.ensureButlerAgent({ orgId: 'org-a' });
    expect(ref.presetId).toBe('ps_common');
  });

  it('二级：按名命中 → 建管家 agent 绑定该预设', async () => {
    const { agents, presets, service } = setup({ presetName: '运维管家预设' });
    presets.byName = presetRow({ presetId: 'ps_named' });

    const ref = await service.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref.presetId).toBe('ps_named');
    expect(agents.created[0]).toMatchObject({ agentKind: 'butler', presetId: 'ps_named' });
    expect(presets.created).toHaveLength(0);
  });

  it('二级：按名未命中 → PRESET_NOT_FOUND', async () => {
    const { service } = setup({ presetName: '不存在的预设' });
    await expect(service.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_PRESET_NOT_FOUND',
    });
  });

  it('三级：惰性建预设（名=管家预设-<orgId>），create 后立即 publish，再建管家 agent', async () => {
    const { agents, presets, service } = setup();

    const ref = await service.ensureButlerAgent({ orgId: 'org-a' });

    expect(presets.created).toHaveLength(1);
    const created = presets.created[0];
    expect(created?.name).toBe(`${BUTLER_AGENT_PRESET_NAME_PREFIX}org-a`);
    expect(created?.orgId).toBe('org-a');
    expect(created?.manifest.systemPrompt).toContain('org-a');
    expect(created?.manifest.plugins).toMatchObject([
      { name: 'local-echo', package: '/app/runtime/dsh/plugins/llm-echo.mjs', config: { mode: 'echo' } },
    ]);
    expect(presets.published).toEqual(['ps_lazy000000000000000000000']);
    expect(ref.presetId).toBe('ps_lazy000000000000000000000');
    expect(agents.created[0]).toMatchObject({ agentKind: 'butler', orgId: 'org-a' });
  });

  it('三级：惰性预设同名冲突 → 按名重读既有 published 预设，不覆盖 manifest', async () => {
    const presets = new FakePresets();
    presets.conflictOnCreate = true;
    presets.byName = presetRow({ presetId: 'ps_existing-lazy' });
    const agents = new FakeAgents();
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
    });

    const ref = await svc.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref.presetId).toBe('ps_existing-lazy');
    expect(presets.published).toHaveLength(0);
    expect(agents.created[0]?.presetId).toBe('ps_existing-lazy');
  });

  it('三级：建前按名复用（含 draft），命中不新建；reused 日志带 name 与 presetId', async () => {
    const presets = new FakePresets();
    presets.byName = presetRow({ presetId: 'ps_reused', name: `${BUTLER_AGENT_PRESET_NAME_PREFIX}org-a` });
    const agents = new FakeAgents();
    const infos: string[] = [];
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
      logger: { info: (message: string) => infos.push(message), warn: () => {} },
    });

    const ref = await svc.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref.presetId).toBe('ps_reused');
    expect(presets.created).toHaveLength(0);
    expect(presets.findByNameCalls[0]).toMatchObject({ orgId: 'org-a', includeDraft: true });
    expect(infos).toEqual([
      `[butler] preset reused name=${BUTLER_AGENT_PRESET_NAME_PREFIX}org-a preset=ps_reused`,
    ]);
  });

  it('三级：复用上次半途留下的 draft → 补发布后返回，不新建', async () => {
    const presets = new FakePresets();
    presets.byName = presetRow({ presetId: 'ps_draft-reuse', status: 'draft', publishedAt: null });
    const agents = new FakeAgents();
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
    });

    const ref = await svc.ensureButlerAgent({ orgId: 'org-a' });

    expect(presets.created).toHaveLength(0);
    expect(presets.published).toEqual(['ps_draft-reuse']);
    expect(ref.presetId).toBe('ps_draft-reuse');
  });

  it('并发：建 agent 撞唯一索引 → 重读既有管家 agent 返回，不建第二条', async () => {
    const agents = new FakeAgents();
    agents.conflictOnCreate = true;
    agents.byKind = agentRow({ agentId: 'agt_race-winner', presetId: 'ps_race' });
    const presets = new FakePresets();
    presets.byId = presetRow({ presetId: 'ps_race' });
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: presets as unknown as PresetRepository,
      config: { explicitPresetId: 'ps_race' },
    });

    const ref = await svc.ensureButlerAgent({ orgId: 'org-a' });

    expect(ref).toEqual({ agentId: 'agt_race-winner', presetId: 'ps_race' });
  });

  it('仓储查询异常 → STORE_UNAVAILABLE（不泄露 PG 原文归类）', async () => {
    const agents = new FakeAgents();
    agents.findActiveByKind = async () => {
      throw new Error('connection reset');
    };
    const svc = createButlerAgentService({
      agents: agents as unknown as IdentityRepository,
      presets: new FakePresets() as unknown as PresetRepository,
    });
    let caught: unknown;
    try {
      await svc.ensureButlerAgent({ orgId: 'org-a' });
    } catch (error) {
      caught = error;
    }
    expectResolveError(caught, 'BUTLER_AGENT_STORE_UNAVAILABLE');
  });

  it('orgId 为空 → UNRESOLVED', async () => {
    const { service } = setup();
    await expect(service.ensureButlerAgent({ orgId: '   ' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_UNRESOLVED',
    });
  });
});

describe('管家预设 model 四级取值（B30-I45b 追加）', () => {
  async function lazyManifestModel(config: ButlerAgentConfig): Promise<Record<string, unknown>> {
    const { presets, service } = setup(config);
    await service.ensureButlerAgent({ orgId: 'org-a' });
    expect(presets.created).toHaveLength(1);
    return presets.created[0]?.manifest ?? {};
  }

  it('一级：显式 BUTLER_AGENT_MODEL（config.model）命中即用', async () => {
    const manifest = await lazyManifestModel({ model: 'deepseek-qwen-flash' });
    expect(manifest.model).toBe('deepseek-qwen-flash');
  });

  it('二级：无显式模型时回部署默认模型（config.defaultModel 非空即用）', async () => {
    const manifest = await lazyManifestModel({ defaultModel: 'deploy-default-01' });
    expect(manifest.model).toBe('deploy-default-01');
  });

  it('三级：显式与默认都空、回声档开启 → 用 dsh-echo', async () => {
    const manifest = await lazyManifestModel({ echoProvider: true });
    expect(manifest.model).toBe('dsh-echo');
  });

  it('显式模型覆盖回声档：model 非空时不走 dsh-echo', async () => {
    const manifest = await lazyManifestModel({ model: 'deepseek-qwen-flash', echoProvider: true });
    expect(manifest.model).toBe('deepseek-qwen-flash');
  });

  it('四级全空：ensure 即抛 BUTLER_AGENT_MODEL_UNRESOLVED，不把空 model 拖到渲染期', async () => {
    const { service } = setup({ model: '', defaultModel: '', echoProvider: false });
    await expect(service.ensureButlerAgent({ orgId: 'org-a' })).rejects.toMatchObject({
      code: 'BUTLER_AGENT_MODEL_UNRESOLVED',
      message: expect.stringContaining('未配置 BUTLER_AGENT_MODEL 且无部署默认模型'),
    });
  });
});
