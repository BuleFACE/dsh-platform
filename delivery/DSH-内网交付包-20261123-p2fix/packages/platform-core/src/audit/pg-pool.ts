/**
 * PG 连接池抽象：只暴露审计服务需要的 query/end 最小接口，
 * 便于测试注入 fake pool，也避免在服务层直接耦合 pg 类型。
 */
export interface PgQueryRow {
  [key: string]: unknown;
}

export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: PgQueryRow[] }>;
  end(): Promise<void>;
}

/**
 * 惰性加载 pg：未启用审计（audit.pg.enabled=false）时不要求 pg 包存在；
 * 连接串来自配置，不写死。
 */
export function createPgPool(connectionString: string, poolMax: number): PgPoolLike {
  // pg 为可选运行期依赖：未启用审计时不加载，避免顶层 import 在缺包时炸掉启动
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pg = require('pg') as { Pool: new (opts: Record<string, unknown>) => PgPoolLike };
  return new pg.Pool({ connectionString, max: poolMax });
}
