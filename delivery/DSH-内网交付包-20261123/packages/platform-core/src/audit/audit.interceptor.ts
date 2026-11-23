import { randomUUID } from 'node:crypto';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, Observable, tap, throwError } from 'rxjs';
import { AuditService } from './audit.service.js';

/**
 * HTTP 请求审计拦截器：覆盖 facade 请求（也作用于经过全局拦截器的其它 HTTP 入口）。
 * 审计失败由 AuditService 内部降级，不影响主流程返回。
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<{
      method: string;
      url?: string;
      headers: Record<string, string | undefined>;
      body?: Record<string, unknown>;
      route?: { path?: string };
    }>();

    const start = Date.now();
    const requestId = req.headers['x-request-id'] ?? randomUUID();
    const actor = req.headers['x-user-id'] ?? (typeof req.body?.user === 'string' ? req.body.user : 'anonymous');
    const action = `${req.method} ${req.route?.path ?? req.url ?? 'unknown'}`;
    // 审计自身端点不二次记账，避免归并/查询请求产生噪声事件
    const url = req.url ?? '';
    if (url.startsWith('/internal/audit') || url.startsWith('/admin/audit')) {
      return next.handle();
    }

    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const payload = {
      model: typeof req.body?.model === 'string' ? req.body.model : undefined,
      messageCount: Array.isArray(req.body?.messages) ? req.body.messages.length : undefined,
    };

    return next.handle().pipe(
      tap(() =>
        this.audit.record({
          actor,
          scope: 'user',
          action,
          resourceType: 'facade',
          requestId,
          sessionId,
          status: 'success',
          latencyMs: Date.now() - start,
          payload,
        }),
      ),
      catchError((error: unknown) => {
        void this.audit.record({
          actor,
          scope: 'user',
          action,
          resourceType: 'facade',
          requestId,
          sessionId,
          status: 'failure',
          latencyMs: Date.now() - start,
          payload: { error: String(error instanceof Error ? error.message : error) },
        });
        return throwError(() => error);
      }),
    );
  }
}
