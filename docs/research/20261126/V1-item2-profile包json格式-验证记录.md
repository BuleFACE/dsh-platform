# V1 · 第 2 项：profile 目录 package.json 格式与行级 diff 可用性 · 验证记录

> 实验编号：V1（物化耗时与 git 存储）
> 范围：仅 V1 第 2 项（声明层 package.json / cordis.patch.yml / pnpm-lock.yaml 的写盘格式与行级 diff 可用性）。
> 不含：clone/pnpm 计时、Gitea 闭环、pnpm store 占用（并行单元负责）；未连测试 VM、内网或生产；未发起任何模型调用。

## ① 回执摘要

**一句话结论**：DSH 写出的 profile `package.json` 是 **2 空格缩进、键序不重排、末尾带 LF 换行的 pretty-print JSON**，同内容重复写盘字节级幂等，一次“只增/只删一个插件”的变更在 git 行级 diff 下只动 dependencies 与 bundles 两处相邻行，**package.json 的 git 行级 diff / blame 可直接用，无需 pre-commit 格式化补救**；pre-commit 格式化链作为兜底验证通过（格式化后 DSH 可正常读回、再写不会打回压缩单行）。

**判定：有条件可用。**
条件（均为仓库侧/流程侧约束，非 DSH 格式缺陷）：
1. 仓库必须固定 LF（`.gitattributes` 固定 `eol=lf` + `core.autocrlf=false`），否则 Windows 工作区会把整文件按 CRLF 翻转；
2. `pnpm-lock.yaml` 的行级 diff 稳定性不在本项结论内，需另行实测；版本号漂移、registry 切换、lockfile 版本升级是已知的大 diff 来源；
3. git 白名单只收声明文件，排除 `node_modules/`、`package.json.lock`、`.plugin-manager/` 等运行时产物；
4. 纯依赖（非 bundle）安装且 bundle 列表未变时，DSH 不回写 package.json，文件会停留在 pnpm 自己写出的形态（pnpm 排版口径本次未实测，见第 ⑧ 节）。

## ② 被测环境与边界

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11，pwsh 7（Bash 不可用，命令走 PowerShell） |
| Node | 便携版 v24.11.0：`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`（系统 node v22 未用于运行 DSH） |
| DSH 发行物（只读，未改） | `D:\DoubaoRepo\DSHAgent\runtime\dsh`，版本 `0.2.1-rc.3`（`runtime\dsh\VERSION` / `package.json`） |
| CLI 入口 | `runtime\dsh\lib\bin.js` |
| 源码副本（仅 Grep 对照） | `D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules\@deepseek-ai\` |
| 隔离 home | `D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\home`（`DSH_HOME` 指向此目录；未写用户真实 `~/.dsh`） |
| 本地 pnpm | 9.15.9（沙箱 PATH；发行物 README 面向 pnpm 11，版本不一致，见第 ⑥ 节） |
| git | 2.55.0.windows.5 |

边界约束：未修改 runtime 本体与源码副本；未触达 E 系列实验、Q 系列问题、四之二/四之三开发项、P2/P3 内网项；未修改 `工作清单.md`。

## ③ 写盘路径的源码定位

### 3.1 profile `package.json` 的两条写盘路径（序列化口径一致）

**路径 A：`@deepseek-ai/dsh-app-boot` —— `writeProfileManifest`**

文件：`runtime\dsh\node_modules\@deepseek-ai\dsh-app-boot\lib\index.js`

- L922–924（实际写盘函数）：

```js
function writeProfileManifest(dir, manifest) {
	writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, void 0, 2) + "\n");
}
```

- L1188–1201（任务点名入口 `writeProfileBundles`，只改 `dsh.profile.bundles`，其余字段整体展开保留）：

```js
function writeProfileBundles(profileDir, manifest, bundles) {
	const updated = {
		...manifest,
		dsh: {
			...manifest.dsh,
			profile: {
				...manifest.dsh?.profile,
				bundles: [...bundles]
			}
		}
	};
	writeProfileManifest(profileDir, updated);
	return updated;
}
```

- L905–916（读回：`JSON.parse`，不做键排序、不做字段归一化，保留解析对象的插入顺序）：

```js
function readProfileManifest(binName, dir) {
	const path = join(dir, "package.json");
	let raw;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`${binName}: failed to read profile manifest ${path}: ${String(error)}`);
	}
	const parsed = JSON.parse(raw);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${binName}: profile manifest ${path} must hold a JSON object`);
	return parsed;
}
```

