import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { loadRegistry, renderTemplate, parseHeader } from "../src/shared/prompt-registry/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const realPromptsDir = join(pkgRoot, "prompts");

const V2_OUTPUT = {
  format: "json",
  schema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
};

function manifestEntry(overrides = {}) {
  return {
    id: "t",
    version: "v1",
    file: "t.md",
    required: ["a"],
    optional: [],
    output: V2_OUTPUT,
    ...overrides,
  };
}

describe("TC-03 / TC-19 提示词注册表加载期校验（Q1 manifest schema）", () => {
  it("三份 reflect 冻结模板全部加载成功", () => {
    const registry = loadRegistry({ dir: realPromptsDir });
    expect(registry.size).toBe(3);
    for (const id of ["reflect-extract", "reflect-judge", "reflect-revise"]) {
      expect(registry.has(id)).toBe(true);
    }
  });

  it("配置版本与 manifest 版本不一致即报错", () => {
    expect(() => loadRegistry({ dir: realPromptsDir, expectedVersion: "v1" })).toThrow(
      /version v2 != configured v1/,
    );
  });

  it("缺必填变量即报错，不静默填空", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-prompt-"));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ templates: [manifestEntry({ required: ["a", "b"] })] }),
    );
    writeFileSync(join(dir, "t.md"), "<!-- version: v1 -->\n只出现 {{a}}，缺 b。\n");
    expect(() => loadRegistry({ dir })).toThrow(/required variable "\{\{b\}\}"/);
  });

  it("正文出现未声明占位符即报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-prompt-"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ templates: [manifestEntry()] }));
    writeFileSync(join(dir, "t.md"), "<!-- version: v1 -->\n{{a}} 和 {{ghost}}\n");
    expect(() => loadRegistry({ dir })).toThrow(/placeholder "\{\{ghost\}\}"/);
  });

  it("文件头版本与 manifest 版本不一致即报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-prompt-"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ templates: [manifestEntry({ version: "v2" })] }));
    writeFileSync(join(dir, "t.md"), "<!-- version: v1 -->\n{{a}}\n");
    expect(() => loadRegistry({ dir })).toThrow(/header version v1 != manifest version v2/);
  });

  it("输出 schema 非法（缺 properties / format 非 json）加载期报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-prompt-"));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ templates: [manifestEntry({ output: { format: "text", schema: {} } })] }),
    );
    writeFileSync(join(dir, "t.md"), "<!-- version: v1 -->\n{{a}}\n");
    expect(() => loadRegistry({ dir })).toThrow(/output\.format must be "json"/);

    const dir2 = mkdtempSync(join(tmpdir(), "mem-prompt-"));
    writeFileSync(
      join(dir2, "manifest.json"),
      JSON.stringify({ templates: [manifestEntry({ output: { format: "json", schema: {} } })] }),
    );
    writeFileSync(join(dir2, "t.md"), "<!-- version: v1 -->\n{{a}}\n");
    expect(() => loadRegistry({ dir: dir2 })).toThrow(/output\.schema must be an object with properties/);
  });

  it("渲染：变量替换；缺必填变量抛错", () => {
    const template = {
      id: "t",
      required: ["a"],
      optional: ["scopeLabel"],
      body: "A={{a}}{{#if scopeLabel}} [{{scopeLabel}}]{{/if}}",
    };
    expect(renderTemplate(template, { a: "x" })).toBe("A=x");
    expect(renderTemplate(template, { a: "x", scopeLabel: "user" })).toBe("A=x [user]");
    expect(() => renderTemplate(template, {})).toThrow(/missing required variable/);
  });

  it("头部解析版本（变量清单以 manifest 为准）", () => {
    const header = parseHeader("<!-- version: v1\nrequired: a, b\noptional: c -->\n正文");
    expect(header.version).toBe("v1");
  });
});
