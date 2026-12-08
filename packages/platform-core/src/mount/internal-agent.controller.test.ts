import { describe, expect, it } from 'vitest';
import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PlatformConfig } from '../config/config.loader.js';
import type { AgentIdentity } from '../identity/identity.repository.js';
import type { MountRuntime } from './mount.runtime.js';
import { InternalAgentController } from './internal-agent.controller.js';

const INTERNAL_TOKEN = 'internal-secret-123';
const FACADE_KEY = 'facade-key-abc';

function makeConfig(): PlatformConfig {
  return { archive: { internalToken: INTERNAL_TOKEN } } as unknown as PlatformConfig;
}

const AGENT_BOUND: AgentIdentity = {
  agentId: 'agt_test1',
  orgId: 'org-a',
  displayName: 'default-butler',
  responsibleId: 'svc-e2e',
  status: 'active',
  createdAt: '2026-12-06T00:00:00.000Z',
  presetId: 'ps_test1',
  agentKind: 'member',
  retiredAt: null,
};

const AGENT_UNBOUND: AgentIdentity = { ...AGENT_BOUND, agentId: 'agt_test2', presetId: null };

interface FakeRepo {
  getAgent: (agentId: string) => Promise<AgentIdentity | null>;
  calls: string[];
}

function makeRepository(lookup: (agentId: string) => AgentIdentity | null): FakeRepo {
  const calls: string[] = [];
  return {
    calls,
    async getAgent(agentId: string) {
      calls.push(agentId);
      return lookup(agentId);
    },
  };
}

function makeController(runtime: MountRuntime): InternalAgentController {
  return new InternalAgentController(makeConfig(), runtime);
}

describe('InternalAgentController · 内部读 agent 口（B30-I37a）', () => {
  it('已绑预设 → 200 形状，presetId / orgId / status 与库里一致', async () => {
    const repo = makeRepository(() => AGENT_BOUND);
    const controller = makeController({ agentRepository: repo } as unknown as MountRuntime);

    const body = await controller.read(INTERNAL_TOKEN, 'agt_test1');

    expect(body).toEqual({
      agentId: AGENT_BOUND.agentId,
      orgId: AGENT_BOUND.orgId,
      presetId: AGENT_BOUND.presetId,
      status: AGENT_BOUND.status,
    });
    expect(repo.calls).toEqual(['agt_test1']);
  });

  it('未绑预设 → 200 且 presetId 显式为 null（字段不省略、不回空串）', async () => {
    const repo = makeRepository(() => AGENT_UNBOUND);
    const controller = makeController({ agentRepository: repo } as unknown as MountRuntime);

    const body = await controller.read(INTERNAL_TOKEN, 'agt_test2');

    expect(body).toEqual({
      agentId: AGENT_UNBOUND.agentId,
      orgId: AGENT_UNBOUND.orgId,
      presetId: null,
      status: AGENT_UNBOUND.status,
    });
    expect(body).toHaveProperty('presetId', null);
    expect(repo.calls).toEqual(['agt_test2']);
  });

  it('agent 不存在 → 404 AGENT_NOT_FOUND（错误码沿用既有 agent 端点）', async () => {
    const repo = makeRepository(() => null);
    const controller = makeController({ agentRepository: repo } as unknown as MountRuntime);

    let error: unknown;
    await controller.read(INTERNAL_TOKEN, 'agt_missing').catch((caught) => {
      error = caught;
    });
    expect(error).toBeInstanceOf(NotFoundException);
    const response = (error as NotFoundException).getResponse() as { error: { code: string } };
    expect(response.error.code).toBe('AGENT_NOT_FOUND');
    expect(repo.calls).toEqual(['agt_missing']);
  });

  it.each([
    ['缺头', undefined],
    ['空串', ''],
    ['错值', 'wrong-secret'],
    ['多段/空白', 'two words token'],
    ['facade apiKey 不得充当内部令牌', FACADE_KEY],
  ])('%s → 401 fail-closed，且不调仓储', async (_label, token) => {
    const repo = makeRepository(() => AGENT_BOUND);
    const controller = makeController({ agentRepository: repo } as unknown as MountRuntime);
    await expect(controller.read(token, 'agt_test1')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repo.calls).toHaveLength(0);
  });

  it('PG 休眠（仓储未装配）→ 503 UPSTREAM_UNAVAILABLE', async () => {
    const controller = makeController({} as unknown as MountRuntime);
    await expect(controller.read(INTERNAL_TOKEN, 'agt_test1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