- L611–627（`initProfile` 首次建骨架，同一序列化口径）：

```js
function initProfile(dir, bundles) {
	mkdirSync(dir, { recursive: true });
	const manifestPath = join(dir, "package.json");
	if (!existsSync(manifestPath)) {
		const manifest = {
			name: `dsh-profile-${basename(dir)}`,
			private: true,
			dependencies: {},
			dsh: { profile: { bundles: [...bundles] } }
		};
		writeFileSync(manifestPath, JSON.stringify(manifest, void 0, 2) + "\n");
	}
	const patchPath = join(dir, PROFILE_PATCH_FILENAME);
	if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE);
	const workspacePath = join(dir, "pnpm-workspace.yaml");
	if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE);
}
```

**路径 B：`@deepseek-ai/dsh-plugin-manager` —— `saveManifest`（reconcile 回写）**

文件：`runtime\dsh\node_modules\@deepseek-ai\dsh-plugin-manager\lib\types\operations.js`

- L92–93（原子写，序列化口径与路径 A 完全相同：2 空格 + 末尾 `\n`）：

```js
export async function saveManifest(dir, manifest) {
    await writeFileAtomic(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n', { mode: 0o600 });
}
```

- L96–124（`reconcile`：pnpm 运行成功后读回 manifest，重算 bundles；**bundles 与上次完全一致则提前返回、不回写**；有变化才 `saveManifest`）：

```js
async function reconcile(before, dir, anchor, options) {
    const after = readProfileManifest('dsh', dir);
    // ... 计算 bundles ...
    if (JSON.stringify(previous) === JSON.stringify(bundles))
        return;
    after.dsh = { ...after.dsh, profile: { ...after.dsh?.profile, bundles } };
    await saveManifest(dir, after);
}
```

**序列化口径结论（两条路径一致）**：
- `JSON.stringify(manifest, undefined, 2)`：**2 空格缩进**，replacer 为 `undefined`（不过滤、不改值）；
- **不做键排序**：`JSON.stringify` 按对象插入顺序输出；`readProfileManifest` 的 `JSON.parse` 保留原文件键序，`{...manifest}` 展开继续保留；
- **末尾追加一个 `\n`**；
- 换行符：源码字符串里是 `\n`，实测文件字节为纯 LF（见第 ④ 节十六进制）；
- 用户已有字段与顺序：`...manifest` / `...manifest.dsh` / `...manifest.dsh?.profile` 逐层展开，未被识别的自定义字段原样保留（实测见 4.3）。

### 3.2 其余声明层文件由谁写

| 文件 | 写盘方 | 口径 |
|---|---|---|
| `package.json` | 上述路径 A/B | 2 空格 pretty JSON，末尾 LF |
| `cordis.patch.yml`（profile 层用户 patch） | 首次：app-boot `initProfile` 写空模板（`index.js` L623–624，模板常量 L593–597，内容为三行注释 + `[]\n`）。运行时：`@deepseek-ai/dsh-config-editor` 的 `ConfigEditor.edit`（`dsh-config-editor\lib\index.js` L69–123），用 `yaml` 包 `parseDocument` 解析后**在 YAML AST 上原地增删条目**，L123 `writeFileAtomic(path, String(document), ...)`，尽量保留原有注释与排版；失败时 L127 回滚到改前文本 | YAML，非 DSH JSON 序列化路径 |
| `pnpm-workspace.yaml` | 首次：`initProfile` 写固定模板（L625–626，L598–603：`packages: [ - . ]` / `nodeLinker: hoisted` / `autoInstallPeers: false`）。运行时：被阻塞的构建脚本授权条目由 pnpm 自行追加（见 plugin-manager README） | YAML |
| `pnpm-lock.yaml` | **不由 DSH 代码写**。DSH 仅在 pnpm 运行前后做快照/恢复：`operations.js` L318 快照 `['package.json', 'pnpm-lock.yaml']`，L336 失败时 `writeFileAtomic` 还原；真正的 lockfile 生成/改写来自 pnpm 子进程（`execa(options.command ?? 'pnpm', ...)`） | pnpm 自有格式 |
| `compatibility.json`（版本豁免，与 profile 并列） | app-boot `setProfileVersionExemption`，`index.js` L452：`JSON.stringify(exemptions, void 0, 2) + "\n"`，同口径 pretty JSON | 2 空格 pretty JSON |
| `.plugin-manager/run.json`（运行时记录，非声明层） | `operations.js` L215：`` `${JSON.stringify(tree)}\n` ``，**单行 JSON**；属运行时产物，不纳入 git | 单行 JSON |

