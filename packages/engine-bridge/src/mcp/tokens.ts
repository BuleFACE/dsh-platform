/**
 * 引擎 Pod 内自包含 MCP 令牌子集（移植自 platform-core/src/mcp/tokens.ts，口径一致）。
 *
 * 说明：引擎桥保持零外部运行时依赖，不引用 @dsh/shared；本文件与平台侧令牌模型一一对应，
 * 段 2 收敛为共享库。库存只存 hash + salt，明文只在签发时返回一次。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export class McpTokenError extends Error {
  constructor(
    public readonly reason: string,
    public readonly field?: string,
  ) {
    super(`mcp token: ${field ? `${field} — ` : ''}${reason}`);
    this.name = 'McpTokenError';
  }
}

function randomSecret(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}

function hashSecret(secret: string, salt: string): string {
  return scryptSync(secret, salt, 32).toString('hex');
}

function splitPlaintext(plaintext: string): { tokenId: string; secret: string } | null {
  const idx = plaintext.indexOf('.');
  if (idx <= 0 || idx === plaintext.length - 1) return null;
  return { tokenId: plaintext.slice(0, idx), secret: plaintext.slice(idx + 1) };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// ---------- 主令牌 ----------

export interface MainTokenRecord {
  tokenId: string;
  userId: string;
  hash: string;
  salt: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface IssuedToken {
  tokenId: string;
  plaintext: string;
}

export interface MainTokenLookup {
  getActive(mainTokenId: string): { userId: string } | null;
}

export class MainTokenService implements MainTokenLookup {
  private readonly records = new Map<string, MainTokenRecord>();

  issue(userId: string): IssuedToken {
    if (!userId.trim()) throw new McpTokenError('userId 不能为空', 'userId');
    const tokenId = `mt-${randomBytes(8).toString('hex')}`;
    const secret = randomSecret();
    const salt = randomBytes(16).toString('hex');
    this.records.set(tokenId, {
      tokenId,
      userId,
      hash: hashSecret(secret, salt),
      salt,
      createdAt: new Date().toISOString(),
      revokedAt: null,
      lastUsedAt: null,
    });
    return { tokenId, plaintext: `${tokenId}.${secret}` };
  }

  verify(plaintext: string): MainTokenRecord | null {
    const parts = splitPlaintext(plaintext);
    if (!parts) return null;
    const record = this.records.get(parts.tokenId);
    if (!record || record.revokedAt) return null;
    if (!safeEqual(record.hash, hashSecret(parts.secret, record.salt))) return null;
    record.lastUsedAt = new Date().toISOString();
    return record;
  }

  revoke(tokenId: string): boolean {
    const record = this.records.get(tokenId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date().toISOString();
    return true;
  }

  getActive(mainTokenId: string): { userId: string } | null {
    const record = this.records.get(mainTokenId);
    if (!record || record.revokedAt) return null;
    return { userId: record.userId };
  }

  list(): Array<Omit<MainTokenRecord, 'hash' | 'salt'>> {
    return [...this.records.values()].map((r) => ({
      tokenId: r.tokenId,
      userId: r.userId,
      createdAt: r.createdAt,
      revokedAt: r.revokedAt,
      lastUsedAt: r.lastUsedAt,
    }));
  }
}

// ---------- 派生令牌 ----------

export interface DerivedTokenInput {
  mainTokenId: string;
  userId: string;
  pluginId: string;
  sessionId: string;
  server: string;
  allowedTools: string[];
  ttlMs: number;
}

export interface DerivedTokenRecord {
  tokenId: string;
  mainTokenId: string;
  userId: string;
  pluginId: string;
  sessionId: string;
  server: string;
  allowedTools: string[];
  hash: string;
  salt: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  rotatedFrom: string | null;
}

export class DerivedTokenService {
  private readonly records = new Map<string, DerivedTokenRecord>();

  constructor(private readonly mainLookup?: MainTokenLookup) {}

  issue(input: DerivedTokenInput): IssuedToken {
    if (!input.userId.trim()) throw new McpTokenError('userId 不能为空', 'userId');
    if (!input.pluginId.trim()) throw new McpTokenError('pluginId 不能为空', 'pluginId');
    if (!input.sessionId.trim()) throw new McpTokenError('sessionId 不能为空', 'sessionId');
    if (!input.server.trim()) throw new McpTokenError('server 不能为空', 'server');
    if (input.ttlMs <= 0) throw new McpTokenError('ttlMs 必须大于 0', 'ttlMs');
    if (!Array.isArray(input.allowedTools) || input.allowedTools.length === 0) {
      throw new McpTokenError('allowedTools 必须为非空数组', 'allowedTools');
    }
    if (input.allowedTools.some((t) => typeof t !== 'string' || t.trim() === '')) {
      throw new McpTokenError('allowedTools 存在非法项', 'allowedTools');
    }

    if (this.mainLookup) {
      const main = this.mainLookup.getActive(input.mainTokenId);
      if (!main) throw new McpTokenError('mainTokenId 不存在或已吊销', 'mainTokenId');
      if (main.userId !== input.userId.trim()) {
        throw new McpTokenError('派生令牌 userId 与主令牌主体不一致', 'userId');
      }
    }

    const tokenId = `dt-${randomBytes(8).toString('hex')}`;
    const secret = randomSecret();
    const salt = randomBytes(16).toString('hex');
    const now = Date.now();
    this.records.set(tokenId, {
      tokenId,
      mainTokenId: input.mainTokenId,
      userId: input.userId,
      pluginId: input.pluginId,
      sessionId: input.sessionId,
      server: input.server,
      allowedTools: [...input.allowedTools],
      hash: hashSecret(secret, salt),
      salt,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + input.ttlMs).toISOString(),
      revokedAt: null,
      rotatedFrom: null,
    });
    return { tokenId, plaintext: `${tokenId}.${secret}` };
  }

  verify(plaintext: string): DerivedTokenRecord | null {
    const parts = splitPlaintext(plaintext);
    if (!parts) return null;
    const record = this.records.get(parts.tokenId);
    if (!record || record.revokedAt) return null;
    if (Date.now() > new Date(record.expiresAt).getTime()) return null;
    if (!safeEqual(record.hash, hashSecret(parts.secret, record.salt))) return null;
    if (this.mainLookup && !this.mainLookup.getActive(record.mainTokenId)) return null;
    return record;
  }

  revoke(tokenId: string): boolean {
    const record = this.records.get(tokenId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date().toISOString();
    return true;
  }

  auditExport(): Array<Omit<DerivedTokenRecord, 'hash' | 'salt'>> {
    return [...this.records.values()].map((r) => ({
      tokenId: r.tokenId,
      mainTokenId: r.mainTokenId,
      userId: r.userId,
      pluginId: r.pluginId,
      sessionId: r.sessionId,
      server: r.server,
      allowedTools: [...r.allowedTools],
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      revokedAt: r.revokedAt,
      rotatedFrom: r.rotatedFrom,
    }));
  }
}
