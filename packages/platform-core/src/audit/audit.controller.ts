import { timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, Controller, Get, Headers, Inject, Post, Query, UnauthorizedException } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import type { AuditEventInput, AuditQuery } from './audit.types.js';

function isEventInput(value: unknown): value is AuditEventInput {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.actor === 'string' && typeof v.action === 'string' && typeof v.scope === 'string';
}

/**
 * 常量时间比较：先做长度对齐（不等长直接 false，避免 timingSafeEqual 抛错）；
 * 配置侧 token 为空时 fail-closed 返回 false，不再短路放行（空 token 策略由启动守卫兜底）。
 */
function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected) return false;
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 审计接口：
 * - POST /internal/audit/events：LibreChat 操作日志归并接收端，X-Audit-Token 鉴权；
 * - GET  /admin/audit/events：时间 / actor / action / sessionId 过滤 + 分页，X-Admin-Token（配置后启用）。
 */
@Controller()
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  @Post('internal/audit/events')
  async ingest(
    @Headers('x-audit-token') token: string | undefined,
    @Body() body: { events?: AuditEventInput[]; event?: AuditEventInput } | AuditEventInput,
  ): Promise<{ accepted: number }> {
    if (!safeTokenEqual(token, this.audit.ingestToken)) {
      throw new UnauthorizedException('X-Audit-Token 鉴权失败');
    }
    const raw = body as unknown;
    let events: AuditEventInput[];
    if (Array.isArray(raw)) {
      events = raw as AuditEventInput[];
    } else if (Array.isArray((raw as { events?: AuditEventInput[] }).events)) {
      events = (raw as { events: AuditEventInput[] }).events;
    } else {
      const wrapped = raw as { event?: AuditEventInput };
      events = [wrapped.event ?? (raw as AuditEventInput)];
    }

    for (const event of events) {
      if (!isEventInput(event)) throw new BadRequestException('审计事件缺少 actor/scope/action 字段');
    }
    return this.audit.ingest(events);
  }

  @Get('admin/audit/events')
  async list(
    @Headers('x-admin-token') adminToken: string | undefined,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('actor') actor?: string,
    @Query('action') action?: string,
    @Query('session_id') sessionId?: string,
    @Query('resource_type') resourceType?: string,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
  ) {
    if (!safeTokenEqual(adminToken, this.audit.adminToken)) {
      throw new UnauthorizedException('X-Admin-Token 鉴权失败');
    }
    const query: AuditQuery = {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(actor ? { actor } : {}),
      ...(action ? { action } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(resourceType ? { resourceType } : {}),
      ...(page ? { page: Number(page) } : {}),
      ...(pageSize ? { pageSize: Number(pageSize) } : {}),
    };
    return this.audit.query(query);
  }
}