## ④ 实测：隔离探针目录多轮写盘与 diff

### 4.1 CLI 入口首次初始化（DSH 自己的途径）

命令（`DSH_HOME` 指向探针 home）：

```powershell
$env:DSH_HOME="D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\home"
& "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe" `
  "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" `
  plugin --profile probe-a version-exemptions
```

CLI 识别到 `version-exemptions` 为 DSH 自有命令（`runtime\dsh\lib\plugin-BiveYA7h.js` L16–51），对非模板 profile 调 `initProfile(dir, DEFAULT_PROFILE_BUNDLES)`。stdout 输出 `{}`（无豁免记录）。

生成目录 `home\profiles\probe-a\`：

| 文件 | 长度 |
|---|---|
| `package.json` | 175 B |
| `cordis.patch.yml` | 217 B |
| `pnpm-workspace.yaml` | 61 B |
| `package.json.lock` | 6 B（文件锁产物） |

`package.json` 原始字节（Format-Hex 摘录，纯 LF，无 `0D`，末尾 `7D 0A`）：

```text
0000000000000000  7B 0A 20 20 22 6E 61 6D 65 22 3A 20 22 64 73 68  {␊  "name": "dsh
0000000000000010  2D 70 72 6F 66 69 6C 65 2D 70 72 6F 62 65 2D 61  -profile-probe-a
0000000000000020  22 2C 0A 20 20 22 70 72 69 76 61 74 65 22 3A 20  ",␊  "private":
0000000000000030  74 72 75 65 2C 0A 20 20 22 64 65 70 65 6E 64 65  true,␊  "depende
0000000000000040  6E 63 69 65 73 22 3A 20 7B 7D 2C 0A 20 20 22 64  ncies": {},␊  "d
0000000000000050  73 68 22 3A 20 7B 0A 20 20 20 20 22 70 72 6F 66  sh": {␊    "prof
...
00000000000000A0  20 5D 0A 20 20 20 20 7D 0A 20 20 7D 0A 7D 0A     ]␊    }␊  }␊}␊
```

结论：CLI 初始化写出的 package.json 与源码 3.1 路径 A 口径一致——2 空格、LF、末尾换行。

### 4.2 多轮写盘（add 两个 → add 一个 → remove 一个 → 原样重写）

CLI `plugin add` 依赖 pnpm 子进程，本机被 pnpm 9 网关拦下（证据与换路见第 ⑥ 节）。按任务授权的等价路径：便携 Node 最小脚本直接 import 发行物 `@deepseek-ai/dsh-app-boot` 的导出函数（`initProfile` / `readProfileManifest` / `writeProfileBundles` / `writeProfileManifest`），在隔离 home 的 `probe-b` 目录上复现 reconcile 的写盘序列。脚本：`probe-write.js`。

各版本快照（`versions\` 目录，统计由脚本实时输出）：

| 版本标签 | 字节 | SHA256(16) | CRLF | LF | 末尾换行 | 顶层键序 |
|---|---|---|---|---|---|---|
| v2-api-init | 175 | `3622f6bd6d51c0f9` | 0 | 12 | 是 | name, private, dependencies, dsh |
| v2b-api-custom-order | 286 | `8cc4f4b633fe8d15` | 0 | 14 | 是 | name, private, **zzz-custom-note**, dependencies, dsh |
| v3-add-two | 450 | `585af38027e4b628` | 0 | 19 | 是 | name, private, zzz-custom-note, dependencies, dsh |
| v4-add-one | 536 | `8cf3b4475177683e` | 0 | 21 | 是 | 同上 |
| v5-remove-one | 450 | `7854707dd465d1be` | 0 | 19 | 是 | 同上 |
| v6-rerewrite-idempotent | 450 | `7854707dd465d1be` | 0 | 19 | 是 | 同上 |

**幂等性**：v5 → v6（内容不变，读回再写一次）SHA 相同，`IDEMPOTENT_EQUAL true`，diff 为空（仅 git 的 LF 提示告警，无内容行）。

### 4.3 自定义字段与键序保留验证

在 v2b 手工写入一个自定义顶层键 `zzz-custom-note` 和 `dsh.profile.note`，并把自定义键插在 `private` 与 `dependencies` 之间；经 DSH 读回 + `writeProfileBundles` 写出后（v3/v4/v5），快照统计显示顶层键序仍为 `name, private, zzz-custom-note, dependencies, dsh`，自定义字段未被剥离、未被重排。

v2b 原文（`versions\pkgjson-v2b-api-custom-order.json`）：

```json
{
  "name": "dsh-profile-probe-b",
  "private": true,
  "zzz-custom-note": "probe: hand-edited field, expect preserved",
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base"
      ],
      "note": "custom profile-level field"
    }
  }
}
```

### 4.4 行级 diff 实测（git diff --no-index）

**只增一个插件**（v3-add-two → v4-add-one，diff 全文存 `diff\diff-v3-add-two__to__v4-add-one.txt`）：

```diff
@@ -2,18 +2,20 @@
   "name": "dsh-profile-probe-b",
   "private": true,
   "zzz-custom-note": "probe: hand-edited field, expect preserved",
   "dependencies": {
     "@deepseek-ai/dsh-goal": "0.2.1-rc.3",
-    "@deepseek-ai/dsh-plan-mode": "0.2.1-rc.3"
+    "@deepseek-ai/dsh-plan-mode": "0.2.1-rc.3",
+    "@deepseek-ai/dsh-tool-todo": "0.2.1-rc.3"
   },
   "dsh": {
     "profile": {
       "bundles": [
         "@deepseek-ai/dsh-base",
         "@deepseek-ai/dsh-goal",
-        "@deepseek-ai/dsh-plan-mode"
+        "@deepseek-ai/dsh-plan-mode",
+        "@deepseek-ai/dsh-tool-todo"
       ],
       "note": "custom profile-level field"
     }
   }
 }
