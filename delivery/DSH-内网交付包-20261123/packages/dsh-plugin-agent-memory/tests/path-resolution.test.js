import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chdir } from "node:process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSidecarConfig, loadConfig, parseYaml } from "../src/shared/config/index.js";
import { resolvePackagePath } from "../src/shared/types.js";
import { apply } from "../src/index.js";
import { makeCtx, makeAgent, abortSignal } from "./helpers.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function sampleCfg(overrides = {}) {
  return {
    configDir: "./data",
    prompts: { dir: "./prompts", version: "" },
    scopeCarrier: { path: "scope.json", required: false },
    write: { queuePath: "./data/queue" },
    observability: { auditPath: "./data/audit", metricsPath: "./data/metrics" },
    ...overrides,
  };
}

describe("D3 侧车相对路径统一相对包目录解析，不依赖进程 cwd", () => {
  const pkg = "/pkg/agent-memory";

  it("相对路径拼到包目录下", () => {
    const resolved = resolveSidecarConfig(sampleCfg(), { packageDir: pkg });
    expect(resolved.configDir).toBe(join(pkg, "data"));
    expect(resolved.prompts.dir).toBe(join(pkg, "prompts"));
    expect(resolved.write.queuePath).toBe(join(pkg, "data", "queue"));
    expect(resolved.observability.auditPath).toBe(join(pkg, "data", "audit"));
    expect(resolved.observability.metricsPath).toBe(join(pkg, "data", "metrics"));
  });

  it("绝对路径原样使用，不做二次拼接", () => {
    const resolved = resolveSidecarConfig(
      sampleCfg({
        configDir: "/abs/data",
        scopeCarrier: { path: "/abs/scope.json", required: false },
        write: { queuePath: "/abs/queue" },
        observability: { auditPath: "/abs/audit", metricsPath: "/abs/metrics" },
      }),
      { packageDir: pkg },
    );
    expect(resolved.configDir).toBe("/abs/data");
    expect(resolved.scopeCarrier.path).toBe("/abs/scope.json");
    expect(resolved.write.queuePath).toBe("/abs/queue");
    expect(resolved.observability.auditPath).toBe("/abs/audit");
  });

  it("从任意 cwd 启动仍能解析到包目录（切换工作目录不影响）", () => {
    const foreign = mkdtempSync(join(tmpdir(), "mem-cwd-"));
    const cwdBefore = process.cwd();
    try {
      chdir(foreign);
      expect(resolvePackagePath(pkg, "prompts")).toBe(join(pkg, "prompts"));
      const resolved = resolveSidecarConfig(sampleCfg(), { packageDir: pkg });
      expect(resolved.prompts.dir).toBe(join(pkg, "prompts"));
    } finally {
      chdir(cwdBefore);
    }
  });

  it("钩子层从陌生 cwd 启动不抛 ENOENT（base.yaml 按包目录定位）", async () => {
    const foreign = mkdtempSync(join(tmpdir(), "mem-cwd-"));
    const cwdBefore = process.cwd();
    try {
      chdir(foreign);
      const ctx = makeCtx();
      apply(ctx, {
        configDir: foreign,
        observability: { auditPath: join(foreign, "audit"), metricsPath: join(foreign, "metrics") },
      });
      const handler = ctx.handlers["agent/pre-step"][0];
      // 无 query → 空查询放行；关键是不出现 ENOENT prompts/manifest 或 base.yaml。
      await handler(
        { agent: makeAgent(), messages: [], turn: 1, step: 1, signal: abortSignal() },
        async () => ({ kind: "enter" }),
      );
    } finally {
      chdir(cwdBefore);
    }
  });
});

describe("D4 configDir 与子路径只拼一次，不出现 data/data 二次拼接", () => {
  it("scopeCarrier.path 落在 configDir 下，期望路径锁死", () => {
    const pkg = "/pkg/agent-memory";
    const resolved = resolveSidecarConfig(sampleCfg(), { packageDir: pkg });
    expect(resolved.scopeCarrier.path).toBe(join(pkg, "data", "scope.json"));
    expect(resolved.scopeCarrier.path).not.toContain("data/data");
  });

  it("真实 base 配置归一后无重复段", () => {
    const pkg = "/pkg/agent-memory";
    const base = parseYaml(readFileSync(join(pkgRoot, "config", "base.yaml"), "utf8"));
    const merged = loadConfig({}, { base });
    const resolved = resolveSidecarConfig(merged, { packageDir: pkg });
    expect(resolved.configDir).toBe(join(pkg, "data"));
    expect(resolved.scopeCarrier.path).toBe(join(pkg, "data", "scope.json"));
    expect(resolved.scopeCarrier.path).not.toContain("data/data");
  });
});
