import { timingSafeEqual } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';

/**
 * 管理端鉴权辅助（与既有审计管理端同一套语义）：
 * - 配置 token 为空时 fail-closed 返回 false；
 * - 常量时间比较，避免时序侧信道；
 * - 长度不等直接 false，避免 timingSafeEqual 抛错。
 */
export function safeAdminTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 管理端守卫：不通过一律 401；空配置不放行。 */
export function assertAdminToken(provided: string | undefined, expected: string): void {
  if (!safeAdminTokenEqual(provided, expected)) {
    throw new UnauthorizedException('X-Admin-Token 鉴权失败');
  }
}
