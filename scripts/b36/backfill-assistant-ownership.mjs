#!/usr/bin/env node
/**
 * B36-I04（issue #407）· 存量 assistant 归属回填（跨库 → 一次性幂等脚本，不是迁移）。
 *
 * 为什么是脚本、不是 `fourlib/migrations/00X_*.sql`：
 *   读侧是平台库 `dsh` 的 `agent_identity`（issue 里写作 `agents`），写侧是四库库 `dsh_fourlib`
 *   的 `fourlib_assistant_ownership`。一个迁移文件只连一个库，跨库没有 JOIN，所以做成脚本：
 *   平台库上 SELECT 出候选集，四库库上按候选集逐条 INSERT。
 *
 * 归属口径（与 003_fourlib_org_id / 004_fourlib_org_unique 对齐，本脚本只写这两个已有列）：
 *   - `assistant_id`  ← `agent_identity.agent_id`（表主键，与四库归属表主键同形）；
 *   - `owner_user_id` ← `agent_identity.responsible_id`（非空 CHECK，DDL 保证 <> ''）；
 *   - `org_id`        ← `DSH__ORG__ORGID`（判据 3：组织边界只从环境读，不猜）；
 *   - `created_at`    ← 本批次单一时间戳（见下「回滚」）。
 *   不写 `fourlib_project_ownership`：本条只回填 assistant 归属。
 *
 * 幂等（判据 2）：
 *   - 只 INSERT 缺失行，`ON CONFLICT (assistant_id) DO NOTHING`——已有归属一律不覆盖
 *     （含「同 org 但 owner 不同」与「org 不同」两种）；
 *   - 二次实跑 `pending=0`、`inserted=0`，行数不变。
 *
 * 租户边界（判据 3、4）：
 *   - 候选集 `WHERE org_id = $1 AND status <> 'retired'`，只碰本 org、非退休 agent；
 *   - 同 `assistant_id` 已有行但 `org_id` 不同 → 计 `conflict_org` 并跳过（跨租户歧义不猜，
 *     对应母版 on_fail「停止并报批」在单行粒度上的落地：跳过 + 计数，不改别人的行）；
 *   - 同 `assistant_id` 已有行但 `org_id IS NULL`（003 里「归属未知」的存量行）→ 计
 *     `conflict_null_org` 并跳过：NULL 是 fail-closed 的来源，替它填一个 org 就是编造归属。
 *
 * 回滚（`--revert`）：
 *   本批次所有插入行共用同一个 `created_at`（毫秒精度 ISO 串，脚本打印），因此
 *   `(created_at = 批次时间戳 AND org_id = 本 org)` 精确圈定「本脚本本批次插入的行」，
 *   `--revert --batch-created-at <ISO>` 按此精确删除。
 *   **限制（不假装精确）**：不传 `--batch-created-at` 时脚本拒绝执行——「最近一批」这类
 *   推断在并发/多次回填下不再精确，宁可拒绝也不猜。
 *
 * 用法：
 *   node scripts/b36/backfill-assistant-ownership.mjs --dry-run          # 只出统计，不写库
 *   node scripts/b36/backfill-assistant-ownership.mjs                    # 实跑（幂等）
 *   node scripts/b36/backfill-assistant-ownership.mjs --revert --batch-created-at <ISO> --dry-run
 *   node scripts/b36/backfill-assistant-ownership.mjs --revert --batch-created-at <ISO>
 *
 * 环境变量（只读，不打印任何连接串明文）：
 *   DSH__ORG__ORGID        必填，本次回填的组织边界（空 = 直接失败，不猜）
 *   DSH__PG__URL           平台库（`agent_identity` 所在 `dsh` 库）；缺省回退到
 *                          DSH__SESSION__PG__URL（session-binding 既有键）、DSH__IDENTITY__PG__URL
 *   DSH__FOURLIB__PG__URL  必填，四库库（`dsh_fourlib`）
 *
 * 退出码：0 成功（含 dry-run）；1 运行期失败；2 用法/配置错误。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

/** 用法/配置类错误（退出码 2），与运行期失败（1）区分开。 */
export class UsageError extends Error {}

/** 平台库连接串的候选键（按优先级；本批既有部署里三个键指向同一个 `dsh` 库）。 */
const PLATFORM_PG_ENV_KEYS = ['DSH__PG__URL', 'DSH__SESSION__PG__URL', 'DSH__IDENTITY__PG__URL'];
const FOURLIB_PG_ENV_KEY = 'DSH__FOURLIB__PG__URL';
const ORG_ENV_KEY = 'DSH__ORG__ORGID';