```

变更面：dependencies 段 1 行（前一行加逗号 + 新增 1 行）、bundles 段 1 行（同构），共 2 个 hunk；无整文件重排、无键序翻转。

**只删一个插件**（v4-add-one → v5-remove-one，`diff\diff-v4-add-one__to__v5-remove-one.txt`）：dependencies 与 bundles 各删 1 行（含前一行逗号调整），同样 2 个 hunk，其余行上下文不变。

**新增两个插件**（v2b → v3，`diff\diff-v2b-api-custom-order__to__v3-add-two.txt`）：dependencies 由 `{}` 展开为两行、bundles 由一项扩为三项，hunk 集中在这两段。

**CLI 初始化 vs API 初始化**（v1-init → v2-api-init）：仅 `name` 字段不同（`probe-a` / `probe-b`），其余字节一致，证明两条初始化路径产物同构。

### 4.5 结论（package.json）

- pretty-print：**是**。2 空格缩进、键不排序、末尾单个 LF 换行；
- 两次写盘之间格式稳定，同内容重写字节级幂等；
- 单个插件增/删的行级 diff 干净，只触及 dependencies 与 bundles 对应行；
- 用户自定义字段与现有键序被保留，DSH 写盘不做归一化重排。

## ⑤ pre-commit 格式化验证

DSH 本身已是 pretty-print，理论上不需要格式化钩子。按任务要求仍把“压缩 ↔ 展开”链条完整跑了一遍，验证兜底可行性与是否存在翻转。

### 5.1 探针布局

- 钩子仓：`format-chain\gitrepo\`（`git init -b main`，`core.autocrlf=false`，`.gitattributes` 固定 `*.json text eol=lf` / `*.yaml text eol=lf`）；
- 钩子：`.git\hooks\pre-commit`（sh，调便携 node 跑 `formatter.mjs`，对暂存的 `package.json` 按 `JSON.stringify(obj, undefined, 2) + "\n"` 规范化后重新 `git add`）；
- 格式化器：`format-chain\formatter.mjs`；
- 回读回写探针：`format-chain\probe-roundtrip.mjs`（import 发行物 app-boot，`readProfileManifest` 解析 → `writeProfileManifest` 回写，报字节数/哈希/是否 canonical/是否单行/末尾换行）。

### 5.2 用例 1：压缩单行入库 → 钩子格式化 → 提交 blob 为 pretty

写入压缩单行、无末尾换行的 `profiles\demo\package.json`（键序 `dsh, dependencies, private, name`），`git add` 后提交。钩子执行后，提交 blob（`git show HEAD:profiles/demo/package.json`）为 2 空格 pretty、末尾换行，键序保持压缩文件原序（钩子不排序）：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base"
      ]
    }
  },
  "dependencies": {
    "@deepseek-ai/dsh-goal": "0.2.1-rc.3"
  },
  "private": true,
  "name": "dsh-profile-demo"
}
```

