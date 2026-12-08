#!/usr/bin/env node
/**
 * B32-I02（issue #236）· 运行期依赖守卫。
 *
 * 起因：下列登记的运行期依赖在打包/镜像内随运行时解析；一旦被挪回 devDependencies，
 * 生产镜像只安装 dependencies 时会在运行期缺包（B31 曾出现 yaml 被挪回 dev 的回退）。
 * 本脚本在 CI 早段断言：登记在册的运行期依赖必须留在 dependencies，不得落进
 * devDependencies，也不得从 dependencies 缺失。
 *
 * 口径：
 * - 白名单按包名登记（RUNTIME_REQUIRED）；未登记的包不参与本守卫，避免误伤；
 * - 依赖出现在 devDependencies → RUNTIME_DEP_IN_DEV，失败；
 * - 依赖缺失于 dependencies → RUNTIME_DEP_MISSING，失败；
 * - 零三方依赖，node 内置模块即可跑；
 * - `--root <dir>` 可覆盖仓库根（供负向夹具复现，CI 不传入）。
 *
 * 负向复现：把任一登记依赖挪进 devDependencies（或移出 dependencies），脚本退出码 1。
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const EXIT_OK = 0;
const EXIT_FAIL = 1;

/** 包名 → 必须留在 dependencies 的运行期依赖清单。 */
const RUNTIME_REQUIRED = {
  '@dsh/platform-core': [
    'yaml',
    'nats',
    'pg',
    'reflect-metadata',
    'rxjs',
    '@nestjs/common',
    '@nestjs/core',
    '@nestjs/platform-express',
    '@dsh/shared',
  ],
  '@dsh/engine-bridge': ['yaml', 'nats', '@dsh/shared'],
  '@dsh/scheduler': ['yaml'],
  '@dsh/shared': ['yaml'],
};

function resolveRoot() {
  const idx = process.argv.indexOf('--root');
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return path.resolve(process.argv[idx + 1]);
  }
  return path.resolve(HERE, '..', '..');
}

function readPackageJson(file) {
  const raw = readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

function main() {
  const root = resolveRoot();
  const packagesDir = path.join(root, 'packages');
  if (!existsSync(packagesDir)) {
    console.error(`RUNTIME_DEPS_GUARD: 找不到 packages 目录（${packagesDir}）`);
    process.exit(EXIT_FAIL);
  }

  const errors = [];
  const checked = [];

  for (const dir of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const pjFile = path.join(packagesDir, dir.name, 'package.json');
    if (!existsSync(pjFile)) continue;

    let pkg;
    try {
      pkg = readPackageJson(pjFile);
    } catch (err) {
      errors.push(`${dir.name}: package.json 解析失败（${err.message}）`);
      continue;
    }

    const required = RUNTIME_REQUIRED[pkg.name];
    if (!required) continue;

    const deps = pkg.dependencies ?? {};
    const devDeps = pkg.devDependencies ?? {};
    checked.push(pkg.name);

    for (const dep of required) {
      if (Object.prototype.hasOwnProperty.call(devDeps, dep)) {
        errors.push(
          `${pkg.name}: 运行期依赖 ${dep} 落在 devDependencies（RUNTIME_DEP_IN_DEV）——必须移回 dependencies`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(deps, dep)) {
        errors.push(`${pkg.name}: 缺少运行期依赖 ${dep}（RUNTIME_DEP_MISSING）`);
      }
    }
  }

  if (errors.length > 0) {
    console.error('RUNTIME_DEPS_GUARD: 运行期依赖守卫未通过：');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(EXIT_FAIL);
  }

  console.log(`RUNTIME_DEPS_GUARD: OK（核查 ${checked.length} 个包：${checked.join(', ')}）`);
  process.exit(EXIT_OK);
}

main();
