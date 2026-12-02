#!/usr/bin/env node
/**
 * DSH 插件市场索引生成器（格式 1）
 *
 * 输出一份可被 dsh-plugin-market 直接读取的 index.json。
 * 规格依据：_probe 里 @deepseek-ai/dsh-plugin-market-index 的 types.d.ts
 *
 * 用法：
 *   node gen-index.mjs --dir <放 .tgz 的目录> --out index.json [--registry url] [--icon-base url]
 *   node gen-index.mjs --registry http://192.168.66.10:4873 --packages a,b,c --out index.json
 *
 * 过滤规则：只有声明了 dsh.bundle.patch 的包才算"可安装插件"。
 * 依据：官方内部工具包（如 dsh-tool-todo）没有 dsh 字段，靠 bundles 直接引用，
 * 不是市场商品；市场商品的必要条件是能被选进 dsh.profile.bundles。
 */

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'

const CATEGORY_BY_KEYWORD = [
  [['mcp'], 'MCP'],
  [['skill'], '技能'],
  [['ui', 'front'], '界面'],
  [['skin', 'theme'], '皮肤'],
  [['tui', 'terminal', 'shell'], '终端'],
  [['session', 'chat'], '会话'],
  [['preset', 'agent'], '预设'],
]

const CATEGORY_TITLES = {
  工具: { zh: '工具', en: 'Tools' },
  界面: { zh: '界面', en: 'Interface' },
  终端: { zh: '终端', en: 'Terminal' },
  MCP: { zh: 'MCP', en: 'MCP' },
  技能: { zh: '技能', en: 'Skills' },
  会话: { zh: '会话', en: 'Session' },
  皮肤: { zh: '皮肤', en: 'Skin' },
  预设: { zh: '预设', en: 'Presets' },
}

const LABEL_TITLES = {
  'channel:functional': { zh: '功能插件', en: 'Functional' },
  'channel:ui': { zh: '界面插件', en: 'Interface' },
  'channel:preset': { zh: 'Agent 预设', en: 'Agent preset' },
  native: { zh: '原生界面插件', en: 'Native client plugin' },
  portal: { zh: '门户界面插件', en: 'Portal plugin' },
}

/* ---------------- SemVer（降序用） ---------------- */

function parseVer(v) {
  const m = String(v).match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  if (!m) return null
  return { nums: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split('.') : null }
}

/** 返回负数表示 a 应排在 b 前面（a 更大） */
function cmpVerDesc(a, b) {
  const pa = parseVer(a)
  const pb = parseVer(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pb.nums[i] - pa.nums[i]
  if (pa.pre && !pb.pre) return 1
  if (!pa.pre && pb.pre) return -1
  if (!pa.pre && !pb.pre) return 0
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return 1
    if (y === undefined) return -1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return +y - +x
    if (xn && !yn) return 1
    if (!xn && yn) return -1
    return x < y ? 1 : -1
  }
  return 0
}

/* ---------------- 读取输入 ---------------- */

const statOf = (p) => statSync(p)

