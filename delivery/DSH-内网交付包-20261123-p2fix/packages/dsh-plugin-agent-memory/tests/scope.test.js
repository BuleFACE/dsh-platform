import { describe, expect, it } from "vitest";
import { parseScopeCarrier } from "../src/shared/types.js";

describe("TC-10 scope 载体校验（§8.1）", () => {
  it("v1 载体解析四级层级", () => {
    const carrier = parseScopeCarrier({
      sessionId: "s-9f2c",
      actor: { kind: "user", id: "u-1024" },
      scopes: [
        { level: "platform" },
        { level: "user", userId: "u-1024" },
        { level: "project", projectId: "p-07" },
        { level: "assistant", assistantId: "a-21", projectId: "p-07" },
      ],
      carrierVersion: 1,
    });
    expect(carrier.scopes).toHaveLength(4);
    expect(carrier.sessionId).toBe("s-9f2c");
  });

  it("v2 层级 spaceRef 原样透传，不做派生", () => {
    const carrier = parseScopeCarrier({
      scopes: [{ level: "user", userId: "u1", spaceRef: "space-abc" }],
      carrierVersion: 2,
    });
    expect(carrier.scopes[0].spaceRef).toBe("space-abc");
  });

  it("非法层级条目跳过；全部非法按 CARRIER_INVALID 抛出", () => {
    const ok = parseScopeCarrier({ scopes: [{ level: "bogus" }, { level: "platform" }] });
    expect(ok.scopes).toHaveLength(1);
    expect(() => parseScopeCarrier({ scopes: [] })).toThrow(/carrier invalid/);
    expect(() => parseScopeCarrier(null)).toThrow(/carrier invalid/);
    try {
      parseScopeCarrier({ scopes: [] });
    } catch (err) {
      expect(err.code).toBe("CARRIER_INVALID");
    }
  });

  it("结构非法（非对象）抛出带码错误", () => {
    expect(() => parseScopeCarrier("not-an-object")).toThrow(/carrier invalid/);
  });
});
