import { describe, expect, it } from 'vitest';
import { intersectAndNamespace, intersectTools } from './tool-intersection.js';
import {
  defaultConnectionId,
  findDuplicateExposedTools,
  findRawNameCollisions,
  normalizeExposedToolName,
  qualifyToolName,
  ToolNamespaceError,
} from './tool-namespace.js';

describe('M2.3 三级工具交集', () => {
  it('平台允许 ∩ 插件声明 ∩ 令牌授权：仅 a 进入交集，其余列入 excluded', () => {
    const result = intersectTools(
      ['search', 'read', 'delete'], // 平台允许集
      ['search', 'read', 'upload'], // 插件声明集
      ['search', 'run'], // 令牌授权集
    );
    expect(result.allowed).toEqual(['search']);
    expect(result.excluded).toEqual(['delete', 'read', 'run', 'upload']);
  });

  it('三集完全一致 → 全部 allowed，excluded 为空；空集 → allowed 为空', () => {
    const same = intersectTools(['a', 'b'], ['b', 'a'], ['a', 'b']);
    expect(same.allowed).toEqual(['a', 'b']);
    expect(same.excluded).toEqual([]);

    const empty = intersectTools([], ['a'], ['a']);
    expect(empty.allowed).toEqual([]);
  });
});

describe('工具命名空间（issue #453）：暴露名 = `<connectionId>__<tool>`', () => {
  it('交集判定用原始名，输出暴露名与原始名同序一一对应', () => {
    const connectionId = 'mcp_01J9ABCDEFGHJKMNPQRSTVWXYZ';
    const result = intersectAndNamespace(['search', 'read'], ['search', 'read'], ['search'], connectionId);

    expect(result.allowed).toEqual(['search']);
    expect(result.exposed).toEqual([`${connectionId}__search`]);
    expect(result.excluded).toEqual(['read']);
    expect(result.connectionId).toBe(connectionId);
  });

  it('connectionId 只由不可变端点推导：同名端点恒等、异名端点不同（与连接显示名无关）', () => {
    const a = defaultConnectionId('https://hub.example.com/mcp/alpha');
    const b = defaultConnectionId('https://hub.example.com/mcp/alpha');
    const c = defaultConnectionId('https://hub.example.com/mcp/beta');

    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^conn_[0-9a-f]{12}$/);
  });

  it('分隔符为 `__`：`/`、`\\`、空白一律拒绝（平台穿越策略 + 模型侧工具名正则不接受 `/`）', () => {
    for (const bad of ['notion/search', 'notion\\search', 'notion search', '../env', 'a..b']) {
      expect(() => qualifyToolName('mcp_01J9ABCDEFGHJKMNPQRSTVWXYZ', bad)).toThrow(ToolNamespaceError);
    }
    for (const bad of ['conn__x', 'conn/x', 'conn x', '']) {
      expect(() => qualifyToolName(bad, 'search')).toThrow(ToolNamespaceError);
    }
  });

  it('原始名不得含分隔符（保证暴露名可无歧义反解）；超长暴露名拒绝而非截断', () => {
    expect(() => qualifyToolName('conn_0123456789ab', 'a__b')).toThrow(/分隔符/);
    const longRaw = 'x'.repeat(64);
    expect(() => qualifyToolName('conn_0123456789ab', longRaw)).toThrow(/超长/);
  });

  it('归一同时收原始名与暴露名：两条路径收敛到同一暴露名', () => {
    const connectionId = 'conn_0123456789ab';
    const fromRaw = normalizeExposedToolName(connectionId, 'search');
    const fromExposed = normalizeExposedToolName(connectionId, `${connectionId}__search`);

    expect(fromRaw).toEqual({ connectionId, raw: 'search', exposed: `${connectionId}__search` });
    expect(fromExposed).toEqual(fromRaw);
    // 别的连接的前缀不得冒用
    expect(() => normalizeExposedToolName('conn_ffffffffffff', `${connectionId}__search`)).toThrow(
      ToolNamespaceError,
    );
  });

  it('冲突检测：同会话暴露名重复即报；跨连接同名原始工具不混淆但登记', () => {
    const a = 'conn_aaaaaaaaaaaa';
    const b = 'conn_bbbbbbbbbbbb';
    expect(findDuplicateExposedTools([{ connectionId: a, tools: ['search'] }, { connectionId: a, tools: ['search'] }])).toEqual([
      `${a}__search`,
    ]);
    expect(findDuplicateExposedTools([{ connectionId: a, tools: ['search'] }, { connectionId: b, tools: ['search'] }])).toEqual([]);

    expect(
      findRawNameCollisions([{ connectionId: a, tools: ['search', 'read'] }, { connectionId: b, tools: ['search'] }]),
    ).toEqual([{ tool: 'search', connectionIds: [a, b].sort() }]);
  });
});
