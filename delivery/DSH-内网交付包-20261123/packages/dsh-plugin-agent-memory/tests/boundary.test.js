import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

const SOURCE_DIRS = ["src", "config", "prompts"].map((d) => join(pkgRoot, d));
const ALL_FILES = SOURCE_DIRS.flatMap((dir) => walk(dir));

describe("TC-05 / TC-23 无 mem0 直连痕迹", () => {
  const forbidden = [
    { pattern: /\bmem0\b/i, label: "mem0 SDK/字样" },
    { pattern: /\/v3\/memories/, label: "mem0 端点" },
    { pattern: /user_id=/, label: "user_id 拼接" },
    { pattern: /agent_id=/, label: "agent_id 拼接" },
  ];

  for (const { pattern, label } of forbidden) {
    it(`源码/配置/提示词中不存在 ${label}`, () => {
      const hits = ALL_FILES.filter((file) => pattern.test(readFileSync(file, "utf8")));
      expect(hits).toEqual([]);
    });
  }
});

describe("TC-24 import 边界：两阶段互不引用", () => {
  const preFiles = walk(join(pkgRoot, "src", "stages", "prestep"));
  const reflFiles = walk(join(pkgRoot, "src", "stages", "reflect"));

  function importsOf(file) {
    const text = readFileSync(file, "utf8");
    const specs = [];
    for (const m of text.matchAll(/from\s+["']([^"']+)["']/g)) specs.push(m[1]);
    return specs;
  }

  it("prestep 不引用 reflect 阶段", () => {
    for (const file of preFiles) {
      for (const spec of importsOf(file)) {
        expect(spec).not.toContain("reflect");
      }
    }
  });

  it("reflect 不引用 prestep 阶段", () => {
    for (const file of reflFiles) {
      for (const spec of importsOf(file)) {
        expect(spec).not.toContain("prestep");
      }
    }
  });

  it("阶段目录之间无同级互相引用", () => {
    for (const file of [...preFiles, ...reflFiles]) {
      for (const spec of importsOf(file)) {
        expect(spec).not.toMatch(/stages\/(prestep|reflect)\//);
      }
    }
  });
});

describe("TC-05 阶段模块不出现 Space 标识拼接字段", () => {
  it("阶段源码不包含禁用标识字段名", () => {
    const stageFiles = [
      ...walk(join(pkgRoot, "src", "stages", "prestep")),
      ...walk(join(pkgRoot, "src", "stages", "reflect")),
    ];
    const stageForbidden = [/memoryBodyId/, /spaceRef/, /user_id/, /agent_id/];
    const violations = [];
    for (const file of stageFiles) {
      const text = readFileSync(file, "utf8");
      for (const pattern of stageForbidden) {
        if (pattern.test(text)) violations.push(`${file}: ${pattern.source}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
