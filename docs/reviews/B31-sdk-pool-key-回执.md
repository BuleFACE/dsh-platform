# B31 收尾：SDK 池键默认值清理回执

## 1. 问题

B30-I14 已将 headless 撤出引擎主路径，B30-I25 明确 SDK 宿主 `--profile` 由 `DSH_SDK_PROFILE` 接管、`DSH_PRESET_PROFILE` 只留 legacy 薄驱动。

但 `EngineRunner.attachSdkHost` 的 SDK 池键仍按旧口径回落：

```ts
profile:
  (options.profile ?? this.config.preset?.profile ?? process.env.DSH_PRESET_PROFILE ?? '').trim() ||
  'headless'
```

`SdkHost.buildLaunch` 实际拼 argv 时用的是 `DSH_SDK_PROFILE`（dsh23 为 `sdk`），因此池键、日志、排障视图会显示 `headless`，而子进程实际跑 `sdk`。不影响实际启动 profile，但属于误导性技术债。

## 2. 变更

`packages/engine-bridge/src/runner.ts`：

```ts
profile:
  (options.profile ?? process.env.DSH_SDK_PROFILE ?? '').trim() || 'sdk',
```

- 不再读取 `config.preset.profile` / `DSH_PRESET_PROFILE`；
- 显式 `options.profile` 仍优先，保留测试/调用方覆盖能力；
- 默认值改为 `sdk`，与 `SdkHost` 的 `DEFAULT_SDK_PROFILE` 对齐。

`packages/engine-bridge/src/sdk-bridge.test.ts`：

- 新增用例：设置 `DSH_SDK_PROFILE=sdk-pool-key`、`DSH_PRESET_PROFILE=headless`，断言 SDK 池键为 `sdk-pool-key`；
- 既有用例中默认池键断言由 `headless` 改为 `sdk`。

## 3. 影响与风险

- **行为影响**：只改 SDK 进程池分组键与日志；`SdkHost` 实际 `--profile` 未变，会话/turn 行为不变。
- **兼容性**：如有外部监控按池键 `headless` 做匹配，会看到键名变为 `sdk`；仓库内未发现此类依赖。
- **风险等级**：低，单行默认值 + 测试同步。
- **回滚**：还原 `runner.ts` 该三行并回退测试断言即可。

## 4. 验证

- `corepack pnpm --filter @dsh/engine-bridge exec vitest run src/sdk-bridge.test.ts`：15/15 通过。
- `corepack pnpm --filter @dsh/engine-bridge build`：tsc 通过。
- `corepack pnpm --filter @dsh/engine-bridge lint`：ESLint 通过。
- `corepack pnpm --filter @dsh/engine-bridge test`：365/366 通过；唯一失败为 `credentials-materialize.test.ts` 的文件权限断言，Windows 上 `0o600` 实际为 `0o666`，与本次改动无关（Linux/容器内为 0600）。
