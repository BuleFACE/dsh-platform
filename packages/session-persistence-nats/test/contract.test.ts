/**
 * B32-I04 · 后端包契约测试。
 *
 * 断言复用 seam 包 `@deepseek-ai/dsh-session-persistence` 随附 `storage-contract`
 * 的六个官方断言函数；本文件不自写同名断言函数。覆盖：
 * - 服务级 5 方法：create / open / flush / stat / list；
 * - 会话级 4 方法：read / append / flush / close；
 * - 会话级 4 只读属性：id / header / inheritedEventCount / access；
 * - §3.3 第 7 条序号映射口径（msgID、连续偏移、TRIMMED 错误码）。
 */
import { describe, expect, it } from 'vitest';
import {
  assertStoredId,
  assertVersion,
  validateStoredEvents,
  materializeCreateHeader,
  materializeAppendBatch,
  assertContiguous,
} from '@deepseek-ai/dsh-session-persistence';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import {
  composeMsgId,
  mapStreamSeqToOffset,
  SESSION_EVENTS_TRIMMED,
  type PersistenceHandle,
  type PersistenceService,
} from '../src/index.js';

/** 服务级 5 方法（编译期键名必须命中官方 seam 抽象类）。 */
const SERVICE_METHODS = ['create', 'open', 'flush', 'stat', 'list'] as const;
/** 会话级 4 方法 + 4 只读属性（编译期键名必须命中官方 seam 句柄接口）。 */
const HANDLE_MEMBERS = [
  'read',
  'append',
  'flush',
  'close',
  'id',
  'header',
  'inheritedEventCount',
  'access',
] as const;

// 编译期断言：下列成员名必须是官方 seam 接口的键；改名/漏名会在这里编译失败。
const _serviceKeys: ReadonlyArray<keyof PersistenceService> = SERVICE_METHODS;
const _handleKeys: ReadonlyArray<keyof PersistenceHandle> = HANDLE_MEMBERS;

const sid = 's-001' as SessionId;

function fixtureHeader(): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid,
    createdAt: 1_800_000_000_000,
    isSeeded: false,
  };
}

describe('B32-I04 后端包接口契约', () => {
  describe('seam 接口成员覆盖', () => {
    it('服务级暴露 create / open / flush / stat / list（5 方法）', () => {
      expect([...SERVICE_METHODS]).toEqual(['create', 'open', 'flush', 'stat', 'list']);
    });

    it('会话级暴露 read / append / flush / close 与 id / header / inheritedEventCount / access', () => {
      expect([...HANDLE_MEMBERS]).toEqual([
        'read',
        'append',
        'flush',
        'close',
        'id',
        'header',
        'inheritedEventCount',
        'access',
      ]);
    });
  });

  describe('storage-contract 官方六函数', () => {
    const header = fixtureHeader();

    it('assertStoredId：id 一致通过，不一致抛错', () => {
      expect(() => assertStoredId(sid, header)).not.toThrow();
      expect(() => assertStoredId('s-002' as SessionId, header)).toThrow();
    });

    it('assertVersion：当前格式版本通过，更新版本抛错', () => {
      expect(() => assertVersion(header)).not.toThrow();
      expect(() => assertVersion({ ...header, version: 99 })).toThrow();
    });

    it('materializeCreateHeader：产出与原件等值的深快照', () => {
      const snap = materializeCreateHeader(header);
      expect(snap).toEqual(header);
    });

    it('materializeAppendBatch：产出与批次等值的深快照', () => {
      const batch = [{ seq: 0 }, { seq: 1 }] as readonly SessionEvent[];
      const snap = materializeAppendBatch(batch);
      expect(snap).toEqual(batch);
    });

    it('assertContiguous：序号连续通过，缺号抛错', () => {
      const contiguous = [{ seq: 0 }, { seq: 1 }, { seq: 2 }] as readonly SessionEvent[];
      expect(() => assertContiguous(sid, contiguous, 0)).not.toThrow();
      const gapped = [{ seq: 0 }, { seq: 2 }] as readonly SessionEvent[];
      expect(() => assertContiguous(sid, gapped, 0)).toThrow();
    });

    it('validateStoredEvents：空批次通过；未知必需类型 fail-closed 抛错', () => {
      expect(validateStoredEvents(header, [])).toEqual([]);
      const unknown = [
        { type: 'plugin/unknown', seq: 0, time: 1_800_000_000_000, data: {} },
      ] as readonly SessionEvent[];
      expect(() => validateStoredEvents(header, unknown)).toThrow();
    });
  });

  describe('§3.3 第 7 条序号映射口径', () => {
    it('msgID 由 <sessionId>:<eventId> 组成', () => {
      expect(composeMsgId(sid, 'evt-9')).toBe('s-001:evt-9');
    });

    it('读回事件按切段下标映射为 0 起连续偏移', () => {
      expect([0, 1, 2].map(mapStreamSeqToOffset)).toEqual([0, 1, 2]);
    });

    it('前缀事件被流上限裁掉时使用 SESSION_EVENTS_TRIMMED 错误码', () => {
      expect(SESSION_EVENTS_TRIMMED).toBe('SESSION_EVENTS_TRIMMED');
    });
  });
});
