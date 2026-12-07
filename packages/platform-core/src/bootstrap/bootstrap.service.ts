/**
 * B32-I09 · 引导服务（框架无关端口）：空库下建首个智能体与首把凭据；组织缺失时才建组织。
 *
 * 口径（设计 v2.4 §3.5 + 组织语义段）：
 * - `POST /v1/bootstrap` 是本批**唯一的组织写入口**；`org_config` 有行 → 复用其组织标识，
 *   只建智能体与凭据，不新建、不撞唯一约束；无行才创建组织（单组织约束）。
 * - 智能体表非空 → 已引导过，抛 `BootstrapConflictError`（控制器回 409 `ALREADY_BOOTSTRAPPED`）。
 * - 凭据明文只在签发应答返回一次；仓储只存 scrypt 哈希（沿用 `IdentityRepository.issueCredential`）。
 * - 本文件不连池、不读 env；org / agent 端口由装配侧注入，单测用结构假仓储，不连真库。
 *
 * 边界：不做组织 CRUD（B33-C06）、不签发平台令牌（首把是服务凭据，换令牌走 `/v1/auth/token`）、
 * 不写审计（生命周期审计约定 3 归后续 issue 承接，本条只落引导本身）。
 */

import { generateUlid } from '@dsh/shared';
import type {
  AgentCredential,
  AgentIdentity,
  AgentKind,
  AgentStatus,
} from '../identity/identity.repository.js';

/* ───────────────────────────── 端口 ───────────────────────────── */

/** 组织配置端口（`OrgConfigRepository` 结构上即满足；本条只用到 `list` / `upsert`）。 */
export interface BootstrapOrgPort {
  list(options?: { limit?: number }): Promise<Array<{ orgId: string; name: string }>>;
  upsert(input: {
    orgId: string;
    name: string;
    members: Array<{ uid: string; role: 'owner' | 'admin' | 'member' }>;
  }): Promise<{ orgId: string }>;
}

/** 智能体 / 凭据端口（`IdentityRepository` 结构上即满足；本条只用到这三个方法）。 */
export interface BootstrapAgentPort {
  listAgents(
    orgId: string,
    options?: { status?: AgentStatus; limit?: number },
  ): Promise<AgentIdentity[]>;
  createAgent(input: {
    orgId: string;
    displayName: string;
    responsibleId: string;
    agentKind?: AgentKind;
  }): Promise<AgentIdentity>;
  issueCredential(input: { agentId: string }): Promise<{
    credential: AgentCredential;
    secret: string;
  }>;
}

/** 已引导过：控制器映射 409 `ALREADY_BOOTSTRAPPED`。 */
export class BootstrapConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapConflictError';
  }
}

export interface BootstrapResult {
  agentId: string;
  orgId: string;
  credentialId: string;
  /** 首把服务凭据明文：**仅本次响应返回一次**，之后不可再查。 */
  secret: string;
  /** 本次是否新建了组织；复用既有组织时为 `false`。 */
  orgCreated: boolean;
  orgName: string;
  createdAt: string;
}

/** 引导主体：组织首个 owner 与智能体负责人都挂它，门户用户面尚未启用。 */
export const BOOTSTRAP_PRINCIPAL_UID = 'svc:bootstrap';
const DEFAULT_ORG_NAME = 'default';
const DEFAULT_AGENT_NAME = 'bootstrap-agent';

/** 组织 id 形状：`org_` + ULID（与 `agt_` / `cred_` 同前缀口径）。 */
function newOrgId(): string {
  return `org_${generateUlid()}`;
}

export class BootstrapService {
  constructor(
    private readonly orgs: BootstrapOrgPort,
    private readonly agents: BootstrapAgentPort,
  ) {}

  async bootstrap(input: { agentName?: string; orgName?: string }): Promise<BootstrapResult> {
    const existing = await this.orgs.list({ limit: 1 });
    const org = existing[0];

    let orgId: string;
    let orgCreated: boolean;
    let orgName: string;

    if (org !== undefined) {
      // 复用路径：该组织下已有智能体（含历史创建）→ 引导已完成，拒绝重复引导。
      const existingAgents = await this.agents.listAgents(org.orgId, { limit: 1 });
      if (existingAgents.length > 0) {
        throw new BootstrapConflictError('ALREADY_BOOTSTRAPPED');
      }
      orgId = org.orgId;
      orgCreated = false;
      orgName = org.name;
    } else {
      orgId = newOrgId();
      orgName = (input.orgName ?? '').trim() || DEFAULT_ORG_NAME;
      const created = await this.orgs.upsert({
        orgId,
        name: orgName,
        members: [{ uid: BOOTSTRAP_PRINCIPAL_UID, role: 'owner' }],
      });
      orgId = created.orgId;
      orgCreated = true;
    }

    const agentName = (input.agentName ?? '').trim() || DEFAULT_AGENT_NAME;
    const agent = await this.agents.createAgent({
      orgId,
      displayName: agentName,
      responsibleId: BOOTSTRAP_PRINCIPAL_UID,
      agentKind: 'member',
    });
    const { credential, secret } = await this.agents.issueCredential({ agentId: agent.agentId });

    return {
      agentId: agent.agentId,
      orgId,
      credentialId: credential.credentialId,
      secret,
      orgCreated,
      orgName,
      createdAt: agent.createdAt,
    };
  }
}
