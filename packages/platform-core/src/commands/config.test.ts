/**
 * B33-I08 单测：命令面 flag 解析 + orgId/sessionId 白名单 + 回落链。
 *
 * 判据（契约 §7.1 / D3 裁决）：
 * - 取值仅 off|on、默认 off；非法值拒绝启动（fail-closed，不静默降级）；
 * - off 下仅白名单内 (orgId, sessionId) 走新路由；on 全开；
 * - NATS 地址按回落链取第一个非空。
 */

import { describe, expect, it } from 'vitest';
import {
  busActive,
  isWhitelisted,
  parseCommandBusConfig,
  parseCommandBusFlag,
  parseWhitelist,
} from './config.js';

describe('flag 解析', () => {
  it('缺省 / null / 空串 → off（默认 off）', () => {
    expect(parseCommandBusFlag(undefined)).toBe('off');
    expect(parseCommandBusFlag(null)).toBe('off');
    expect(parseCommandBusFlag('')).toBe('off');
    expect(parseCommandBusFlag('   ')).toBe('off');
  });

  it('off / on 大小写与首尾空白归一接受', () => {
    expect(parseCommandBusFlag('on')).toBe('on');
    expect(parseCommandBusFlag('OFF')).toBe('off');
    expect(parseCommandBusFlag(' On ')).toBe('on');
  });

  it.each(['yes', '1', 'onx', 'enable', 'TRUE'] as const)('非法值 %j 拒绝启动（不静默降级）', (raw) => {
    expect(() => parseCommandBusFlag(raw)).toThrow(/DSH_COMMAND_BUS 非法值/);
  });
});

describe('白名单解析', () => {
  it('缺省 / null → 空数组', () => {
    expect(parseWhitelist(undefined)).toEqual([]);
    expect(parseWhitelist(null)).toEqual([]);
    expect(parseWhitelist('')).toEqual([]);
  });

  it('逗号分隔的 orgId:sessionId 条目归一去空白', () => {
    expect(parseWhitelist('org-a:s-1, org-b:s-2')).toEqual([
      { orgId: 'org-a', sessionId: 's-1' },
      { orgId: 'org-b', sessionId: 's-2' },
    ]);
  });

  it.each(['s-1', ':', ':s-1', 'org-a:', 'org-a:s-1:extra'] as const)(
    '畸形条目 %j 启动期抛错',
    (raw) => {
      expect(() => parseWhitelist(raw)).toThrow(/DSH_COMMAND_BUS_ALLOWLIST/);
    },
  );
});

describe('白名单命中', () => {
  const list = parseWhitelist('org-a:s-1, *:s-2, org-b:*');

  it('精确命中', () => {
    expect(isWhitelisted(list, 'org-a', 's-1')).toBe(true);
  });

  it('org 通配命中', () => {
    expect(isWhitelisted(list, 'org-x', 's-2')).toBe(true);
  });

  it('session 通配命中', () => {
    expect(isWhitelisted(list, 'org-b', 's-9')).toBe(true);
  });

  it('未命中返回 false', () => {
    expect(isWhitelisted(list, 'org-a', 's-9')).toBe(false);
    expect(isWhitelisted(list, 'org-c', 's-3')).toBe(false);
  });
});

describe('路由激活判定', () => {
  const offConfig = { flag: 'off' as const, whitelist: parseWhitelist('org-a:s-1') };
  const onConfig = { flag: 'on' as const, whitelist: [] };

  it('on：不看白名单，全开', () => {
    expect(busActive(onConfig, 'any-org', 'any-sid')).toBe(true);
  });

  it('off：仅白名单命中走新路由', () => {
    expect(busActive(offConfig, 'org-a', 's-1')).toBe(true);
    expect(busActive(offConfig, 'org-a', 's-2')).toBe(false);
    expect(busActive(offConfig, 'org-z', 's-1')).toBe(false);
  });
});

describe('配置装配与回落链', () => {
  it('全缺省：flag off、空白名单、回落本机', () => {
    const cfg = parseCommandBusConfig({});
    expect(cfg.flag).toBe('off');
    expect(cfg.whitelist).toEqual([]);
    expect(cfg.natsUrl).toBe('nats://127.0.0.1:4222');
    expect(cfg.stateKvName).toBe('dsh_command_state');
    expect(cfg.streamName).toBe('DSH_COMMANDS');
  });

  it('NATS 地址按回落链取第一个非空', () => {
    const cfg = parseCommandBusConfig({
      DSH__COMMANDS__NATS__URL: '',
      DSH__EVENTS__NATS__URL: 'nats://events:4222',
      BUTLER_NATS_URL: 'nats://butler:4222',
    });
    expect(cfg.natsUrl).toBe('nats://events:4222');

    const cfg2 = parseCommandBusConfig({
      BUTLER_NATS_URL: 'nats://butler:4222',
      DSH__C7__NATS__URL: 'nats://c7:4222',
    });
    expect(cfg2.natsUrl).toBe('nats://butler:4222');
  });

  it('apiKey 取自 DSH__FACADE__APIKEY，去空白', () => {
    const cfg = parseCommandBusConfig({ DSH__FACADE__APIKEY: '  secret-key  ' });
    expect(cfg.apiKey).toBe('secret-key');
  });

  it('非法 flag 在装配期即抛错', () => {
    expect(() => parseCommandBusConfig({ DSH_COMMAND_BUS: 'maybe' })).toThrow(/DSH_COMMAND_BUS 非法值/);
  });
});
