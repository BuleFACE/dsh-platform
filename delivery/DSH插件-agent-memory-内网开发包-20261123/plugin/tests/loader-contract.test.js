import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Config, name as pluginExportName, inject } from "../src/index.js";
// 与宿主 `@deepseek-ai/dsh-plugin-manager` 同一 YAML 解析器（yaml@2.9.1），
// 复刻真实 loader 的解析行为；不做文本 grep。
// 注：原实现从开发机 _probe 探针快照里按相对路径 import，离开该目录即失效；
// 现改为声明 devDependency，独立开发环境可直接 npm install 后运行。
import { parseDocument } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));

/** 复刻宿主 cordis resolveConfig 片段（vendored cordis lib/index.js 956–962 行）。 */
function hostResolveConfig(config) {
  const result = Config["~standard"].validate(config);
  if ("then" in result) throw new TypeError("Async config validation is not supported");
  if (result.issues) throw new ValidationError(result.issues);
  return result.value;
}

class ValidationError extends Error {
  constructor(issues) {
    super(issues.map((i) => `${(i.path ?? []).join(".")}: ${i.message}`).join("; "));
    this.name = "ValidationError";
    this.issues = issues;
  }
}

function parsePatchEntry(text) {
  const doc = parseDocument(text);
  expect(doc.errors).toEqual([]);
  const rows = doc.toJS();
  return rows[0].insert[0];
}

describe("loader 契约（E 线真实 loader 验收回归）", () => {
  it("D1/D1.1：patch 经真实 YAML 解析，name 等于 package.json name（@ 为 YAML 保留字符，必须加引号）", () => {
    const patchText = readFileSync(join(pkgRoot, "cordis.patch.yml"), "utf8");
    const entry = parsePatchEntry(patchText);
    expect(entry.name).toBe(pkg.name);
    expect(entry.name).toBe("@dsh/dsh-plugin-agent-memory");
    // id 保留逻辑短名。
    expect(entry.id).toBe("dsh-plugin-agent-memory");
    expect(pluginExportName).toBe(pkg.name);
  });

  it("D8：inject 声明 systemPrompt 服务（否则 ctx.systemPrompt 不可达，兜底亦不可达）", () => {
    expect(inject).toContain("systemPrompt");
    expect(inject).toContain("llm");
    expect(inject).toContain("tools");
  });

  it("D2：Config 存在且带 Standard Schema v1；validate 同步返回 {value}", () => {
    expect(Config).toBeDefined();
    expect(Config["~standard"].version).toBe(1);
    expect(Config["~standard"].vendor).toBe("dsh");
    const value = hostResolveConfig({});
    expect(value).toBeDefined();
  });

  it("D2：非法键返回 issues，宿主据此抛 ValidationError（同步、无 Promise）", () => {
    expect(() => hostResolveConfig({ unknownKey: 1 })).toThrow(ValidationError);
    const result = Config["~standard"].validate({ unknownKey: 1 });
    expect("then" in result).toBe(false);
    expect(result.issues).toBeDefined();
    expect(result.issues[0].path).toEqual(["unknownKey"]);
  });

  it("D2：validate 不返回 Promise（宿主拒绝异步校验）", () => {
    const result = Config["~standard"].validate({});
    expect(typeof result.then).toBe("undefined");
    expect(Promise.resolve(result)).not.toBe(result);
  });
});