function readPackageJsonFromTgz(tgzPath) {
  try {
    const raw = execFileSync('tar', ['-xOzf', tgzPath, 'package/package.json'], { encoding: 'utf8' })
    return JSON.parse(raw)
  } catch {
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-idx-'))
    try {
      execFileSync('tar', ['-xzf', tgzPath, '-C', tmp])
      return JSON.parse(readFileSync(join(tmp, 'package', 'package.json'), 'utf8'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
}

async function readFromRegistry(base, names) {
  const out = []
  for (const name of names) {
    const url = `${base.replace(/\/$/, '')}/${name.replace('/', '%2f')}`.replace('@', '@')
    const res = await fetch(url, { headers: { accept: 'application/json' } })
    if (!res.ok) {
      console.warn(`[skip] ${name}: HTTP ${res.status}`)
      continue
    }
    const doc = await res.json()
    const versions = doc.versions || {}
    const picked = Object.values(versions)[0]
    if (!picked) continue
    out.push({
      pkg: picked,
      registry: base,
      time: doc.time || {},
      versionKeys: Object.keys(versions),
    })
  }
  return out
}

/* ---------------- 判定与映射 ---------------- */

function pickCategory(pkg) {
  const kws = (pkg.keywords || []).map((k) => String(k).toLowerCase())
  for (const [keys, cat] of CATEGORY_BY_KEYWORD) {
    if (keys.some((k) => kws.includes(k))) return cat
  }
  return '工具'
}

function pickChannel(pkg) {
  const dsh = pkg.dsh || {}
  const platform = dsh.client?.platform
  if (platform === 'web') {
    const isPortal = Boolean(pkg.portal) || Boolean(dsh.client?.portal)
    return { channel: 'ui', subtype: isPortal ? 'portal' : 'native' }
  }
  const kws = (pkg.keywords || []).map((k) => String(k).toLowerCase())
  if (kws.includes('preset') || /preset/i.test(pkg.name || '')) return { channel: 'preset', subtype: null }
  return { channel: 'functional', subtype: null }
}

function toUnixSeconds(iso) {
  const t = Date.parse(iso)
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0
}

/* ---------------- 校验（照搬格式 1 规则） ---------------- */

function validate(index) {
  const errors = []
  if (index.format !== 1) errors.push('format 必须为 1')
  const cats = Object.keys(index.metadata.categories)
  const labels = Object.keys(index.metadata.labels)
  const sortKeys = Object.keys(index.metadata.sortKeys)
  const names = new Set()

  for (const p of index.plugins) {
    if (names.has(p.name)) errors.push(`重复包名: ${p.name}`)
    names.add(p.name)
    if (!p.versions.length) errors.push(`${p.name}: versions 不能为空`)
    const sorted = [...p.versions].sort((a, b) => cmpVerDesc(a.version, b.version))
    if (p.versions.map((v) => v.version).join(',') !== sorted.map((v) => v.version).join(',')) {
      errors.push(`${p.name}: versions 未按 SemVer 降序`)
    }
    if (p.metadata.category && !cats.includes(p.metadata.category)) {
      errors.push(`${p.name}: category "${p.metadata.category}" 未在 metadata 声明`)
    }
    for (const l of p.metadata.labels) {
      if (!labels.includes(l)) errors.push(`${p.name}: label "${l}" 未在 metadata 声明`)
    }
    for (const k of Object.keys(p.metadata.sortKeys)) {
      if (!sortKeys.includes(k)) errors.push(`${p.name}: sortKey "${k}" 未声明`)
    }
    for (const v of p.versions) {
      const s = v.source
      if (s.type === 'npm') {
        if (s.registry && !/^https?:\/\/\S+$/.test(s.registry)) errors.push(`${p.name}@${v.version}: registry 非 http(s)`)
      } else if (s.type === 'git') {
        if (!/^https:\/\/\S+$/.test(s.url)) errors.push(`${p.name}@${v.version}: git url 必须是 https`)
        if (!/^[0-9a-f]{40}$/.test(s.commit)) errors.push(`${p.name}@${v.version}: commit 必须是 40 位小写 hex`)
      } else {
        errors.push(`${p.name}@${v.version}: source.type 只能是 npm 或 git`)
      }
      if (!Number.isInteger(v.publishTimestamp) || v.publishTimestamp <= 0) {
        errors.push(`${p.name}@${v.version}: publishTimestamp 必须是正整数`)
      }
    }
  }
  return errors
}

/* ---------------- 主流程 ---------------- */

function buildPlugin(pkg, versions, time, registry, iconBase) {
  const dsh = pkg.dsh || {}
  const { channel, subtype } = pickChannel(pkg)
  const category = channel === 'preset' ? '预设' : pickCategory(pkg)

  const labels = [`channel:${channel}`]
  if (subtype) labels.push(subtype)

  const versionRecords = versions
    .map((v) => {
      const manifest = pkg.__allVersions?.[v] || pkg
      const engines = manifest.dsh?.engines?.dsh
      return {
        version: v,
        publishTimestamp: toUnixSeconds(time[v]) || 1,
        source: registry ? { type: 'npm', registry } : { type: 'npm' },
        engines: engines ? { dsh: engines } : {},
      }
    })
    .sort((a, b) => cmpVerDesc(a.version, b.version))

  const iconFile = (pkg.icon || './icon.svg').replace(/^\.\//, '')
  const icon = iconBase
    ? `${iconBase.replace(/\/$/, '')}/${pkg.name.replace(/^@[^/]+\//, '')}/${iconFile}`
    : undefined

  return {
    name: pkg.name,
    title: pkg.displayName || pkg.name,
    description: pkg.description || '',
    ...(icon ? { icon } : {}),
    ...(pkg.author ? { author: typeof pkg.author === 'string' ? pkg.author : pkg.author.name } : {}),
    ...(pkg.homepage ? { homepage: pkg.homepage } : {}),
    metadata: {
      category,
      keywords: pkg.keywords || [],
      labels,
      sortKeys: {},
    },
    versions: versionRecords,
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const arg = (k, d) => {
    const i = argv.indexOf(`--${k}`)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d
  }

  const dir = arg('dir', null)
  const registry = arg('registry', null)
  const packages = arg('packages', null)
  const iconBase = arg('icon-base', null)
  const out = arg('out', 'index.json')
  const title = arg('title', '内网插件市场')

  const collected = []
  const skipped = []

  if (dir) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.tgz')) continue
      const pkg = readPackageJsonFromTgz(join(dir, f))
      if (!pkg.dsh?.bundle?.patch) {
        skipped.push(`${pkg.name}（无 dsh.bundle.patch）`)
        continue
      }
      collected.push({
        pkg,
        versions: [pkg.version],
        time: { [pkg.version]: new Date(statOf(join(dir, f)).mtimeMs).toISOString() },
      })
    }
  } else if (registry && packages) {
    const names = packages.split(',').map((s) => s.trim()).filter(Boolean)
    const docs = await readFromRegistry(registry, names)
    for (const d of docs) {
      if (!d.pkg.dsh?.bundle?.patch) {
        skipped.push(`${d.pkg.name}（无 dsh.bundle.patch）`)
        continue
      }
      collected.push({ pkg: d.pkg, versions: d.versionKeys, time: d.time })
    }
  } else {
    console.error('需要 --dir <目录> 或 --registry <url> --packages a,b,c')
    process.exit(2)
  }

  const plugins = collected
    .map((c) => buildPlugin(c.pkg, c.versions, c.time, registry, iconBase))
    .sort((a, b) => a.name.localeCompare(b.name))

  const usedCats = [...new Set(plugins.map((p) => p.metadata.category))]
  const usedLabels = [...new Set(plugins.flatMap((p) => p.metadata.labels))]

  const index = {
    format: 1,
    title,
    description: '内网 DSH 插件市场索引',
    metadata: {
      categories: Object.fromEntries(usedCats.map((c) => [c, { title: CATEGORY_TITLES[c] || { zh: c, en: c } }])),
      labels: Object.fromEntries(usedLabels.map((l) => [l, { title: LABEL_TITLES[l] || { zh: l, en: l } }])),
      sortKeys: {},
    },
    plugins,
  }

  const errors = validate(index)
  writeFileSync(out, JSON.stringify(index, null, 2), 'utf8')

  console.log(`索引已写入 ${out}`)
  console.log(`插件 ${plugins.length} 个，跳过 ${skipped.length} 个`)
  if (skipped.length) console.log('跳过：' + skipped.join('; '))
  if (errors.length) {
    console.error(`校验失败 ${errors.length} 条：`)
    for (const e of errors) console.error('  - ' + e)
    process.exit(1)
  }
  console.log('校验通过')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
