/**
 * M2.3 MCP 令牌服务。
 *
 * - 用户主令牌：库存记录只存 hash + salt，明文只在签发时返回一次，内存中不落明文；
 * - 派生令牌：按 {pluginId, sessionId} 派生，TTL 跟会话，scope 限该 server + allowedTools；
 *   支持轮换（旧令牌吊销）/ 吊销 / 审计导出（导出不含明文、不含 hash）。
 * - 不引入新依赖；hash 使用 node crypto scrypt。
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

export class MainTokenService {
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

  /** 审计/列出：只暴露非敏感字段，永不含明文 */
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
  /** 限定可访问的 MCP server */
  server: string;
  /** 该令牌授权的工具集 */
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

  issue(input: DerivedTokenInput): IssuedToken {
    if (!input.pluginId.trim()) throw new McpTokenError('pluginId 不能为空', 'pluginId');
    if (!input.sessionId.trim()) throw new McpTokenError('sessionId 不能为空', 'sessionId');
    if (!input.server.trim()) throw new McpTokenError('server 不能为空', 'server');
    if (input.ttlMs <= 0) throw new McpTokenError('ttlMs 必须大于 0', 'ttlMs');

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
    return record;
  }

  /** 轮换：签发新派生令牌，旧令牌吊销；新令牌继承会话/scope，rotatedFrom 指向旧令牌 */
  rotate(tokenId: string, ttlMs: number): IssuedToken {
    const old = this.records.get(tokenId);
    if (!old || old.revokedAt) throw new McpTokenError('令牌不存在或已吊销', 'tokenId');
    const issued = this.issue({
      mainTokenId: old.mainTokenId,
      userId: old.userId,
      pluginId: old.pluginId,
      sessionId: old.sessionId,
      server: old.server,
      allowedTools: old.allowedTools,
      ttlMs,
    });
    const newRecord = this.records.get(issued.tokenId);
    if (newRecord) newRecord.rotatedFrom = tokenId;
    old.revokedAt = new Date().toISOString();
    return issued;
  }

  revoke(tokenId: string): boolean {
    const record = this.records.get(tokenId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date().toISOString();
    return true;
  }

  isExpired(record: DerivedTokenRecord): boolean {
    return Date.now() > new Date(record.expiresAt).getTime();
  }

  /** 审计导出：不含明文、hash、salt */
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
