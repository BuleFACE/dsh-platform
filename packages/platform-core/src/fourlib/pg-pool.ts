/**
 * 四库 PG 连接池抽象：只暴露 provider / 归属注册表需要的 query/end 最小接口，
 * 便于测试注入 fake pool，也避免业务层直接耦合 pg 类型。
 *
 * `pg` 为可选运行期依赖：未启用 fourlib PG 时不在顶层加载。
 */
export interface PgQueryRow {
  [key: string]: unknown;
}

export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: PgQueryRow[] }>;
  end(): Promise<void>;
}

/** 惰性加载 pg；连接串来自配置，不写死。 */
export function createFourLibPgPool(connectionString: string, poolMax: number): PgPoolLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pg = require('pg') as { Pool: new (opts: Record<string, unknown>) => PgPoolLike };
  return new pg.Pool({ connectionString, max: poolMax });
}
