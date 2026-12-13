/**
 * B36-I15 · 四库 PG provider 写路径的时间出口：`createdAt` / `updatedAt` 必须是毫秒 ISO。
 *
 * 缺陷（issue #429，90 机真机取证）：读路径 `rowToResource` 走 `toIso(...)`，写路径 `upsert` 的
 * RETURNING 映射却写成 `String(row?.created_at ?? new Date().toISOString())`。`pg` 把 `timestamptz`
 * 解成 JS `Date`，`String(date)` 的形态是
 * `Sun Dec 13 2026 02:40:53 GMT+0000 (Coordinated Universal Time)`——无毫秒、非 ISO。
 * 后果不是"显示难看"，而是同一字段两次出口形状不同：写响应是上面那串，同库 GET 读回是
 * `2026-12-13T02:40:53.129Z`。契约 `docs/contracts/b36-api-v1.md` §1 要求毫秒精度 ISO 8601；
 * 形状一分叉，按字符串比版本 / 比到期时刻的调用方（`If-Match`、ticker）就会把"没变"判成"变了"。
 *
 * 本文件用假 pool（`PgPoolLike` 只有 `query` / `end`，可直接桩，不需要真 PG）钉住两件事：
 * 1. RETURNING 有行：`createdAt` / `updatedAt` 一律毫秒 ISO，且与读路径（`get` → `rowToResource`）
 *    对同一行给出一模一样的形状；
 * 2. RETURNING 无行（走兜底）：同样毫秒 ISO——不许"有行 `toString()`、无行 `toISOString()`"分叉。
 *
 * 断言一律判**形状**（正则 / 负向正则 / 两字段相等），不 `toEqual` 比时间字面值：
 * 兜底分支取的是真实时钟，比字面值必然 flaky；而"同一输入 → 两条路径结果相等"是确定性的比较，
 * 不依赖时钟。
 */
import { describe, expect, it } from 'vitest';
import { PgFourLibProvider } from './pg-provider.js';
import type { PgPoolLike, PgQueryRow } from './pg-pool.js';

/** 契约 §1 口径：UTC、毫秒三位、`Z` 结尾。 */
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** `Date.prototype.toString()` 的残留特征：带时区缩写段。出现即说明又退回了 `String(date)`。 */
const DATE_TO_STRING_LEAK = /\bGMT[+-]\d{4}\b/;

interface RecordedQuery {
  text: string;
  params: unknown[];
}

/**
 * 假 pool：按语句文本决定 RETURNING 行。
 * `respond` 返回 `[]` 表示"UPDATE 未命中 / INSERT 无返回行"，即 provider 的兜底分支。
 */
class StubPool implements PgPoolLike {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly respond: (text: string) => PgQueryRow[]) {}

  async query(text: string, params: unknown[] = []): Promise<{ rows: PgQueryRow[] }> {
    this.queries.push({ text, params });
    return { rows: this.respond(text) };
  }

  async end(): Promise<void> {
    // 假 pool 无连接可关
  }
}

/** `pg` 的真实形态：`timestamptz` 被驱动解成 `Date` 对象，而不是字符串。 */
const rowWithDates = (created: Date, updated: Date): PgQueryRow => ({
  resource_type: 'knowledge',
  scope: 'user',
  scope_id: 'u1',
  key: 'kb',
  org_id: null,
  value: 'v1',
  label: null,
  payload: null,
  created_at: created,
  updated_at: updated,
});