/** 一次 `= ANY($1::text[])` 的 id 批大小：agent 数量上万时也不至于撑爆单条语句。 */
const ID_CHUNK = 500;

const AGENTS_SQL = `
  SELECT agent_id, responsible_id
    FROM agent_identity
   WHERE org_id = $1
     AND status <> 'retired'
   ORDER BY agent_id`;

const EXISTING_SQL = `
  SELECT assistant_id, org_id
    FROM fourlib_assistant_ownership
   WHERE assistant_id = ANY ($1::text[])`;

/** 判据 2 的落点：DO NOTHING 而非 DO UPDATE——已有归属永不被改写。 */
const INSERT_SQL = `
  INSERT INTO fourlib_assistant_ownership (assistant_id, owner_user_id, org_id, created_at)
  VALUES ($1, $2, $3, $4::timestamptz)
  ON CONFLICT (assistant_id) DO NOTHING
  RETURNING assistant_id`;

const REVERT_SQL = `
  DELETE FROM fourlib_assistant_ownership
   WHERE created_at = $1::timestamptz
     AND org_id = $2
  RETURNING assistant_id`;

const REVERT_COUNT_SQL = `
  SELECT count(*)::int AS n
    FROM fourlib_assistant_ownership
   WHERE created_at = $1::timestamptz
     AND org_id = $2`;

/**
 * 打码：连接串/口令即使被上游塞进报错也只出 `***`。
 * 本脚本任何路径都不打印连接串「原文」，这里只是兜底。
 */
export function scrub(message) {
  return String(message ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://***')
    .replace(/(password|pwd|secret|token)\s*=\s*\S+/gi, '$1=***');
}

function usage() {
  process.stdout.write(
    [
      '用法：node scripts/b36/backfill-assistant-ownership.mjs [选项]',
      '',
      '  --dry-run                     只读库、只出统计，不写任何行',
      '  --revert                      回滚（需配 --batch-created-at）',
      '  --batch-created-at <ISO8601>  本次（或要回滚的）批次时间戳，实跑结束时打印',
      '  -h, --help                    打印本说明',
      '',
      '环境变量：DSH__ORG__ORGID（必填）/ DSH__FOURLIB__PG__URL（必填）/',
      '          DSH__PG__URL（平台库，缺省回退 DSH__SESSION__PG__URL）',
      '',
    ].join('\n'),
  );
}

/** 解析 argv；未知参数一律拒绝（不静默忽略，避免「以为跑了 --dry-run」）。 */
export function parseArgs(argv) {
  const opts = { dryRun: false, revert: false, batchCreatedAt: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--revert') opts.revert = true;
    else if (arg === '--batch-created-at') {
      const value = argv[++i];
      if (value === undefined || value === '') {
        throw new UsageError('--batch-created-at 缺少取值（ISO8601，例如 2026-12-13T02:30:00.123Z）');
      }
      opts.batchCreatedAt = value;
    } else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`未知参数：${arg}`);
  }
  if (opts.batchCreatedAt !== null && Number.isNaN(Date.parse(opts.batchCreatedAt))) {
    throw new UsageError(`--batch-created-at 不是合法时间：${opts.batchCreatedAt}`);
  }
  return opts;
}

/** 配置只从环境读；缺必填项直接失败（判据 3：org 不猜）。 */
export function readConfig(env = process.env) {
  const orgId = (env[ORG_ENV_KEY] ?? '').trim();
  if (orgId === '') {
    throw new UsageError(`缺少 ${ORG_ENV_KEY}：组织边界不猜，未明确前不回填（判据 3）`);
  }

  const fourlibPgUrl = (env[FOURLIB_PG_ENV_KEY] ?? '').trim();
  if (fourlibPgUrl === '') {
    throw new UsageError(`缺少 ${FOURLIB_PG_ENV_KEY}（四库库连接串）`);
  }

  let platformPgUrl = '';
  for (const key of PLATFORM_PG_ENV_KEYS) {
    const value = (env[key] ?? '').trim();
    if (value !== '') {
      platformPgUrl = value;
      break;
    }
  }
  if (platformPgUrl === '') {
    throw new UsageError(`缺少平台库连接串：${PLATFORM_PG_ENV_KEYS.join(' / ')} 一个都没给`);
  }

  return { orgId, platformPgUrl, fourlibPgUrl };
}

