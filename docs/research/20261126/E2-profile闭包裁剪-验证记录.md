# E2' · 按 profile 闭包裁剪发行物 — 验证记录

- 日期：2026-11-27
- 执行环境：本机 Windows 11 + pwsh 7；便携 Node v24.11.0（`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`）
- 范围：仅本机；未碰内网、测试 VM 192.168.66.10、生产环境；`runtime\dsh` 原件未做任何修改（裁剪只在 `_probe` 副本上做）
- 工作目录：`D:\DoubaoRepo\DSHAgent\_probe\e2-prune-20261127\`（脚本 `scripts\`，证据 `logs\`，硬链接副本 `pruned-copy\dsh`）
- 基线清单：`runtime\dsh-manifest.json`，口径 **62,899 文件 / 664,054,591 B**（Win32 物化集；linux/darwin/arm64 原生绑定已在清单排除）

---

## 0. 复跑命令（可复制）

```powershell
$root  = 'D:\DoubaoRepo\DSHAgent'
$work  = Join-Path $root '_probe\e2-prune-20261127'
$node  = 'D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe'
$dsh   = Join-Path $root 'runtime\dsh'
$dshHome = Join-Path $root 'runtime\.dsh-home'

# 1) 基线 dump-config 取证（stdout/stderr/exit code 落盘）
pwsh -NoProfile -File "$work\scripts\run-dump-config.ps1" -Tag baseline

# 2) 解析插件行
& $node "$work\scripts\parse-dump-config.mjs" `
  "$work\logs\baseline-dump-config.stdout.txt" `
  "$work\logs\baseline-plugin-rows.json" "$work\logs\baseline-plugin-rows.md"

# 3) 包布局探测 + 依赖传递闭包
& $node "$work\scripts\enumerate-packages.mjs" $dsh "$work\logs\pkg-layout.json"
& $node "$work\scripts\closure.mjs" $dsh `
  "$work\logs\baseline-plugin-rows.json" `
  "$root\runtime\dsh-manifest.json" "$work\logs" `
  "$dshHome\profiles\headless\package.json"

# 4) 差集分桶
& $node "$work\scripts\diff-rules.mjs" $dsh "$work\logs\closure.json" `
  "$root\runtime\dsh-manifest.json" "$work\logs"

# 5) 硬链接镜像副本 + 裁剪 B 桶
& $node "$work\scripts\make-pruned-copy.mjs" $dsh "$work\logs\diff-report.json" `
  "$root\runtime\dsh-manifest.json" "$work\pruned-copy\dsh" "$work\logs\prune-plan.json"
pwsh -NoProfile -File "$work\scripts\prune-copy.ps1" `
  -PlanJson "$work\logs\prune-plan.json" -CopyRoot "$work\pruned-copy\dsh" `
  -SummaryJson "$work\logs\prune-summary.json"

# 6) 裁剪后 dump-config 回归
pwsh -NoProfile -File "$work\scripts\run-dump-config.ps1" `
  -DshRoot "$work\pruned-copy" -DshDir 'dsh' -DshHome $dshHome -Tag pruned

# 7) headless 短任务回合对照（基线 / 副本各一轮）
pwsh -NoProfile -File "$work\scripts\run-headless-turn.ps1" -Tag e2e-baseline
pwsh -NoProfile -File "$work\scripts\run-headless-turn.ps1" `
  -DshRoot "$work\pruned-copy" -DshDir 'dsh' -Tag e2e-pruned
```

---

## 1. 步骤一：profile bundles

### 命令 / 来源
- 读取 `runtime\.dsh-home\profiles\headless\package.json`（证据副本：`logs\profile-headless.package.json`）。

### 原始输出片段
```json
// 来源：logs\profile-headless.package.json
{
  "name": "dsh-profile-headless",
  "private": true,
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-headless"
      ]
    }
  }
}
```

### 结论
- headless profile 的 bundles 原样列出：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`。
- profile 的 `cordis.patch.yml` 为空覆盖层（证据：`logs\profile-headless.cordis.patch.yml`，内容 `[]`）；`pnpm-workspace.yaml` 为 `nodeLinker: hoisted`、`autoInstallPeers: false`。

---

## 2. 步骤二：`--dump-config` 取证与插件行解析

### 命令
```
node.exe <dsh>\lib\bin.js --profile headless --dump-config
```
环境变量 `DSH_HOME=<root>\runtime\.dsh-home`；退出码、stdout、stderr 落盘（`logs\baseline-dump-config.meta.json` / `.stdout.txt` / `.stderr.txt`）。

### 原始输出片段
```json
// 来源：logs\baseline-dump-config.meta.json
{
  "profile": "headless",
  "argv": "...\\lib\\bin.js --profile headless --dump-config",
  "exitCode": 0,
  "stdoutBytes": 12310,
  "stderrBytes": 0
}
```

```yaml
# 来源：logs\baseline-dump-config.stdout.txt（节选，行号见 logs\baseline-plugin-rows.md）
- id: tool-plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager/tools'
  disabled: true
