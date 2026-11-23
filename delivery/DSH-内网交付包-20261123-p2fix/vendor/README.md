# vendor 资产说明（SheetJS CE 0.20.3 离线包）

## 资产清单

| 文件 | 大小 | 用途 |
|---|---|---|
| `sheetjs-ce-0.20.3.tgz` | 2,409,498 B | **本线实际使用**：LibreChat `api` 工作区 `xlsx` 依赖的离线 tarball |
| `xlsx-0.20.3.tgz` | 1,589,230 B | 官方 CDN 部分下载残包（未下完），**禁止使用**，仅留作排障对照 |

## 来源与核实

- npm 透明重发布包：`@oleg_tarasov/sheetjs-ce@0.20.3`（README 自述为 SheetJS CE 0.20.3 原样重发布）。
- 包内 `package.json` 核实结果：
  - `name`: `@oleg_tarasov/sheetjs-ce`
  - `version`: `0.20.3`
  - `description`: `Transparent npm republish of the official SheetJS CE 0.20.3 release`
- 本地完整性校验（`sheetjs-ce-0.20.3.tgz`）：
  - SHA-512（base64）：`TwITHKmFghuPiC8OC7yhhx6rmuV90rqB3Z4R8g+7FbxnCHKCFXGtuCVMuNuB1crjZ699KYhZ823PWKKs7EjTzg==`
  - SHA-256：`ffb3006bbd43e014d9b023c11e47047ec3683e55eb91802ce0611c829081390b`（重发布打包后哈希，与上游官方 tarball 不同属预期）
- 官方上游 tarball SHA-256（来源：重发布包 README 给出的官方值，因官方 CDN 不可达未能本地比对）：
  `8dc73fc3b00203e72d176e85b50938627c7b086e607c682e8d3c22c02bb99fe8`

## 获取命令（联网环境可复现）

```bash
npm pack @oleg_tarasov/sheetjs-ce@0.20.3 \
  --registry=https://repo.huaweicloud.com/repository/npm/
```

## 替换原因

- 上游 `xlsx@0.20.3` 的 resolved 指向 `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`；
- 该 CDN 在本机（Windows）与测试 VM（192.168.66.10）均被限速/超时：2.4MB 仅到约 65%，速率约 1KB/s，npm 报 `EIDLETIMEOUT ... cdn.sheetjs.com:443`；
- 华为云 / 腾讯云 / npmmirror / npmjs 公共源均只收录 xlsx ≤0.18.5，无 0.20.3。

## 接入位置

两处工作区子包各一份（fork 内 `api/` 与 `packages/api/` 均声明了 xlsx 依赖）：

- `packages/portal/librechat/api/package.json`：
  `"xlsx": "file:../../../../vendor/sheetjs-ce-0.20.3.tgz"`
  （相对基准：`api → librechat → portal → packages → 仓库根`，四级 `..`）
- `packages/portal/librechat/packages/api/package.json`：
  `"xlsx": "file:../../../../../vendor/sheetjs-ce-0.20.3.tgz"`
  （相对基准：`packages/api → api → packages → librechat → portal → packages → 仓库根`，五级 `..`）

## 内网阶段处置建议

1. 将 `sheetjs-ce-0.20.3.tgz` 上传到内部 npm 源 / 制品库（Harbor npm 或 Verdaccio）；
2. `api/package.json` 依赖改回 registry 版本号 `"xlsx": "0.20.3"`（或内部源坐标），移除 `file:` 引用；
3. 制品入库时复核上表 SHA-512；该重发布包的供应链合法性需在内网上线前由安全/架构评审留档。