### 5.3 用例 2：DSH 读回格式化后文件再写，不打回原形

对 5.2 的 pretty 文件跑 `probe-roundtrip.mjs`：

```text
PARSE_OK topKeys= ["dsh","dependencies","private","name"]
{"beforeBytes":217,"afterBytes":217,"beforeSha16":"063fc8f49ac067ac","afterSha16":"063fc8f49ac067ac",
 "afterEqualsCanonical":true,"afterIsOneLine":false,"afterEndsNewline":true,"unchangedByDsh":true}
```

DSH 解析正常，回写字节与写前完全一致，仍是 pretty canonical，**不会打回压缩单行**；工作区相对 HEAD 无 diff。

### 5.4 用例 3：压缩文件先经 DSH 回写，再提交

另一目录 `profiles\demo2` 先写入压缩单行（187 B），直接跑 DSH 回读回写：

```text
PARSE_OK topKeys= ["name","private","dependencies","dsh"]
{"beforeBytes":187,"afterBytes":261,"beforeSha16":"6192fca2c6b443d0","afterSha16":"271040173806334e",
 "afterEqualsCanonical":true,"afterIsOneLine":false,"afterEndsNewline":true,"unchangedByDsh":false}
```

DSH 解析压缩 JSON 成功，回写为 261 B pretty canonical；随后提交钩子为空转（文件已规范），blob 干净。

### 5.5 格式化链结论

- 链成立：非 pretty 暂存文件 → pre-commit 规范化 → 入库 blob 干净 pretty；DSH 读回 pretty/压缩文件均可解析；DSH 回写始终产出同一 canonical 形态；
- **不存在“钩子展开 ↔ DSH 压缩”的整文件翻转**：DSH 写盘函数本身不产出压缩形态，幂等性已在 4.2 证明；
- 但因 DSH 原生就是 pretty，生产仓**不强制依赖**该钩子；钩子只作为防御性兜底（防外部手改/历史遗留压缩文件入库）。

## ⑥ 变通之处

