#!/usr/bin/env node
/**
 * B31-I04（issue #208）· Gitea 业务用户 / 仓库种子脚本（幂等；node 内置模块零三方依赖）。
 *
 * 种出来的形状（口径 docs/baseline/概要与详细设计说明书-v1.9.md §6.4.2 / §10.6.7）：
 *   <uid>/dsh-config   配置仓三文件：package.json / cordis.patch.yml / pnpm-lock.yaml
 *   <uid>/proj-demo    项目仓：outputs/ 平铺占位、.gitattributes LFS 规则、README 一句说明
 *
 * 幂等口径（二次运行零改动）：
 *   - 用户 / 仓库已存在 → 跳过，不重建；
 *   - 仓内目标文件已存在且内容与种子一致 → 跳过；
 *   - 已存在但内容不一致 → 保留现状、不覆盖（SEED_SKIP ... preserved-content-differs）；
 *   - 只补缺，从不改既有文件。
 *
 * 凭据纪律（硬口径）：
 *   - 管理员账号 / 口令只从 VM `~/.dsh-secrets/gitea.env` 读（键 GITEA_ADMIN_USER /
 *     GITEA_ADMIN_PASSWORD / GITEA_ADMIN_EMAIL），脚本与日志一律不回显明文；
 *   - 业务用户口令随机生成、不落盘、不打印；凭据形态归 I06/I07，本条不建 deploy key。
 *
 * 用法：
 *   node scripts/b31/gitea-seed.mjs [--uid <uid>] [--gitea-url <url>]
 *
 * 环境变量（均可覆盖默认值）：
 *   SEED_UID        业务用户 / 仓主，默认 dsh-user-1
 *   GITEA_URL       Gitea HTTP 端点，默认 http://127.0.0.1:3300
 *   GITEA_ENV_FILE  管理员凭据文件路径，默认 ~/.dsh-secrets/gitea.env
 *
 * 输出契约：
 *   SEED_CREATE <item> / SEED_SKIP <item>   每步一条；
 *   SEED_FAIL <step> <reason>               失败，退出码 1；
 *   SEED_OK repos=2 files=4                 成功收尾；files 口径＝从 seeds/ 落库的
 *                                           实质种子文件数（.gitkeep / README 为脚本
 *                                           内生成脚手架，不计入 files）。
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEEDS_DIR = path.join(HERE, 'seeds');

const EXIT_OK = 0;
const EXIT_FAIL = 1;

function fail(step, reason) {
  console.error(`SEED_FAIL ${step} ${reason}`);
  process.exit(EXIT_FAIL);
}

/** 错误信息兜底：即便上游把 Authorization 头带进报错，也打码成 ***。 */
function sanitize(msg) {
  return String(msg ?? '').replace(/Basic\s+[A-Za-z0-9+/=]+/g, 'Basic ***');
}

// ---- 参数 -----------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    uid: process.env.SEED_UID || 'dsh-user-1',
    giteaUrl: (process.env.GITEA_URL || 'http://127.0.0.1:3300').replace(/\/+$/, ''),
    envFile: process.env.GITEA_ENV_FILE || path.join(os.homedir(), '.dsh-secrets', 'gitea.env'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--uid') opts.uid = argv[++i];
    else if (a === '--gitea-url') opts.giteaUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--help' || a === '-h') { usage(); process.exit(EXIT_OK); }
    else fail('usage', `unknown argument: ${a}`);
  }
  if (!opts.uid || !/^[a-z0-9][a-z0-9-]*$/.test(opts.uid)) {
    fail('usage', `bad --uid: ${opts.uid}`);
  }
  return opts;
}

function usage() {
  console.log('node scripts/b31/gitea-seed.mjs [--uid <uid>] [--gitea-url <url>]');
}

// ---- 凭据 -----------------------------------------------------------------

async function parseEnvFile(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    fail('env-file', `cannot read ${file}`);
  }
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  if (!out.GITEA_ADMIN_USER || !out.GITEA_ADMIN_PASSWORD) {
    fail('env-file', 'GITEA_ADMIN_USER / GITEA_ADMIN_PASSWORD missing');
  }
  return out;
}

// ---- API ------------------------------------------------------------------

async function apiFetch(method, url, authHeader, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    fail('api-network', `${method} ${url} unreachable: ${sanitize(err.message)}`);
  }
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { status: res.status, json, text };
}

// ---- git 子进程 ------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
  });
}

function blobExists(dir, rel) {
  try {
    git(['show', `HEAD:${rel}`], dir);
    return true;
  } catch {
    return false;
  }
}

function readBlob(dir, rel) {
  return git(['show', `HEAD:${rel}`], dir);
}

// ---- 种子计划 ---------------------------------------------------------------

const SEED_PLAN = [
  {
    repo: 'dsh-config',
    files: [
      { seedRel: path.join('dsh-config', 'package.json'), rel: 'package.json' },
      { seedRel: path.join('dsh-config', 'cordis.patch.yml'), rel: 'cordis.patch.yml' },
      { seedRel: path.join('dsh-config', 'pnpm-lock.yaml'), rel: 'pnpm-lock.yaml' },
    ],
    generated: [],
  },
  {
    repo: 'proj-demo',
    files: [
      { seedRel: path.join('proj-demo', '.gitattributes'), rel: '.gitattributes' },
    ],
    generated: [
      { rel: 'outputs/.gitkeep', content: '' },
      {
        rel: 'README.md',
        content: [
          '# proj-demo',
          '',
          '项目仓示例：`outputs/` 为交付快照目录（仓内平铺、只增不改）；`*.bin` 走 Git LFS。',
          '',
        ].join('\n'),
      },
    ],
  },
];

