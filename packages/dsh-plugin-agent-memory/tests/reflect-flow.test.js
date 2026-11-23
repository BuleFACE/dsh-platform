import { describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { apply } from "../src/index.js";
import { makeCtx, makeAgent, abortSignal } from "./helpers.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXTRACT_JSON = JSON.stringify({
  candidates: [{ content: "用户偏好清单化输出", category: "fact", confidence: 0.9, entities: ["用户"] }],
});
const JUDGE_JSON = JSON.stringify({
  scores: { relevance: 1, generality: 1, ownership: 1, concision: 1, evidence: 1 },
  total: 1,
  reasons: "证据充分、归属明确",
});

function basePatch(dir) {
  return {
    configDir: dir,
    scopeCarrier: { path: "scope.json" },
    prompts: { dir: join(pkgRoot, "prompts"), version: "" },
    observability: { auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics") },
    write: { queuePath: join(dir, "queue") },
  };
}

describe("reflect 端到端：抽取 → 自评收敛 → 写入", () => {
  it("达标候选经裁判收敛后 committed，审计落盘", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-reflect-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    const llmCalls = [];
    const prepareInputs = [];
    ctx.llm.prepareCall = async (input) => {
      prepareInputs.push(input);
      return {
        config: {},
        stream: async function* () {
          llmCalls.push(llmCalls.length);
          yield { type: "text-delta", text: llmCalls.length === 1 ? EXTRACT_JSON : JUDGE_JSON };
        },
      };
    };
    const toolCalls = [];
    ctx.tools.execute = async (input) => {
      toolCalls.push(input);
      return { isError: false, value: { id: "mem-9", action: "added" } };
    };
    const agent = makeAgent({
      route: { provider: "test-provider", model: "test-model" },
      session: {
        deriveMessages: () => [
          { role: "user", text: "怎么写周报" },
          { role: "assistant", text: "按项目进展、风险、下周计划三段写。" },
        ],
      },
    });

    apply(ctx, basePatch(dir));

    const handler = ctx.handlers["agent/turn-stopping"][0];
    await handler({ agent, turn: 1, step: 1, signal: abortSignal() });

    expect(llmCalls.length).toBe(2);
    const remembers = toolCalls.filter((c) => c.name === "mnemon_remember");
    expect(remembers).toHaveLength(1);
    expect(remembers[0].arguments.content).toContain("清单化");
    // D5：reflect 配置留空时回落主路由，provider/model 不得为 undefined。
    expect(prepareInputs[0].provider).toBe("test-provider");
    expect(prepareInputs[0].model).toBe("test-model");

    const auditText = readFileSync(join(dir, "audit", `${agent.id}.jsonl`), "utf8");
    expect(auditText).toContain("committed");
  });

  it("裁判不收敛的候选落 draft，不写入 Space", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-reflect-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    const llmCalls = [];
    const lowJudge = JSON.stringify({
      scores: { relevance: 0.2, generality: 0.2, ownership: 0.2, concision: 0.2, evidence: 0.2 },
      total: 0.2,
      reasons: "证据不足",
    });
    ctx.llm.prepareCall = async () => ({
      config: {},
      stream: async function* () {
        llmCalls.push(llmCalls.length);
        yield { type: "text-delta", text: llmCalls.length === 1 ? EXTRACT_JSON : lowJudge };
      },
    });
    const toolCalls = [];
    ctx.tools.execute = async (input) => {
      toolCalls.push(input);
      return { isError: false, value: { id: "mem-x" } };
    };
    const agent = makeAgent({
      route: { provider: "test-provider", model: "test-model" },
      session: {
        deriveMessages: () => [
          { role: "user", text: "随便聊聊" },
          { role: "assistant", text: "回复内容。" },
        ],
      },
    });

    apply(ctx, basePatch(dir));

    const handler = ctx.handlers["agent/turn-stopping"][0];
    await handler({ agent, turn: 1, step: 1, signal: abortSignal() });

    const remembers = toolCalls.filter((c) => c.name === "mnemon_remember");
    expect(remembers).toHaveLength(0);
    const auditText = readFileSync(join(dir, "audit", `${agent.id}.jsonl`), "utf8");
    expect(auditText).toContain("draft");
  });

  it("D5：取不到主路由时降级跳过 reflect 并记 route_unavailable，不向 adapter 传 undefined", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-reflect-"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ scopes: [{ level: "user", userId: "u1" }] }));

    const ctx = makeCtx();
    const prepareInputs = [];
    ctx.llm.prepareCall = async (input) => {
      prepareInputs.push(input);
      return { config: {}, stream: async function* () {} };
    };
    const toolCalls = [];
    ctx.tools.execute = async (input) => {
      toolCalls.push(input);
      return { isError: false, value: [] };
    };
    // agent 与 payload 均不带任何路由配置。
    const agent = makeAgent({
      session: {
        deriveMessages: () => [
          { role: "user", text: "随便聊聊" },
          { role: "assistant", text: "回复内容。" },
        ],
      },
    });

    apply(ctx, basePatch(dir));

    const handler = ctx.handlers["agent/turn-stopping"][0];
    await handler({ agent, turn: 1, step: 1, signal: abortSignal() });

    expect(prepareInputs).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);
    const auditText = readFileSync(join(dir, "audit", `${agent.id}.jsonl`), "utf8");
    expect(auditText).toContain("route_unavailable");
  });
});