| # | 原路径 | 失败证据 | 换路理由 | 新路径与结果 |
|---|---|---|---|---|
| 1 | CLI `dsh plugin --profile probe-c add @deepseek-ai/dsh-goal` 走真实 pnpm add，观察 pnpm 与 DSH reconcile 全链路写盘 | pnpm 退出码 1：`ERR_PNPM_ADDING_TO_ROOT Running this command will add the dependency to the workspace root ... re-run with the -w flag (or --workspace-root)`；日志 `Command failed with exit code 1: pnpm add "@deepseek-ai/dsh-goal"`（`home\profiles\probe-c\.plugin-manager\logs\operation-DglVKa\pnpm.log`）。失败后 DSH 按设计恢复快照：`package.json` 回到 175 B 初始化态，无 `pnpm-lock.yaml` | 本地 pnpm 为 9.15.9，对 workspace root 加依赖强制要求 `-w`；发行物面向 pnpm 11，DSH 代码与 workspace 配置中均未传 `--workspace-root` / `ignore-workspace-root-check`（全仓 grep 0 命中）。属运行时版本/配置不匹配，非本次排查目标；继续在本机重试只会重复同一网关错误 | 按任务授权的等价路径：便携 Node 脚本直接 import 发行物 `dsh-app-boot` 导出的 `initProfile` / `readProfileManifest` / `writeProfileBundles` / `writeProfileManifest`，即 CLI 与 plugin-manager 内部调用的同一组函数，在隔离 home 复现多轮写盘（4.2–4.4）。DSH 侧写盘口径由此直接验证；pnpm 自身对 dependencies 段的排版留作未覆盖事项 |
| 2 | 脚本文件未带 `"type": "module"`，Node 24 告警 `MODULE_TYPELESS_PACKAGE_JSON`（仅性能提示，ES module 仍可解析执行） | stderr 出现 type 推断告警 | 不影响结论；为消除噪音可在探针目录补 `package.json: {"type":"module"}`，本次未改（避免污染发行物） | 告警可忽略；脚本均以 `.mjs` 后缀运行 |

## ⑦ 新暴露的问题

1. **本地 pnpm 9 与发行物预期的 pnpm 11 行为不一致**：`pnpm add` 到 profile（workspace root，`pnpm-workspace.yaml` 含 `packages: - .`）被 `ERR_PNPM_ADDING_TO_ROOT` 拦截，DSH 未传 `-w`/`ignore-workspace-root-check`。测试/生产物化环境需对齐 pnpm 版本，或在 profile 的 `.npmrc` / workspace 配置里放开该检查；否则插件安装链路在旧版 pnpm 上走不通。
2. **profile 目录里有非声明运行时文件**：`package.json.lock`（`withFileLock` 锁文件）、`.plugin-manager/`（`run.json`、`logs/operation-*/pnpm.log`）。git 声明仓必须用白名单/`.gitignore` 排除，不能 `git add -A`。
3. **两条写盘路径权限位/原子性不同**：app-boot `writeProfileManifest` 用普通 `writeFileSync`；plugin-manager `saveManifest` 用 `writeFileAtomic`（mode `0o600`）。序列化口径一致，但并发写安全依赖 plugin-manager 外层的 `withFileLock(package.json)`；直改文件的旁路流程不享受该锁。
4. **纯依赖安装可能留下 pnpm 排版的 package.json**：reconcile 在 bundles 未变时提前返回、不回写（`operations.js` L120–121）；此时 dependencies 段停留在 pnpm 写出的形态。若 pnpm 排版与 DSH 口径有差异，这类变更的 diff 形态需在真实 pnpm 11 环境复测。
5. **git 侧换行符必须固定**：探针中 git 已对 LF 文件提示 “LF will be replaced by CRLF”；若仓库不设 `.gitattributes`/`autocrlf=false`，Windows 工作区会产生整文件 CRLF 翻转，直接抹掉行级 diff 收益。

## ⑧ 未覆盖事项

1. **pnpm 成功 `add` / `remove` 后**：pnpm 自身对 `package.json` dependencies 段的缩进、键序、版本号写法（saveExact）未实测（被 pnpm 9 网关拦截，未在 pnpm 11 环境复跑）；本次 DSH 侧回写口径已验证。
2. **`pnpm-lock.yaml` 的行级 diff 稳定性**：不在本项范围（并行单元/后续实验）；已知其由 pnpm 生成，依赖增删、registry 切换、lockfile 格式版本升级都可能造成大段重排。
3. **运行时 `cordis.patch.yml` 的多次回写 diff 行为**：仅源码定位到 `dsh-config-editor` AST 原地编辑路径，未在真实启动/HMR 场景下实测增删行的 diff 粒度。
4. 多 profile 并发写、锁竞争、崩溃中途的文件形态未测。
5. 15 插件样例目录只生成声明层，未执行 `pnpm install`，`node_modules` 与 lockfile 均不存在。

