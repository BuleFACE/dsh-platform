import { describe, expect, it } from "vitest";
import { loadConfig, parseYaml, standardValidate } from "../src/shared/config/index.js";
import { Config } from "../src/index.js";

describe("TC-02 / TC-18 配置 schema fail-fast", () => {
  it("空 patch 通过，产物被冻结", () => {
    const cfg = loadConfig({});
    expect(Object.isFrozen(cfg)).toBe(true);
  });

  it("未知键 fail-fast，文案符合 §3.3", () => {
    expect(() => loadConfig({ unknownKey: 1 })).toThrow(/unknown config key "unknownKey"/);
  });

  it("类型不符 fail-fast", () => {
    expect(() => loadConfig({ enabled: "yes" })).toThrow(/expected bool, got string/);
  });

  it("越界值 fail-fast", () => {
    expect(() => loadConfig({ reflect: { maxRounds: 9 } })).toThrow(/out of range: 9, allowed 1\.\.3/);
  });

  it("非法枚举 fail-fast", () => {
    expect(() => loadConfig({ memory: { transport: "direct" } })).toThrow(/invalid enum: "direct"/);
  });

  it("嵌套未知键报错带完整路径", () => {
    expect(() => loadConfig({ recall: { switches: { bogus: true } } })).toThrow(
      /unknown config key "recall\.switches\.bogus"/,
    );
  });

  it("库额度超过总预算 fail-fast", () => {
    expect(() => loadConfig({ budget: { totalTokens: 1000, memoryTokens: 1500 } })).toThrow(
      /budget\.memoryTokens/,
    );
  });

  it("YAML 子集解析布尔/嵌套标量", () => {
    const parsed = parseYaml("enabled: true\nstages:\n  prestep:\n    enabled: false\n");
    expect(parsed.enabled).toBe(true);
    expect(parsed.stages.prestep.enabled).toBe(false);
  });

  it("patch 覆盖 base，overlay 居中合并", () => {
    const cfg = loadConfig({ memory: { transport: "queue" } }, {
      base: { memory: { toolTimeoutMs: 1200 } },
      overlay: { write: { maxPerTurn: 5 } },
    });
    expect(cfg.memory.transport).toBe("queue");
    expect(cfg.memory.toolTimeoutMs).toBe(1200);
    expect(cfg.write.maxPerTurn).toBe(5);
  });
});

describe("D2 Standard Schema v1 同步校验契约", () => {
  it("Config 携带 ~standard：version/vendor/validate", () => {
    expect(Config["~standard"].version).toBe(1);
    expect(Config["~standard"].vendor).toBe("dsh");
    expect(typeof Config["~standard"].validate).toBe("function");
  });

  it("合法输入同步返回 {value}，无 then（不是 Promise），产物冻结", () => {
    const result = standardValidate({});
    expect("then" in result).toBe(false);
    expect(result.issues).toBeUndefined();
    expect(result.value).toBeDefined();
    expect(Object.isFrozen(result.value)).toBe(true);
  });

  it("非法键同步返回 {issues}，issue.path 为数组、带 message", () => {
    const result = standardValidate({ unknownKey: 1 });
    expect("then" in result).toBe(false);
    expect(result.value).toBeUndefined();
    expect(Array.isArray(result.issues)).toBe(true);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(Array.isArray(result.issues[0].path)).toBe(true);
    expect(typeof result.issues[0].message).toBe("string");
  });

  it("非对象输入归一后走 issues 收集", () => {
    const result = standardValidate(null);
    expect(result.issues).toBeDefined();
  });

  it("宿主契约直测：validate({}) 成功；非法键触发 issues（宿主据此抛 ValidationError）", () => {
    const ok = Config["~standard"].validate({});
    expect(ok.value).toBeDefined();
    const bad = Config["~standard"].validate({ recall: { switches: { bogus: true } } });
    expect(bad.issues).toBeDefined();
    expect(bad.issues[0].path).toEqual(["recall", "switches", "bogus"]);
  });
});
