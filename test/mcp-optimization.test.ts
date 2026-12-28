import { describe, expect, it } from "vitest";
import { defaultProjectConfig } from "../src/server/config/defaults.js";
import { ProjectConfigSchema } from "../src/server/config/schema.js";
import { getMcpToolUsage, recordMcpToolUsage, summarizeCodeContext } from "../src/server/core/mcpOptimization.js";

describe("native MCP optimization primitives", () => {
  it("defaults to balanced tiered MCP tool mode and accepts full/compact modes", () => {
    expect(defaultProjectConfig().mcpToolMode).toBe("balanced");
    expect(ProjectConfigSchema.parse({ mcpToolMode: "full" }).mcpToolMode).toBe("full");
    expect(ProjectConfigSchema.parse({ mcpToolMode: "balanced" }).mcpToolMode).toBe("balanced");
    expect(ProjectConfigSchema.parse({ mcpToolMode: "compact" }).mcpToolMode).toBe("compact");
    expect(ProjectConfigSchema.safeParse({ mcpToolMode: "unknown" }).success).toBe(false);
  });

  it("summarizes TypeScript imports and declarations without returning function bodies", () => {
    const result = summarizeCodeContext({
      path: "sample.ts",
      content: 'import { readFile } from "node:fs";\nexport function greet(name: string): string { return "hello " + name; }\nexport const answer = 42;',
      symbol: "greet",
    });
    expect(result.symbolFound).toBe(true);
    expect(result.declarations).toHaveLength(1);
    expect((result.declarations as Array<{ signature: string }>)[0]!.signature).toContain("greet(name: string): string");
    expect((result.declarations as Array<{ signature: string }>)[0]!.signature).not.toContain("return");
    expect(result.imports).toEqual([{ module: "node:fs", names: ["readFile"] }]);
  });

  it("enforces the AST summary character budget", () => {
    const content = Array.from({ length: 80 }, (_, i) => `export function function${i}(value: string): string { return value; }`).join("\n");
    const result = summarizeCodeContext({ path: "large.ts", content, maxChars: 1000, maxDeclarations: 200 });
    expect(result.serializedChars).toBeLessThanOrEqual(1000);
    expect(result.truncated).toBe(true);
  });

  it("records byte usage as local payload telemetry, not provider token counts", () => {
    const projectId = "mcp-optimization-test-" + Math.random().toString(16).slice(2);
    recordMcpToolUsage(projectId, "read_file", { path: "a.ts" }, { content: "hello" });
    recordMcpToolUsage(projectId, "read_file", { path: "b.ts" }, { error: "denied" }, true);
    const usage = getMcpToolUsage(projectId);
    expect(usage.calls).toBe(2);
    expect(usage.errors).toBe(1);
    expect(usage.tools.read_file?.calls).toBe(2);
    expect(usage.tools.read_file?.outputBytes).toBeGreaterThan(0);
  });
});