## ⑨ 附录：探针产物清单（绝对路径）

探针根目录：`D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\`

### 脚本

| 路径 | 作用 |
|---|---|
| `D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\probe-write.js` | 多轮写盘探针：init → 自定义字段 → add 两个 → add 一个 → remove 一个 → 幂等重写，留存快照与统计 |
| `D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\probe-sample15.mjs` | 生成 15 插件样例 profile（DSH 自身写盘途径） |
| `D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\format-chain\formatter.mjs` | pre-commit 钩子调用的规范化格式化器（2 空格 + 末尾 LF） |
| `D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\format-chain\probe-roundtrip.mjs` | DSH 读回 → 回写 → 字节/canonical 校验探针 |

### 多版本留存 package.json（`versions\`）

| 路径 | 说明 |
|---|---|
| `...\versions\pkgjson-v1-init.json` | CLI 初始化 probe-a（175 B） |
| `...\versions\pkgjson-v1c-cli-init-restored.json` | CLI add 失败快照恢复后的 probe-c（175 B） |
| `...\versions\pkgjson-v2-api-init.json` | API initProfile 写出（175 B） |
| `...\versions\pkgjson-v2b-api-custom-order.json` | 手工插入自定义字段与顺序后（286 B） |
| `...\versions\pkgjson-v3-add-two.json` | add 两个 bundle（450 B） |
| `...\versions\pkgjson-v4-add-one.json` | 再 add 一个（536 B） |
| `...\versions\pkgjson-v5-remove-one.json` | remove 一个（450 B） |
| `...\versions\pkgjson-v6-rerewrite-idempotent.json` | 原样重写，与 v5 字节一致（450 B） |
| `...\versions\pkgjson-formatchain-after-hook.json` | 钩子格式化后的 demo（217 B） |

### diff 文件（`diff\`）

| 路径 | 对比 |
|---|---|
| `...\diff\diff-v2b-api-custom-order__to__v3-add-two.txt` | add 两个 |
| `...\diff\diff-v3-add-two__to__v4-add-one.txt` | add 一个 |
| `...\diff\diff-v4-add-one__to__v5-remove-one.txt` | remove 一个 |
| `...\diff\diff-v5-remove-one__to__v6-rerewrite-idempotent.txt` | 幂等重写（无内容 diff） |
| `...\diff\diff-v1-init__to__v2-api-init.txt` | CLI init vs API init（仅 name 不同） |

### pre-commit 钩子仓（`format-chain\gitrepo\`）

- `...\format-chain\gitrepo\.gitattributes`
- `...\format-chain\gitrepo\profiles\demo\package.json`（钩子规范化后，217 B）
- `...\format-chain\gitrepo\profiles\demo2\package.json`（DSH 回写规范化后，261 B）
- 提交记录：`c276d55 init demo profile`、`2bc2401 demo2 profile`

### 隔离 home 探针 profile（`home\profiles\`）

- `probe-a\`：CLI 初始化（package.json / cordis.patch.yml / pnpm-workspace.yaml / package.json.lock）
- `probe-b\`：API 多轮写盘最终态
- `probe-c\`：CLI add 失败恢复态 + `.plugin-manager\` 日志（失败证据）

### 15 插件样例 profile

- 目录：`D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\sample-profile-15\`
  - `package.json`（1497 B，15 个 dependencies + base 共 16 项 bundles）
  - `cordis.patch.yml`（空模板）、`pnpm-workspace.yaml`
- 生成命令：

```powershell
& "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe" `
  "D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\probe-sample15.mjs"
```

样例依赖（版本均实读自发行物对应包 `package.json`，当前为 `0.2.1-rc.3`）：
`@deepseek-ai/dsh-goal`、`@deepseek-ai/dsh-plan-mode`、`@deepseek-ai/dsh-tool-todo`、`@deepseek-ai/dsh-tool-web`、`@deepseek-ai/dsh-tool-fs`、`@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-terminal`、`@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-schedule`、`@deepseek-ai/dsh-token-meter`、`@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-llm-retry`、`@deepseek-ai/dsh-message-feedback`、`@deepseek-ai/dsh-permission-presets`。
