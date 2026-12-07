# B31-I09b 证据 00 · 测试镜像运行期依赖审计（首跑失败根因，镜像侧实证）

采集时间：2026-12-07 10:3x（UTC+8）
采集位置：测试机 192.168.66.10，`docker run --rm --entrypoint <cat|ls>`
镜像：`crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-7b5da8b`
（= `batch/31@7b5da8b` 由 `.github/workflows/build.yml` 构建出的测试镜像，Pod 用的就是它）

## 1. 镜像内 `/app/package.json`

```json
{
  "name": "@dsh/engine-bridge",
  "version": "0.1.0",
  "private": true,
  "type": "commonjs",
  "main": "./dist/main.js",
  "scripts": {
    "lint": "eslint src --max-warnings=0",
    "test": "vitest run",
    "build": "tsc -p tsconfig.build.json",
    "start": "node dist/main.js",
    "clean": "node -e \"require('fs').rmSync('dist',{recursive:true,force:true})\""
  },
  "dependencies": {
    "@dsh/shared": "workspace:*",
    "nats": "2.29.3"
  },
  "devDependencies": {
    "yaml": "2.9.1"
  }
}
```

## 2. 镜像内 `/app/node_modules`

```
$ docker run --rm --entrypoint ls <IMG> /app/node_modules | wc -l
2
$ docker run --rm --entrypoint ls <IMG> /app/node_modules/yaml
ls: cannot access '/app/node_modules/yaml': No such file or directory
```

`2` = `nats` + `@dsh`（workspace 链接）。运行期外部依赖里 `yaml` 缺失，其余齐备。

## 3. 结论

- 缺陷成立：`packages/engine-bridge/src/credentials-materialize.ts` 顶层 `import { parse } from 'yaml'`，
  但 `yaml` 声明在 `devDependencies`；`deploy/docker/engine-bridge.Dockerfile` 用
  `pnpm --filter @dsh/engine-bridge deploy --prod /out`，devDeps 不进镜像 → 容器启动即
  `Error: Cannot find module 'yaml'`（require stack: `/app/dist/credentials-materialize.js` → `/app/dist/main.js`）。
- 单测 355 passed 测不出，因为单测运行环境 devDeps 齐备。
- 修复面收敛：只需把 `yaml` 移入 `dependencies`（`package.json` + `pnpm-lock.yaml` importer），
  无第二个缺失包。
- 该缺陷属 I10 遗留，不是 I09b 引入；但 I09b-1 的全部判据都依赖 engine-bridge 能起来，故在 I09b-1 阻塞项登记。

## 4. 修复后的防回归

`deploy/k8s/b31/run-i09b-1.sh` 增加 §0b 预检：从清单里解析镜像引用，`docker run --rm --entrypoint ls`
逐个校验 `/app/node_modules/{nats,yaml,@dsh/shared}`，缺任一即 FAIL 并指出根因，不再进入 Pod 周期。
真机验证：对 `b30-7b5da8b` 该守卫 5 秒内以
`FAIL 镜像依赖不完整，先重建镜像再跑` 退出（日志 `/tmp/i09b-1-guardcheck/run.log`）。