describe('PgFourLibProvider · upsert 时间出口（B36-I15 / issue #429）', () => {
  it('RETURNING 有行（驱动返回 Date）：两字段都是毫秒 ISO，不是 Date.toString()', async () => {
    const created = new Date('2026-12-13T02:40:53.129Z');
    const updated = new Date('2026-12-13T02:41:07.004Z');
    // UPDATE 未命中 → 落 INSERT，INSERT 返回行（真实 upsert 的首次写入路径）
    const pool = new StubPool((text) =>
      text.startsWith('INSERT') ? [rowWithDates(created, updated)] : [],
    );

    const written = await new PgFourLibProvider(pool).upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u1',
      key: 'kb',
      value: 'v1',
    });

    expect(written.createdAt).toMatch(ISO_MS);
    expect(written.updatedAt).toMatch(ISO_MS);
    // 缺陷形态必须绝迹：`Sun Dec 13 2026 02:40:53 GMT+0000 (...)` 带 GMT 偏移段
    expect(written.createdAt).not.toMatch(DATE_TO_STRING_LEAK);
    expect(written.updatedAt).not.toMatch(DATE_TO_STRING_LEAK);
    // 两个字段不许互相顶替（created 与 updated 在库里是不同时刻）
    expect(written.createdAt).toBe('2026-12-13T02:40:53.129Z');
    expect(written.updatedAt).toBe('2026-12-13T02:41:07.004Z');
  });

  it('RETURNING 有行且是 UPDATE 命中：同样毫秒 ISO（覆盖更新时保留原 createdAt）', async () => {
    const created = new Date('2026-12-13T02:40:53.129Z');
    const updated = new Date('2026-12-13T03:01:00.5Z');
    const pool = new StubPool((text) =>
      text.startsWith('UPDATE') ? [rowWithDates(created, updated)] : [],
    );

    const written = await new PgFourLibProvider(pool).upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u1',
      key: 'kb',
      value: 'v2',
    });

    // UPDATE 命中就不该再发 INSERT
    expect(pool.queries).toHaveLength(1);
    expect(written.createdAt).toMatch(ISO_MS);
    expect(written.updatedAt).toMatch(ISO_MS);
    expect(written.createdAt).toBe('2026-12-13T02:40:53.129Z');
    expect(written.updatedAt).toBe('2026-12-13T03:01:00.500Z');
  });

  it('RETURNING 无行（兜底）：仍然毫秒 ISO，与有行分支同一形状', async () => {
    const pool = new StubPool(() => []);

    const written = await new PgFourLibProvider(pool).upsert({
      resourceType: 'rule',
      scope: 'platform',
      key: 'rule-a',
      value: 'x',
    });

    expect(pool.queries).toHaveLength(2);
    expect(written.createdAt).toMatch(ISO_MS);
    expect(written.updatedAt).toMatch(ISO_MS);
    expect(written.createdAt).not.toMatch(DATE_TO_STRING_LEAK);
    expect(written.updatedAt).not.toMatch(DATE_TO_STRING_LEAK);
    // 兜底时两字段取同一个"现在"，不许差几毫秒（会显得同一次写入有两次时间）
    expect(written.createdAt).toBe(written.updatedAt);
  });

  it('RETURNING 为空值（列意外为 NULL）时也走兜底，不抛、不产出 toString 形态', async () => {
    const pool = new StubPool((text) =>
      text.startsWith('INSERT')
        ? [{ ...rowWithDates(new Date(), new Date()), created_at: null, updated_at: null }]
        : [],
    );

    const written = await new PgFourLibProvider(pool).upsert({
      resourceType: 'param',
      scope: 'platform',
      key: 'theme',
      value: 'dark',
    });

    expect(written.createdAt).toMatch(ISO_MS);
    expect(written.updatedAt).toMatch(ISO_MS);
  });

  it('写路径与读路径同一出口：同一行经 upsert 与经 get 给出完全相同的形状与值', async () => {
    const created = new Date('2026-12-13T02:40:53.129Z');
    const updated = new Date('2026-12-13T02:40:53.129Z');
    const row = rowWithDates(created, updated);
    // 两条查询都返回同一行：INSERT 的 RETURNING / SELECT 的 *. 真实库上写后读回的就是同一行
    const pool = new StubPool(() => [row]);

    const provider = new PgFourLibProvider(pool);
    const written = await provider.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u1',
      key: 'kb',
      value: 'v1',
    });
    const read = await provider.get({ resourceType: 'knowledge', scope: 'user', scopeId: 'u1', key: 'kb' });

    expect(read).not.toBeNull();
    // 同一输入、两条路径 → 确定性相等（这是"同一出口"的证据，不是比时钟）
    expect(written.createdAt).toBe(read?.createdAt);
    expect(written.updatedAt).toBe(read?.updatedAt);
    expect(written.createdAt).toMatch(ISO_MS);
  });

  it('已是 ISO 字符串的行（JSON 中转 / 既有假行）原样保留，不二次变形', async () => {
    const iso = '2026-01-01T00:00:00.000Z';
    const pool = new StubPool((text) =>
      text.startsWith('INSERT') ? [{ created_at: iso, updated_at: iso }] : [],
    );

    const written = await new PgFourLibProvider(pool).upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u1',
      key: 'kb',
      value: 'v1',
    });

    expect(written.createdAt).toBe(iso);
    expect(written.updatedAt).toBe(iso);
    expect(written.createdAt).toMatch(ISO_MS);
  });
});
