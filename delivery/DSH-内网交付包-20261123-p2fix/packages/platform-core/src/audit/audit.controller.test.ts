import { describe, expect, it } from 'vitest';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { AuditController } from './audit.controller.js';
import type { AuditService } from './audit.service.js';
import type { AuditEventInput } from './audit.types.js';

const EVENTS: AuditEventInput[] = [
  { actor: 'u-1', scope: 'user', action: 'portal.message', status: 'success', sessionId: 's-1' },
  { actor: 'u-2', scope: 'user', action: 'portal.message', status: 'failure' },
];

function stubServiceEmpty(): AuditService {
  const service = {
    ingestToken: '',
    adminToken: '',
    async ingest() {
      return { accepted: 0 };
    },
    async query() {
      return { items: [], total: 0, page: 1, pageSize: 20 };
    },
  };
  return service as unknown as AuditService;
}

function stubService(): AuditService {
  const calls: Array<{ method: string; payload: unknown }> = [];
  const service = {
    ingestToken: 'ingest-secret',
    adminToken: 'admin-secret',
    async ingest(events: AuditEventInput[]) {
      calls.push({ method: 'ingest', payload: events });
      return { accepted: events.length };
    },
    async query(q: unknown) {
      calls.push({ method: 'query', payload: q });
      return { items: [], total: 0, page: 1, pageSize: 20 };
    },
  };
  return service as unknown as AuditService;
}

describe('AuditController', () => {
  it('携带正确 X-Audit-Token 接收批量事件', async () => {
    const controller = new AuditController(stubService());
    const result = await controller.ingest('ingest-secret', { events: EVENTS });
    expect(result).toEqual({ accepted: 2 });
  });

  it('token 错误或缺失 → 401', async () => {
    const controller = new AuditController(stubService());
    await expect(controller.ingest('wrong', { events: EVENTS })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.ingest(undefined, { events: EVENTS })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('事件缺字段 → 400', async () => {
    const controller = new AuditController(stubService());
    await expect(controller.ingest('ingest-secret', { events: [{ actor: 'x' } as AuditEventInput] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('也接收单事件（event 字段或裸对象）', async () => {
    const controller = new AuditController(stubService());
    const single = await controller.ingest('ingest-secret', { event: EVENTS[0] });
    expect(single).toEqual({ accepted: 1 });
    const bare = await controller.ingest('ingest-secret', EVENTS[0]);
    expect(bare).toEqual({ accepted: 1 });
  });

  it('配置侧 token 为空时 fail-closed：空头/任意头一律 401，不再短路放行', async () => {
    const controller = new AuditController(stubServiceEmpty());
    await expect(controller.ingest(undefined, { events: EVENTS })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.ingest('', { events: EVENTS })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.ingest('anything', { events: EVENTS })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.list(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.list('anything')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('admin 查询：正确 token 放行，错误 token → 401', async () => {
    const controller = new AuditController(stubService());
    await expect(controller.list('admin-secret', '2026-11-22T00:00:00Z', undefined, 'u-1', 'session.open', 's-1', undefined, '1', '20')).resolves.toBeDefined();
    await expect(controller.list('nope', undefined, undefined, 'u-1')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
