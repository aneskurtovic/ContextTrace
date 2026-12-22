import { describe, expect, it } from "vitest";
import { formatActivity, formatBytes, formatPercent, formatTokens, projectName, shortId } from "./format";

describe("desktop formatting", () => {
  it("keeps dashboard numbers compact", () => {
    expect(formatTokens(982)).toBe("982");
    expect(formatTokens(12_345)).toBe("12.3k");
    expect(formatTokens(345_000)).toBe("345k");
    expect(formatPercent(0.734)).toBe("73%");
  });

  it("describes activity by age and tolerates unusable dates", () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    const now = ago(0);
    const old = ago(30);
    expect(formatActivity(now.toISOString())).toBe(now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    expect(formatActivity(ago(1).toISOString())).toBe("Yesterday");
    expect(formatActivity(ago(3).toISOString())).toBe("3 days ago");
    expect(formatActivity(old.toISOString())).toBe(old.toLocaleDateString([], { month: "short", day: "numeric" }));
    expect(formatActivity("not a date")).toBe("Unknown");
    expect(formatActivity(null)).toBe("Unknown");
  });

  it("makes paths and identifiers scannable", () => {
    expect(projectName("C:\\work\\ContextTrace")).toBe("ContextTrace");
    expect(projectName("/work/context-trace/")).toBe("context-trace");
    expect(shortId("1234567890abcdef")).toBe("12345678");
    expect(formatBytes(1_572_864)).toBe("1.5 MB");
  });
});