// ---- 步骤 ------------------------------------------------------------------

async function ensureUser(opts, authHeader) {
  const probe = await apiFetch('GET', `${opts.giteaUrl}/api/v1/users/${opts.uid}`, authHeader);
  if (probe.status === 200) {
    console.log(`SEED_SKIP user/${opts.uid}`);
    return;
  }
  if (probe.status !== 404) fail('user-probe', `HTTP ${probe.status}`);

  const pwd = crypto.randomBytes(24).toString('hex');
  const created = await apiFetch('POST', `${opts.giteaUrl}/api/v1/admin/users`, authHeader, {
    username: opts.uid,
    login_name: opts.uid,
    // 业务用户必须用独立邮箱：管理员邮箱已被管理员账号占用，复用会 422。
    email: `${opts.uid}@dsh.local`,
    password: pwd,
    must_change_password: false,
    send_notify: false,
    source_id: 0,
    restricted: false,
  });
  if (created.status !== 201 && created.status !== 200) {
    fail('admin-user-create', `HTTP ${created.status} ${sanitize(created.text)}`);
  }
  console.log(`SEED_CREATE user/${opts.uid}`);
}

async function ensureRepo(opts, authHeader, repo) {
  const probe = await apiFetch('GET', `${opts.giteaUrl}/api/v1/repos/${opts.uid}/${repo}`, authHeader);
  if (probe.status === 200) {
    console.log(`SEED_SKIP repo/${opts.uid}/${repo}`);
    return;
  }
  if (probe.status !== 404) fail('repo-probe', `${repo} HTTP ${probe.status}`);

  const created = await apiFetch(
    'POST',
    `${opts.giteaUrl}/api/v1/admin/users/${opts.uid}/repos`,
    authHeader,
    { name: repo, private: true, default_branch: 'main', auto_init: false, description: '' },
  );
  if (created.status !== 201 && created.status !== 200) {
    fail('repo-create', `${repo} HTTP ${created.status} ${sanitize(created.text)}`);
  }
  console.log(`SEED_CREATE repo/${opts.uid}/${repo}`);
}

async function landFile(dir, rel, bytes, repo, changed) {
  if (blobExists(dir, rel)) {
    const existing = Buffer.from(readBlob(dir, rel), 'utf8');
    if (existing.equals(bytes)) {
      console.log(`SEED_SKIP repo/${repo}/${rel}`);
    } else {
      console.log(`SEED_SKIP repo/${repo}/${rel} preserved-content-differs`);
    }
    return;
  }
  const dest = path.join(dir, rel);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, bytes);
  changed.push(rel);
  console.log(`SEED_CREATE repo/${repo}/${rel}`);
}

async function seedRepo(opts, authHeader, plan) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'b31-seed-'));
  const dir = path.join(tmp, plan.repo);
  const changed = [];
  try {
    const cloneUrl = `${opts.giteaUrl}/${opts.uid}/${plan.repo}.git`;
    git(['-c', `http.extraHeader=Authorization: ${authHeader}`, 'clone', cloneUrl, dir]);

    for (const f of plan.files) {
      const seedBytes = await readFile(path.join(SEEDS_DIR, f.seedRel));
      await landFile(dir, f.rel, seedBytes, plan.repo, changed);
    }
    for (const g of plan.generated) {
      await landFile(dir, g.rel, Buffer.from(g.content, 'utf8'), plan.repo, changed);
    }

    if (changed.length > 0) {
      git(['add', '--', ...changed], dir);
      git([
        '-c', 'user.name=dsh-seed',
        '-c', 'user.email=dsh-seed@localhost',
        'commit', '-m', `seed: ${plan.repo} 初始种子文件（B31-I04）`,
      ], dir);
      git(['-c', `http.extraHeader=Authorization: ${authHeader}`, 'push', 'origin', 'HEAD:main'], dir);
    }
  } catch (err) {
    fail('seed-repo', `${plan.repo}: ${sanitize(err.message)}`);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  return plan.files.length;
}

// ---- 主流程 ----------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = await parseEnvFile(opts.envFile);
  const authHeader = 'Basic ' + Buffer.from(
    `${env.GITEA_ADMIN_USER}:${env.GITEA_ADMIN_PASSWORD}`,
  ).toString('base64');

  // 启动前预检：种子文件必须齐，缺一则不发任何请求。
  for (const plan of SEED_PLAN) {
    for (const f of plan.files) {
      await readFile(path.join(SEEDS_DIR, f.seedRel));
    }
  }

  await ensureUser(opts, authHeader);

  let filesTotal = 0;
  for (const plan of SEED_PLAN) {
    await ensureRepo(opts, authHeader, plan.repo);
    filesTotal += await seedRepo(opts, authHeader, plan);
  }

  console.log(`SEED_OK repos=${SEED_PLAN.length} files=${filesTotal}`);
}

main().catch((err) => fail('main', sanitize(err?.message ?? err)));
