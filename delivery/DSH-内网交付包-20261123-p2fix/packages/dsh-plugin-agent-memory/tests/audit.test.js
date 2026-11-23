import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAudit, hashText, truncateText, maskSecrets } from "../src/shared/audit/index.js";

describe("TC-17 审计记录与脱敏", () => {
  it("决策记录按 session 分片落 JSONL，字段齐全", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-audit-"));
    const audit = createAudit({ auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics"), sessionId: "s-1" });
    audit.record({
      stage: "prestep",
      event: "recall",
      queryHash: hashText("原始问题正文"),
      candidatesIn: 3,
      kept: 2,
      dropped: 1,
    });
    const line = readFileSync(join(dir, "audit", "s-1.jsonl"), "utf8").trim();
    const rec = JSON.parse(line);
    expect(rec.sessionId).toBe("s-1");
    expect(rec.stage).toBe("prestep");
    expect(rec.candidatesIn).toBe(3);
    expect(rec.kept).toBe(2);
    expect(rec.degrade).toBeNull();
  });

  it("query 只记哈希，不落正文；凭据与内网地址被掩码", () => {
    expect(hashText("原始问题正文")).toMatch(/^[a-f0-9]{16}$/);
    expect(maskSecrets("apiKey: abc12345XYZ")).toContain("[REDACTED]");
    expect(maskSecrets("gateway at 192.168.1.10:8080")).toContain("[REDACTED]");
    expect(maskSecrets("token=ghp_abcdef")).toContain("[REDACTED]");
  });

  it("候选正文截断 500 字", () => {
    const out = truncateText("字".repeat(600));
    expect(out.length).toBeLessThanOrEqual(501);
    expect(out.endsWith("…")).toBe(true);
  });

  it("指标样本落 metrics 分片", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-audit-"));
    const audit = createAudit({ auditPath: join(dir, "audit"), metricsPath: join(dir, "metrics"), sessionId: "s-2" });
    audit.metric("hit_rate", 1, { reason: "test" });
    const line = readFileSync(join(dir, "metrics", "s-2.jsonl"), "utf8").trim();
    expect(JSON.parse(line).name).toBe("hit_rate");
  });
});
