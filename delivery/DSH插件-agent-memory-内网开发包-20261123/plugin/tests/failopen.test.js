import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { apply } from "../src/index.js";
import { makeCtx, makeAgent, makeTmpDir, abortSignal } from "./helpers.js";

function patchFor(tmp) {
  return {
    configDir: tmp,
    observability: { auditPath: join(tmp, "audit"), metricsPath: join(tmp, "metrics") },
    write: { queuePath: join(tmp, "queue") },
  };
}

async function invokePrestep(ctx, payload) {
  const handler = ctx.handlers["agent/pre-step"][0];
  return handler(payload, async () => ({ kind: "enter", messages: ["passthrough"] }));
}

describe("TC-21 prestep 任意内部异常均 fail-open，不中止 turn", () => {
  it("无 query 时放行，不抛异常", async () => {
    const ctx = makeCtx();
    apply(ctx, patchFor(makeTmpDir()));
    const decision = await invokePrestep(ctx, {
      agent: makeAgent(),
      messages: [],
      turn: 1,
      step: 1,
      signal: abortSignal(),
    });
    expect(decision).toEqual({ kind: "enter", messages: ["passthrough"] });
  });

  it("检索通路抛异常时本轮无上下文放行，主决策不被中止", async () => {
    const tmp = makeTmpDir();
    writeFileSync(join(tmp, "scope.json"), JSON.stringify({ scopes: [{ level: "platform" }] }));
    const ctx = makeCtx();
    ctx.tools.execute = async () => {
      throw new Error("boom: memory port exploded");
    };
    apply(ctx, patchFor(tmp));

    const decision = await invokePrestep(ctx, {
      agent: makeAgent(),
      messages: [{ role: "user", source: { kind: "user" }, text: "帮我查一下之前的部署记录" }],
      turn: 1,
      step: 1,
      signal: abortSignal(),
    });
    expect(decision).toEqual({ kind: "enter", messages: ["passthrough"] });
  });

  it("scope 载体缺失时降级放行，不抛异常", async () => {
    const ctx = makeCtx();
    apply(ctx, patchFor(makeTmpDir()));
    const decision = await invokePrestep(ctx, {
      agent: makeAgent(),
      messages: [{ role: "user", source: { kind: "user" }, text: "你好" }],
      turn: 1,
      step: 1,
      signal: abortSignal(),
    });
    expect(decision.kind).toBe("enter");
  });
});
