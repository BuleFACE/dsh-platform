/**
 * B36-I05 · 真 PG 集成测试专用 vitest 配置。
 *
 * 定位：只收「必须真库才有结论」的用例。这些用例读 `DSH_E2E_PG_URL`
 * （见 `src/fourlib/fourlib.pg.integration.test.ts:21`），缺变量时整组 skip；
 * 本配置不改变该约定，只在 CI 的 integration job 里由真实 postgres:16 service 提供变量。
 *
 * 与默认 `vitest run`（单测门）的区别：
 * - include 只命中真库用例（既有 `*.pg.integration.test.ts` + 后续 `*.realpg.test.ts`），
 *   默认单测门仍跑 `vitest run` 全量，两者互不替换；
 * - 真库用例共享同一个库（各用例自行建表/TRUNCATE），故关掉文件级并行，避免互踩；
 * - 连库/建表比内存单测慢，超时放宽到 30s。
 *
 * 运行前提：`DSH_E2E_PG_URL` 指向一个可写的 PostgreSQL 库（本地临时容器即可），
 * 且该库已跑过四库迁移（`node dist/fourlib/migrate.js`，001~004）。
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'src/fourlib/fourlib.pg.integration.test.ts',
      'src/fourlib/**/*.realpg.test.ts',
      'test/integration/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // 真库用例共享同一个库，串行跑，避免 TRUNCATE / 建表互踩
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
