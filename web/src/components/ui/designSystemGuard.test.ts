import { describe, expect, it } from "vitest";

// Load non-test source files via Vite glob so this guardrail needs zero @types/node.
const componentSources = import.meta.glob(
  ["../*/*.tsx", "../*/*.ts", "!../ui/**", "!**/*.test.*"],
  { query: "?raw", import: "default", eager: true }
) as Record<string, string>;

const appSource = import.meta.glob("../../App.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("Design system guardrails (Wave 3)", () => {
  const entries = [...Object.entries(componentSources), ...Object.entries(appSource)];

  const rules: Array<{ name: string; pattern: RegExp }> = [
    { name: "raw <select> element", pattern: /<select\b/ },
    { name: "raw <details> element", pattern: /<details\b/ },
    { name: "raw <input> element", pattern: /<input\b/ },
    { name: "raw <textarea> element", pattern: /<textarea\b/ },
    { name: "retired hw-shimmer-bar class", pattern: /\bhw-shimmer-bar\b/ },
    { name: "retired IconSparkles usage", pattern: /\bIconSparkles\b/ },
    { name: "ad-hoc animate-pulse loader", pattern: /\banimate-pulse\b/ },
    { name: "ad-hoc animate-spin loader", pattern: /\banimate-spin\b/ },
  ];

  it("scans feature components and App.tsx", () => {
    expect(entries.length).toBeGreaterThan(20);
  });

  it("enforces zero raw native form controls and retired AI-slop patterns in feature code", () => {
    const violations: string[] = [];
    for (const [path, content] of entries) {
      for (const rule of rules) {
        if (rule.pattern.test(content)) {
          violations.push(`${path}: contains ${rule.name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
