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

const files = ["src", "config", "prompts"].flatMap((d) => walk(join(pkgRoot, d)));

describe("TC-13 凭据与地址纪律：零明文密钥、零内网地址、零硬编码端口", () => {
  const patterns = [
    { pattern: /https?:\/\//, label: "硬编码 URL" },
    { pattern: /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/, label: "内网 IPv4" },
    { pattern: /\b(?:apiKey|api_key|secret|password)\s*[:=]\s*["'][^"']{6,}["']/, label: "明文密钥" },
    { pattern: /\bport\s*[:=]\s*\d{2,5}\b/, label: "硬编码端口" },
  ];

  for (const { pattern, label } of patterns) {
    it(`不存在 ${label}`, () => {
      const hits = files.filter((file) => pattern.test(readFileSync(file, "utf8")));
      expect(hits).toEqual([]);
    });
  }
});
