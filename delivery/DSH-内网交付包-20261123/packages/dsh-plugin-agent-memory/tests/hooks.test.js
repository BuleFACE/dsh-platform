import { describe, expect, it } from "vitest";
import { apply } from "../src/index.js";
import { makeCtx } from "./helpers.js";

function runApply(config) {
  const ctx = makeCtx();
  apply(ctx, config);
  return ctx.handlers;
}

describe("TC-01 / TC-14 / TC-20 两阶段独立开关", () => {
  it("全开：pre-step 与 turn-stopping 均注册", () => {
    const handlers = runApply({});
    expect(handlers["agent/pre-step"]).toHaveLength(1);
    expect(handlers["agent/turn-stopping"]).toHaveLength(1);
  });

  it("关 prestep：reflect 钩子正常注册，pre-step 未注册", () => {
    const handlers = runApply({ stages: { prestep: { enabled: false } } });
    expect(handlers["agent/pre-step"]).toBeUndefined();
    expect(handlers["agent/turn-stopping"]).toHaveLength(1);
  });

  it("关 reflect：prestep 钩子正常注册，turn-stopping 未注册", () => {
    const handlers = runApply({ stages: { reflect: { enabled: false } } });
    expect(handlers["agent/pre-step"]).toHaveLength(1);
    expect(handlers["agent/turn-stopping"]).toBeUndefined();
  });

  it("enabled=false：两钩子均不注册", () => {
    const handlers = runApply({ enabled: false });
    expect(handlers["agent/pre-step"]).toBeUndefined();
    expect(handlers["agent/turn-stopping"]).toBeUndefined();
  });

  it("阶段分区：关闭 prestep 不构造 reflect 段读取路径，反之亦然", () => {
    const prestepOnly = runApply({ stages: { reflect: { enabled: false } } });
    expect(prestepOnly["agent/turn-stopping"]).toBeUndefined();
    expect(prestepOnly["agent/pre-step"]).toHaveLength(1);

    const reflectOnly = runApply({ stages: { prestep: { enabled: false } } });
    expect(reflectOnly["agent/pre-step"]).toBeUndefined();
    expect(reflectOnly["agent/turn-stopping"]).toHaveLength(1);
  });
});