function normalizeOrgId(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * 纯函数：把「候选 agent 集」与「四库已有归属」分成 待补 / 已存在 / 冲突 三类。
 * 不碰库，便于用假池单测（本机无 PG 时也能验判据 1–4 的分类逻辑）。
 */
export function buildPlan(agents, existingRows, orgId) {
  const prior = new Map();
  for (const row of existingRows) {
    prior.set(String(row.assistant_id), normalizeOrgId(row.org_id));
  }

  const plan = {
    scanned: agents.length,
    pending: [],
    existing: 0,
    conflictOrg: [],
    conflictNullOrg: [],
    skippedBlankOwner: 0,
  };

  for (const agent of agents) {
    const assistantId = String(agent.agent_id);
    const ownerUserId =
      agent.responsible_id === null || agent.responsible_id === undefined
        ? ''
        : String(agent.responsible_id).trim();

    if (prior.has(assistantId)) {
      const priorOrg = prior.get(assistantId);
      if (priorOrg === null) plan.conflictNullOrg.push(assistantId);
      else if (priorOrg !== orgId) plan.conflictOrg.push(assistantId);
      else plan.existing += 1;
      continue;
    }

    // 四库列 owner_user_id 有 NOT NULL + CHECK(<> '')：空 responsible 插不进去，
    // 也不替它编一个 owner，计 skipped_blank_owner 交给人工（母版 on_fail：不猜）。
    if (ownerUserId === '') {
      plan.skippedBlankOwner += 1;
      continue;
    }

    plan.pending.push({ assistantId, ownerUserId });
  }

  return plan;
}

function statsOf(plan, extra) {
  const conflict = plan.conflictOrg.length + plan.conflictNullOrg.length;
  return {
    scanned: plan.scanned,
    pending: plan.pending.length,
    existing: plan.existing,
    conflict,
    conflictOrg: plan.conflictOrg.length,
    conflictNullOrg: plan.conflictNullOrg.length,
    skippedBlankOwner: plan.skippedBlankOwner,
    ...extra,
  };
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 回填主流程。`platform` / `fourlib` 只要有 `query(text, params)` 即可（真 pg Client 或假池）。
 * dryRun 分支里**没有任何写语句**（判据 1）。
 */
export async function runBackfill({
  platform,
  fourlib,
  orgId,
  dryRun,
  batchCreatedAt = new Date().toISOString(),
}) {
  // 读侧：平台库，只取本 org、非 retired。
  const { rows: agentRows } = await platform.query(AGENTS_SQL, [orgId]);
  const agentIds = agentRows.map((row) => String(row.agent_id));

  // 四库侧：只查这批 id 的既有归属（不做全表扫描）。
  const existingRows = [];
  for (const ids of chunk(agentIds, ID_CHUNK)) {
    const { rows } = await fourlib.query(EXISTING_SQL, [ids]);
    for (const row of rows) existingRows.push(row);
  }

  const plan = buildPlan(agentRows, existingRows, orgId);

  if (dryRun) {
    // 判据 1：dry-run 只统计，不 BEGIN、不 INSERT。
    return {
      mode: 'dry-run',
      orgId,
      ...statsOf(plan, { inserted: 0, skippedAtInsert: 0 }),
      batchCreatedAt: null,
    };
  }

  let inserted = 0;
  if (plan.pending.length > 0) {
    await fourlib.query('BEGIN');
    try {
      for (const item of plan.pending) {
        const { rows } = await fourlib.query(INSERT_SQL, [
          item.assistantId,
          item.ownerUserId,
          orgId,
          batchCreatedAt,
        ]);
        inserted += rows.length;
      }
      await fourlib.query('COMMIT');
    } catch (error) {
      await fourlib.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  // pending 与 inserted 的差 = 读到计划后、插入前被别人占了位（并发），DO NOTHING 跳过。
  return {
    mode: 'apply',
    orgId,
    ...statsOf(plan, { inserted, skippedAtInsert: plan.pending.length - inserted }),
    batchCreatedAt,
  };
}

/**
 * 回滚：按 (created_at = 批次时间戳, org_id = 本 org) 精确删除本脚本本批次插入的行。
 * 不给批次时间戳就拒绝——不推断「最近一批」（见文件头「限制」）。
 */
export async function runRevert({ fourlib, orgId, batchCreatedAt, dryRun }) {
  if (batchCreatedAt === null || batchCreatedAt === undefined || batchCreatedAt === '') {
    throw new Error(
      '--revert 需要 --batch-created-at <ISO>：实跑结束时会打印该值；不推断「最近一批」，避免删错行',
    );
  }

  if (dryRun) {
    const { rows } = await fourlib.query(REVERT_COUNT_SQL, [batchCreatedAt, orgId]);
    return { mode: 'revert-dry-run', orgId, batchCreatedAt, matched: Number(rows[0]?.n ?? 0), deleted: 0 };
  }

  await fourlib.query('BEGIN');
  try {
    const { rows } = await fourlib.query(REVERT_SQL, [batchCreatedAt, orgId]);
    await fourlib.query('COMMIT');
    return {
      mode: 'revert',
      orgId,
      batchCreatedAt,
      matched: rows.length,
      deleted: rows.length,
    };
  } catch (error) {
    await fourlib.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

function formatStats(result) {
  const lines = [
    `BACKFILL mode=${result.mode} org=${result.orgId} scanned=${result.scanned} ` +
      `pending=${result.pending} existing=${result.existing} conflict=${result.conflict} ` +
      `conflict_org=${result.conflictOrg} conflict_null_org=${result.conflictNullOrg} ` +
      `skipped_blank_owner=${result.skippedBlankOwner} inserted=${result.inserted} ` +
      `skipped_at_insert=${result.skippedAtInsert} ` +
      `batch_created_at=${result.batchCreatedAt ?? '-'}`,
    `待补 ${result.pending} 行 / 已存在 ${result.existing} 行 / 冲突跳过 ${result.conflict} 行` +
      `（org_id 不同 ${result.conflictOrg}、org_id 为空 ${result.conflictNullOrg}）` +
      ` / 空 responsible 跳过 ${result.skippedBlankOwner} 行 / 插入 ${result.inserted} 行`,
  ];
  if (result.mode === 'apply') {
    lines.push(
      `批次时间戳 ${result.batchCreatedAt}（回滚：--revert --batch-created-at ${result.batchCreatedAt}）`,
    );
  }
  if (result.mode === 'dry-run') {
    lines.push('dry-run：未执行任何写语句（未 BEGIN / 未 INSERT）。');
  }
  if (result.skippedAtInsert > 0) {
    lines.push(
      `注意：${result.skippedAtInsert} 行在插入时已被他人占用（ON CONFLICT DO NOTHING 跳过，未覆盖）。`,
    );
  }
  return lines.join('\n');
}

async function loadPg() {
  try {
    return await import('pg');
  } catch (error) {
    throw new Error(
      `找不到 pg 模块（脚本依赖运行环境自带的 pg；本机能跑 pnpm install 或直接用镜像内 Node）：${scrub(error)}`,
    );
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    usage();
    return EXIT_OK;
  }
  if (opts.revert && opts.batchCreatedAt === null) {
    throw new UsageError('--revert 需要 --batch-created-at <ISO>（实跑结束时打印该值）');
  }

  const config = readConfig();
  const { Client } = await loadPg();

  const fourlib = new Client({ connectionString: config.fourlibPgUrl });
  const platform = opts.revert ? null : new Client({ connectionString: config.platformPgUrl });

  try {
    await fourlib.connect();
    if (platform !== null) await platform.connect();

    if (opts.revert) {
      const result = await runRevert({
        fourlib,
        orgId: config.orgId,
        batchCreatedAt: opts.batchCreatedAt,
        dryRun: opts.dryRun,
      });
      process.stdout.write(
        `REVERT mode=${result.mode} org=${result.orgId} batch_created_at=${result.batchCreatedAt} ` +
          `matched=${result.matched} deleted=${result.deleted}\n`,
      );
      if (result.mode === 'revert-dry-run') {
        process.stdout.write('revert dry-run：只统计，未删除任何行。\n');
      }
      return EXIT_OK;
    }

    const result = await runBackfill({
      platform,
      fourlib,
      orgId: config.orgId,
      dryRun: opts.dryRun,
      batchCreatedAt: new Date().toISOString(),
    });
    process.stdout.write(`${formatStats(result)}\n`);
    return EXIT_OK;
  } finally {
    await fourlib.end().catch(() => undefined);
    if (platform !== null) await platform.end().catch(() => undefined);
  }
}

// 只在被直接执行时跑 main；被 import（单测）时不动。
const entry = process.argv[1];
const invokedDirectly =
  entry !== undefined && fileURLToPath(import.meta.url) === path.resolve(entry);

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`BACKFILL_FAIL ${scrub(error?.message ?? error)}\n`);
      process.exitCode = error instanceof UsageError ? EXIT_USAGE : EXIT_FAIL;
    },
  );
}
