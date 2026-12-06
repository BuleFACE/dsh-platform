/**
 * B30-I17 · compose 一次性 bootstrap：建表 + 种一个联调服务主体。
 *
 * 为什么需要它（真机验收 PASS2/FAIL3/SKIP5 的第二号卡点）：
 *   - compose 的 initdb 只 `CREATE DATABASE`，**没有建表**：`agent_identity` / `preset` /
 *     `org_config` 全不存在，任何平台端点一打库就 503；
 *   - 也没有任何服务主体：`POST /v1/auth/token` 校验 `agent_identity` + `agent_credential?`
 *     （精确说：`IdentityRepository.verifyCredential`），库里空表 → CLI 永远拿不到平台令牌。
 *
 * 口径：
 *   - **DDL 只读挂载仓内既有 `.sql`**（`/bootstrap/sql/*.sql`，按文件名排序执行），本文件不复制
 *     DDL 文本，避免出现"第二份真相"；迁移全是 `IF NOT EXISTS`，重复执行安全。
 *   - 凭据**只存 scrypt 哈希**（与 `identity.repository.ts` 的 `formatSecretHash` 逐字同格式：
 *     `scrypt$N$r$p$<salt-b64url>$<hash-b64url>`），明文只来自 `.env`，不落库、不回显、不打印。
 *   - 全程幂等：卷里已有主体就**更新哈希**而不是插第二条 active 凭据。
 *   - 依赖：镜像内 `pg`（platform-core 的生产依赖）；ESM 里用 `createRequire` 从 `/app` 解析。
 */

import { createRequire } from 'node:module';
import { randomBytes, scrypt as scryptCb } from 'node:crypto';
import { promisify } from 'node:util';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);

/** `pg` 从平台镜像的应用目录解析（镜像 WORKDIR 不同版本可能不同，按候选逐个试）。 */
function loadPg() {
  const candidates = [
    '/app/package.json',
    '/usr/src/app/package.json',
    '/opt/app/package.json',
    path.join(process.cwd(), 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      return createRequire(candidate)('pg');
    } catch {
      // 换下一个候选
    }
  }
  try {
    return require('pg');
  } catch (error) {
    fail(`镜像里找不到 pg 模块（试过 ${candidates.join(' / ')}）：${String(error)}`);
  }
  return null;
}

const { Client } = loadPg();

const scrypt = promisify(scryptCb);

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

const SQL_DIR = process.env.BOOTSTRAP_SQL_DIR || '/sql';
const ORG_ID = (process.env.BOOTSTRAP_ORG || 'org-a').trim();
const CLIENT_ID = (process.env.BOOTSTRAP_CLIENT_ID || 'svc-e2e').trim();
const CLIENT_SECRET = process.env.BOOTSTRAP_CLIENT_SECRET || '';
const DISPLAY_NAME = (process.env.BOOTSTRAP_DISPLAY_NAME || 'b30-e2e 服务主体').trim();
const PG_URL = (process.env.DSH__SESSION__PG__URL || '').trim();

function log(message) {
  process.stdout.write(`[bootstrap] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[bootstrap] ERROR ${message}\n`);
  process.exit(1);
}

async function applyDdl(client) {
  let files;
  try {
    files = await collectSql(SQL_DIR);
  } catch (error) {
    fail(`读不到 ${SQL_DIR}：${String(error)}`);
    return;
  }
  if (files.length === 0) fail(`${SQL_DIR} 里没有 .sql（挂载丢了？）`);
  for (const relative of files) {
    const sql = await readFile(path.join(SQL_DIR, relative), 'utf8');
    await client.query(sql);
    log(`DDL 已应用：${relative}`);
  }
}

/** 递归收 `*.sql`（跳过 `*.down.sql`），按相对路径排序——目录挂载也照这个口径走。 */
async function collectSql(root) {
  const out = [];
  async function walk(dir, prefix) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      } else if (entry.name.endsWith('.sql') && !entry.name.endsWith('.down.sql')) {
        out.push(rel);
      }
    }
  }
  await walk(root, '');
  return out.sort();
}

async function seed(client) {
  // 组织（幂等）：存在就跳过。`$2` 显式 `::text`——`jsonb_build_object` 的参数没有列类型可推导，
  // 不转型 PG 会报 `could not determine data type of parameter $2`（I17 首轮真机实测）。
  await client.query(
    `INSERT INTO org_config (org_id, name, members)
     VALUES ($1, $1::text, jsonb_build_array(jsonb_build_object('uid', $2::text, 'role', 'owner')))
     ON CONFLICT (org_id) DO NOTHING`,
    [ORG_ID, CLIENT_ID],
  );

  // 服务主体（幂等）
  await client.query(
    `INSERT INTO agent_identity (agent_id, org_id, display_name, responsible_id, status)
     VALUES ($1, $2, $3, $1, 'active')
     ON CONFLICT (agent_id) DO NOTHING`,
    [CLIENT_ID, ORG_ID, DISPLAY_NAME],
  );

  // 凭据：每次按 .env 里的 secret 重算哈希（改了 secret 就重跑 bootstrap 即可）
  const salt = randomBytes(16);
  const derived = await scrypt(CLIENT_SECRET, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  });
  const secretHash = [
    'scrypt',
    SCRYPT_PARAMS.N,
    SCRYPT_PARAMS.r,
    SCRYPT_PARAMS.p,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');

  const existing = await client.query(
    `SELECT credential_id FROM agent_credential WHERE agent_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1`,
    [CLIENT_ID],
  );
  if (existing.rowCount > 0) {
    await client.query(`UPDATE agent_credential SET secret_hash = $2 WHERE credential_id = $1`, [
      existing.rows[0].credential_id,
      secretHash,
    ]);
    log(`凭据已轮换（client=${CLIENT_ID}，只更新哈希）`);
  } else {
    await client.query(
      `INSERT INTO agent_credential (credential_id, agent_id, secret_hash, status)
       VALUES ($1, $2, $3, 'active')`,
      [`cred-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`, CLIENT_ID, secretHash],
    );
    log(`凭据已种入（client=${CLIENT_ID}，只存哈希）`);
  }

  // 吊销代数表被 TokenService 读取；给主体一行 0/1 基线，读不到时也已有行
  await client.query(
    `INSERT INTO revocation_epoch (agent_id, epoch) VALUES ($1, 1) ON CONFLICT (agent_id) DO NOTHING`,
    [CLIENT_ID],
  );
}

const client = new Client({
  connectionString: PG_URL,
  ...(PG_URL.startsWith('postgres://') || PG_URL.startsWith('postgresql://') ? {} : {}),
});

try {
  if (PG_URL === '') fail('缺少 DSH__SESSION__PG__URL');
  if (CLIENT_SECRET.trim() === '') fail('缺少 BOOTSTRAP_CLIENT_SECRET（明文只从 .env 来）');
  await client.connect();
  log(`已连 PG；org=${ORG_ID} client=${CLIENT_ID}`);
  await applyDdl(client);
  await seed(client);
  const check = await client.query(
    `SELECT (SELECT count(*) FROM agent_identity) AS agents,
            (SELECT count(*) FROM org_config) AS orgs,
            (SELECT count(*) FROM preset) AS presets`,
  );
  log(`完成：agents=${check.rows[0].agents} orgs=${check.rows[0].orgs} presets=${check.rows[0].presets}`);
} catch (error) {
  fail(String(error && error.stack ? error.stack : error));
} finally {
  await client.end().catch(() => undefined);
}
