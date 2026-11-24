/**
 * 会话绑定记录（移植自 platform-core/src/mcp/bind.ts，口径一致）。
 * 记录只存 tokenId / tokenRef，明文令牌不落记录、不进 patch、不进审计。
 */
import type { SignedFragment } from './fragment.js';

export interface BindRequestEntry {
  pluginId: string;
  fragment: SignedFragment;
  token: string;
  requestedTools?: string[];
}

export interface BoundPlugin {
  pluginId: string;
  server: string;
  tokenRef: string;
  tokenId: string;
  allowedTools: string[];
  lazy: boolean;
  timeout: number;
  boundAt: string;
}

export interface SessionBindRecord {
  sessionId: string;
  principal: string;
  plugins: BoundPlugin[];
  patchGeneration: number;
  boundAt: string;
}

export class SessionBindStore {
  private readonly records = new Map<string, SessionBindRecord>();

  get(sessionId: string): SessionBindRecord | undefined {
    return this.clone(this.records.get(sessionId));
  }

  has(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  put(record: SessionBindRecord): void {
    this.records.set(record.sessionId, this.clone(record) ?? record);
  }

  delete(sessionId: string): void {
    this.records.delete(sessionId);
  }

  clear(): void {
    this.records.clear();
  }

  private clone(record: SessionBindRecord | undefined): SessionBindRecord | undefined {
    if (!record) return undefined;
    return {
      ...record,
      plugins: record.plugins.map((p) => ({ ...p, allowedTools: [...p.allowedTools] })),
    };
  }
}
