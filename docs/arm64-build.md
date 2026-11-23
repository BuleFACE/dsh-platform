# ARM64 构建链路记录（Phase 0 · 任务六）

环境：x86 开发 VM（Debian 13，Docker 26.1.5），目标 `linux/arm64`（生产为鲲鹏 920 / 麒麟 V10）。
边界：x86 上只能验证"能构建 / 能导出 / 能启动"，**性能与真机兼容性不具参考性**；真机验证留 Phase 1。

## 1. QEMU / binfmt

```bash
docker run --privileged --rm tonistiigi/binfmt --install arm64
# => installing: arm64 OK
# => supported: [linux/amd64, linux/amd64/v2, linux/amd64/v3, linux/arm64, linux/386]
# => emulators: [python3.13, qemu-aarch64]
```

## 2. 两条构建路径与取舍

| 路径 | 结果 | 说明 |
|---|---|---|
| `docker buildx create --driver docker-container` | **不可用** | bootstrap 阶段要从 registry 拉 `moby/buildkit:buildx-stable-1`，国内网络多次卡在 0B |
| `DOCKER_BUILDKIT=1 docker build --platform linux/arm64`（dockerd 内建 BuildKit） | **可用** | 单平台交叉构建只需 binfmt；`--load` 天然出镜像，不需要额外 builder 容器 |

结论：**Phase 0/CI 用内建 BuildKit 即可**；需要多平台 manifest 推送时再引入 buildx builder（生产内网有私有仓库，拉 buildkit 镜像不是问题）。

## 3. 交叉构建冒烟（证明 QEMU 真在跑 arm64 指令）

```dockerfile
FROM nginx:1.27-alpine          # VM 上已有 arm64 变体
RUN uname -m > /arch.txt && cat /arch.txt && echo QEMU-RUN-OK
```

```
#5 0.239 QEMU-RUN-OK
ARCH=arm64
```

直接跑本地 arm64 镜像同样可用：

```
docker run --rm --platform linux/arm64 nginx:1.27-alpine uname -m   # => aarch64
```

## 4. 骨架镜像（platform-core）

基础镜像不写死，全部走构建参数（内网只换参数、代码零改动）：

```bash
cd /home/raticat/dsh-phase0
DOCKER_BUILDKIT=1 docker build --platform linux/arm64 \
  --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:22-alpine \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -f packages/platform-core/Dockerfile . -t dsh-platform-core:phase0-arm64
```

结果：

```
ARCH=arm64 SIZE=243526998 ID=sha256:53a1d1e0...
```

QEMU 下真启动（关键验证，不是只看架构标注）：

```
docker run -d --platform linux/arm64 -p 3199:3100 dsh-platform-core:phase0-arm64
[Nest] LOG [NestApplication] Nest application successfully started
[Bootstrap] env=local adapter=mock listen=0.0.0.0:3100
curl /healthz   → {"ok":true,"service":"dsh-platform","env":"local","adapter":"mock",...}
curl /v1/models → {"object":"list","data":[{"id":"dsh-default",...},{"id":"dsh-code",...}]}
```

### Dockerfile 踩坑（三条，直接影响 Phase 1 CI）

1. **必须 COPY `pnpm-lock.yaml`**：原 Dockerfile 只 COPY 了 package.json，容器内 `--frozen-lockfile` 必报 `ERR_PNPM_NO_LOCKFILE`（x86/ARM 都一样）。
2. **`ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1`**：无 GUI 的镜像不需要 Electron 二进制，否则 `electron postinstall` 下载会把构建卡住十几分钟。
3. **`node-linker=hoisted` + 补 `@dsh/shared` 软链**：pnpm isolated 布局下只拷贝 `/app/node_modules` 不够，运行阶段会 `MODULE_NOT_FOUND`（`@nestjs/core`、`@dsh/shared`）。

## 5. 多架构官方镜像（供应链）

| 镜像 | 结果 |
|---|---|
| `docker.m.daocloud.io/library/mongo:7 --platform linux/arm64` | 成功，`ARCH=arm64 SIZE=833465059`，导出 `mongo_7_arm64.tar` **800M** |
| `ghcr.io/danny-avila/librechat:latest --platform linux/arm64` | **未取到**：ghcr 最后 1-2 层长期停滞；daocloud 不代理 ghcr |
| LibreChat 二开版自有 arm64 镜像 | 未构建（需先解决源码依赖安装，见 `docs/librechat-local-run.md`） |

## 6. 导出产物（VM 内路径）

```
/home/raticat/out/arm64/dsh-platform-core_phase0-arm64.tar   242M
/home/raticat/out/arm64/mongo_7_arm64.tar                     800M
/home/raticat/skel_arm64.log                                  构建全过程日志
```

## 7. Phase 1 迁移要点

1. 生产 ARM64 节点上**不需要 QEMU**（原生构建/原生运行），binfmt 只在 x86 CI 上用。
2. 换 `--build-arg NODE_IMAGE=<Harbor>/library/node:22-alpine`、`--build-arg NPM_REGISTRY=<内网 npm 源>` 即可离线构建。
3. 推送前确认 `docker image inspect --format '{{.Architecture}}'` = `arm64`（麒麟 V10 上误推 amd64 会直接起不来）。
4. 导出的 tar 走 `/tmp` → `docker load` → `tag` → `push`（与既有生产导镜像流程一致）。