- id: plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager'
  disabled: !!js '!ctx.get(''profileContext'')'
- id: timer
  name: '@deepseek-ai/cordis-plugin-timer'
# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-headless ==
- id: hmr
  name: '@deepseek-ai/dsh-hmr'
```

解析脚本：`scripts\parse-dump-config.mjs`（按 `- id:` 切块，提取 `name`/`disabled`；scoped 包名归一到包根；去 YAML 引号）。

### 解析结果（`logs\baseline-plugin-rows.json`）
- 插件行总数 **98**，对应包 **94**。
- 状态分布：enabled **86**；disabled-static **5**（`disabled: true`）；disabled-conditional **7**（`disabled: !!js <expr>`，运行期按上下文判定）。
- 保守口径：disabled 行对应包也纳入闭包根（避免把运行期可能激活的包误裁）。

### 结论
- 基线 dump-config 正常：**RC=0，stderr 为空**，无 schema 报错。
- 注意（口径核对）：`--dump-default-config` 不接受 `--patch`，本轮未使用；组合配置由 bundle → profile patch → home patch → `--patch` 分层叠加（见 `docs\dsh-plugin-runtime-facts.md`）。

---

## 3. 步骤三：依赖传递闭包

### 3.1 包布局探测（`scripts\enumerate-packages.mjs` → `logs\pkg-layout.json`）
- 顶层为扁平 npm 式 `node_modules`，另有 **58** 个嵌套 `node_modules` 目录（版本锁定的重复副本）；**0 个 symlink**。
- 磁盘包目录共 **610** 个；存在重名多副本（如 `zod` 多份），解析必须按目录定位，不能只按包名。

### 3.2 闭包口径（`scripts\closure.mjs`）
- **根集合**：
  1. CLI 主包本体（`bin.js` 所在目录，主包 `package.json` 是发行清单、混合罗列全部随包插件，**不按其 dependencies 展开**）；
  2. `lib/**` 静态/动态 import 的裸模块（launcher 链，8 个）；
  3. dump-config 全部 98 行对应包（93 个唯一包，含 disabled 行）；
  4. profile `dsh.profile.bundles` 组合包本体（bundle 清单包不出现在插件行 `name` 中，其插件由 include 展开，必须作为根保留）。
- **遍历规则**：
  - `dependencies`：全量展开；
  - `optionalDependencies`：磁盘存在则纳入，缺失记 `missingOptional`；
  - `peerDependencies`：磁盘存在则纳入（本发行物自包含，peer 即由本目录宿主提供，如 cordis 内核），缺失记 `missingPeer`；
  - `devDependencies`：**不展开**（构建期依赖，物理存在但不属运行闭包）；
  - 解析：Node 向上查找规则——先查当前包内 `node_modules`，再逐级祖先 `node_modules`；重名副本按目录定位。
- 字节口径：一律取 manifest 的 `size` 字段，与基线同口径。

### 3.3 闭包结果（`logs\closure.json`）
- 闭包包目录 **376** 个；闭包文件 **41,023** / **306,484,373 B**。
- 入闭包原因分布：主包 1、launcher-import 8、profile-root 93、profile-bundle 1、dep 233、peer 36、optional 4。
- 缺失登记：
  - `missingDeps`：**0**（根包与运行依赖在磁盘全部就位）；
  - `missingOptional`：**61**（linux/darwin/arm64 等平台原生绑定，本 Win32 物化集本就排除，与 manifest exclusions 一致）；
  - `missingPeer`：**5**——`bufferutil`、`utf-8-validate`（ws 性能附加）、`@modelcontextprotocol/sdk`（@google/genai peer）、`@smithy/hash-node`（openai peer）、`kerberos`（proxy-agent-negotiate peer），磁盘未提供。
- 对账：闭包 41,023 + 闭包外 21,876 = 62,899 文件；306,484,373 + 357,570,218 = 664,054,591 B，与基线完全相等。

---

## 4. 步骤四：manifest 差集与裁剪候选（`scripts\diff-rules.mjs` → `logs\diff-report.json` / `.md`）

### 4.1 分桶汇总

| 桶 | 含义 | 包/目录数 | 文件数 | 字节 |
|---|---|---:|---:|---:|
| A 闭包内 | 闭包证据命中，保留 | 376 | 41,023 | 306,484,373 |
| B 可裁候选 | 闭包外 + 命中裁剪规则 | 105 | 9,547 | 254,078,070 |
| C 规则冲突待复核 | 闭包外 + 命中保留规则，**不自动裁** | 21 | 2,387 | 15,391,364 |
| D 规则未覆盖 | 闭包外 + 规则未提及，单列待裁决 | 109 | 9,942 | 88,100,784 |
| **合计** | | **611** | **62,899** | **664,054,591** |

未归属任何包目录的文件：**0**。

### 4.2 B 桶按规则拆分（可裁候选）

| 规则 | 目录数 | 文件数 | 字节 |
|---|---:|---:|---:|
| libreoffice（`libreoffice-kit*` WASM/kit） | 3 | 107 | 153,480,490 |
| frontend-client（`dsh-client-*` 全系列） | 66 | 4,380 | 46,956,252 |
| experimental（`dsh-experimental-*`） | 20 | 1,923 | 29,266,475 |
| experimental + 语音（STT / voice-input） | 7 | 1,520 | 9,503,055 |
| frontend-web（`dsh-web*`） | 2 | 112 | 5,478,843 |
| office-to-pdf（`dsh-office-to-pdf`） | 2 | 742 | 4,677,416 |
| dev-context（`dsh-harness-dev-context`） | 2 | 725 | 4,589,276 |
| sherpa（`sherpa-onnx-*`） | 1 | 19 | 61,221 |
| frontend-client + hmr（`dsh-client-hmr`） | 1 | 12 | 40,801 |
| frontend-static（`dsh-host-frontend-static`） | 1 | 7 | 24,241 |
| **B 合计** | **105** | **9,547** | **254,078,070** |

B 桶按字节前 12 项（全量 105 行见 `logs\diff-report.md`）：

| 包 / 目录 | 文件数 | 字节 | 规则 |
|---|---:|---:|---|
| @deepseek-ai/libreoffice-kit-wasm | 49 | 152,357,942 | libreoffice |
| @deepseek-ai/dsh-experimental-inspector | 935 | 23,711,628 | experimental |
| @deepseek-ai/dsh-client-ui-sidebar-documentpreview | 90 | 14,824,463 | frontend-client |
| @deepseek-ai/dsh-web-frontend | 92 | 5,363,485 | frontend-web |
| @deepseek-ai/dsh-client-connection（嵌套副本） | 718 | 4,558,122 | frontend-client |
| @deepseek-ai/dsh-client-file-upload（嵌套副本） | 718 | 4,558,122 | frontend-client |
| @deepseek-ai/dsh-client-product-analytics（嵌套副本） | 718 | 4,558,122 | frontend-client |
| @deepseek-ai/dsh-client-ui-plugin-manager（嵌套副本） | 718 | 4,558,122 | frontend-client |
| @deepseek-ai/dsh-experimental-agent-team（嵌套副本） | 718 | 4,558,122 | experimental |
| @deepseek-ai/dsh-experimental-api-speech-to-text（嵌套副本） | 718 | 4,558,122 | experimental, speech |
| @deepseek-ai/dsh-experimental-speech-to-text-sensevoice（嵌套副本） | 718 | 4,558,122 | experimental, speech |
| @deepseek-ai/dsh-harness-dev-context（嵌套副本） | 718 | 4,558,122 | dev-context |

> 说明：表中 718 文件 / 4,558,122 B 的条目是 B 父包内 `node_modules` 的嵌套依赖副本；物理删除按父包整目录移除，文件按唯一路径计数，无重复扣减。

### 4.3 C 桶：规则要求保留但闭包未引用（人工复核，本轮不裁）

| 包 / 目录 | 文件数 | 字节 | 命中保留规则 |
|---|---:|---:|---|
| @deepseek-ai/dsh-session-reference（嵌套副本） | 718 | 4,558,122 | engine-session |
| @deepseek-ai/dsh-session-stats（嵌套副本） | 718 | 4,558,122 | engine-session |
| @deepseek-ai/dsh-session-turn-outline（嵌套副本） | 718 | 4,558,122 | engine-session |
| @deepseek-ai/dsh-tool-cordis | 22 | 704,406 | engine-tool |
| @deepseek-ai/dsh-session-reference | 26 | 183,438 | engine-session |
| @deepseek-ai/dsh-agent-preset | 30 | 95,441 | engine-agent |
| @deepseek-ai/dsh-mcp-client | 11 | 93,583 | engine-mcp |
| @deepseek-ai/dsh-tool-session-query | 12 | 84,802 | engine-tool |
| @deepseek-ai/dsh-session-log-export | 17 | 76,910 | engine-session |
| @deepseek-ai/dsh-tool-terminal | 9 | 50,883 | engine-tool |
| @deepseek-ai/dsh-tool-pwsh-persistent | 9 | 50,563 | engine-tool |
| @deepseek-ai/dsh-tool-ralph | 9 | 47,699 | engine-tool |
| @deepseek-ai/dsh-tool-bash-persistent | 9 | 44,544 | engine-tool |
| @deepseek-ai/dsh-session-stats | 16 | 44,008 | engine-session |
| @deepseek-ai/dsh-tool-schedule | 7 | 41,761 | engine-tool |
| @deepseek-ai/dsh-tool-str-replace-editor | 7 | 39,318 | engine-tool |
| @deepseek-ai/dsh-session-turn-outline | 16 | 38,461 | engine-session |
| @deepseek-ai/dsh-tool-workspace-dependencies | 7 | 37,446 | engine-tool |
| @deepseek-ai/dsh-tool-ask-user | 10 | 35,284 | engine-tool |
| @deepseek-ai/dsh-session-title-all-prompts-llm | 7 | 27,201 | engine-session |
| @deepseek-ai/dsh-agent-tool-presentation | 9 | 21,250 | engine-agent |

> 这些包名命中工作清单的引擎内核保留模式，但 headless 组合配置未引用；按闭包证据优先原则不自动裁，留待人工确认是否为其他 profile / 桌面形态预留。

### 4.4 D 桶：规则未覆盖（单列待裁决）
- 共 **109** 个目录，**9,942** 文件 / **88,100,784 B**：
  - 三方依赖 **61** 个 / 1,390 文件 / 30,806,887 B（fontkit、@xterm/*、brotli、pako/fflate、jose、send/serve-static、open/default-browser 等，多为 B 桶前端/主机包的传递依赖）；
  - `@deepseek-ai/*` **48** 个 / 8,552 文件 / 57,293,897 B（`dsh-api-*-controller`、`dsh-cordis-host/client-runner`、`dsh-acp*`、`dsh-sdk-*`、`dsh-terminal*`、`dsh-plugin-market*`、`dsh-schedule`、`dsh-time/tmux-context` 等主机/桌面/SDK 侧组件）。
- 处置建议：B 桶上线确认后，对 D 中「仅被 B 引用」的三方与 dsh 组件做第二轮级联差集再裁；本轮保守保留。

---

## 5. 步骤五：副本裁剪与回归验证

### 5.1 副本构建（`scripts\make-pruned-copy.mjs` + `scripts\prune-copy.ps1`）
- 副本路径：`_probe\e2-prune-20261127\pruned-copy\dsh`。
- 方式：全量 **硬链接** 镜像 62,899 个文件（`linkSync`，0 失败），不在副本外复制 664MB 数据块；随后在副本内删除 B 桶 105 个目录（`Remove-Item -Recurse -Force`，0 缺失、0 错误）。硬链接删副本链接不影响原件。
- 原件复核：`runtime\dsh` 仍为 62,899 文件，抽查 `dsh-web-app`、`libreoffice-kit-wasm`、`dsh-experimental-inspector` 均在原位。

### 5.2 裁剪前后对比

| 指标 | 基线（原件全集） | 裁剪后（副本实测） | 差值 |
|---|---:|---:|---:|
| 文件数 | 62,899 | 53,352 | −9,547（−15.18%） |
| 字节 | 664,054,591 | 409,976,521 | −254,078,070（−38.26%） |
| 保留字节占比 | 100% | 61.74% | — |
| 删除目录数 | — | 105 | — |

- 物理裁剪量（9,547 / 254,078,070 B）与 B 桶规则口径完全一致；副本实测保留量 = A + C + D。

### 5.3 `--dump-config` 回归（`logs\pruned-dump-config.*`）

| 项 | 基线 | 裁剪副本 |
|---|---:|---:|
| exit code | 0 | 0 |
| stderr 字节 | 0 | 0 |
| stdout 字节 | 12,310 | 12,310 |
| 插件行数 | 98 | 98 |
| 行集合差（id+name+enabled） | — | **0**（无仅基线 / 仅副本行） |
| stdout SHA256 | `4091676D…495690B1` | `4091676D…495690B1`（相同） |

**结论：裁剪后 `--dump-config` 通过，退出码与插件行集合与基线完全一致，stdout 逐字节相同。**

### 5.4 headless 短任务回合对照（`logs\e2e-*headless.*`）

| 项 | 基线原件 | 裁剪副本 |
|---|---:|---:|
| exit code | 1 | 1 |
| 耗时 | 9,170 ms | 12,473 ms |
| stdout 字节 | 1 | 1 |
| stderr 字节 | 219 | 219 |
| stderr（去除 Request id 后比对） | — | **完全一致** |

```text
# 来源：logs\e2e-pruned-headless.stderr.txt（与基线仅 Request id 不同）
dsh: AUTH: 403: {"code":"AccountOverdueError","message":"The request failed because your account has an overdue balance. Request id: 021795717921499a494df944a230ff836cdfb3920056d77d2ca21","param":"","type":"Forbidden"}
```

- 两轮都启动到「向 provider 发请求」阶段后被账号欠费 403 拒绝；裁剪副本未出现缺模块、插件激活失败等额外报错，stderr 标准化后与基线一致——**激活链到请求发出前的一致性得到对照验证**。

### 5.5 未完成项与原因（不伪造）
- **完整流式 LLM 回合未跑通**：本地凭据对应账号欠费（403 `AccountOverdueError`），基线原件同样无法完成回合，非裁剪引入。
- **fake adapter 探针 e2e 本轮未搭建**：需向 profile 注入探针插件并切默认模型到 probe-fake（见 `docs\dsh-mnemon-contract.md` 附录 B），超出本次闭包裁剪取证范围；且在副本上注入探针还需解决探针包在副本 `node_modules` 的落位。建议后续在账号恢复或离线 fake provider 环境补做一轮端到端流式回合。
- 静态闭包未建模运行期按名称动态加载 / 特性开关懒加载的路径；本轮验证覆盖到「配置组合 + 插件激活 + 请求发出」层级，深层运行期懒加载需上线前再抽测。

---

## 6. 复跑资产清单

脚本（`_probe\e2-prune-20261127\scripts\`）：

| 脚本 | 作用 |
|---|---|
| `run-dump-config.ps1` | 跑 `--dump-config`，落盘 stdout/stderr/exit code/meta |
| `parse-dump-config.mjs` | 解析 dump-config 插件行 → JSON + Markdown 表 |
| `enumerate-packages.mjs` | 探测 node_modules 布局（目录/符号链接/重名副本） |
| `closure.mjs` | 依赖传递闭包（根集合/遍历口径见 §3.2） |
| `diff-rules.mjs` | manifest 差集分桶 A/B/C/D，输出 JSON 与 Markdown |
| `make-pruned-copy.mjs` | 硬链接镜像副本 + 生成裁剪计划 |
| `prune-copy.ps1` | 按计划在副本删目录并实测清点 |
| `run-headless-turn.ps1` | headless 短任务回合取证（文件重定向，避免管道缓冲死锁） |

关键证据（`_probe\e2-prune-20261127\logs\`）：`baseline-dump-config.*`、`pruned-dump-config.*`、`baseline-plugin-rows.json`、`closure.json`、`diff-report.json`、`diff-report.md`、`prune-plan.json`、`prune-summary.json`、`e2e-baseline-headless.*`、`e2e-pruned-headless.*`、`pkg-layout.json`。

---

## 7. 结论

- 按 headless profile 闭包实测：全集 62,899 文件 / 664,054,591 B 中，**可裁（B 桶，闭包外且命中规则）9,547 文件 / 254,078,070 B**；裁剪后副本实测 **53,352 文件 / 409,976,521 B**（字节降到基线 61.74%）。
- 裁剪后 `--dump-config` **RC=0 通过**，98 条插件行集合与基线零差异，stdout 哈希一致；headless 回合到 provider 请求阶段的行为与基线一致。
- 另有 C 桶 2,387 文件 / 15,391,364 B（规则保留但闭包未引用）待人工复核，D 桶 9,942 文件 / 88,100,784 B（规则未覆盖，含 B 包的三方传递依赖）留待第二轮级联裁剪裁决；本轮均未删除。
- 建议工作清单条目状态：**[!]**（闭包裁剪与配置层验证已完成并有证据；完整流式 e2e 受账号欠费阻塞待补）。
