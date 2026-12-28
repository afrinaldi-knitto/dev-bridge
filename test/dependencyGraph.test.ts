import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DependencyGraphAnalyzer } from "../src/server/core/dependencyGraph.js";

const dirs: string[] = [];
async function projectDir(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "db-dependency-graph-"));
  dirs.push(root);
  await mkdir(path.join(root, "src"), { recursive: true });
  return root;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("DependencyGraphAnalyzer", () => {
  it("resolves TS/JS imports, detects cycles, reports unresolved relative and external packages", async () => {
    const root = await projectDir();
    await writeFile(path.join(root, ".gitignore"), "ignored/\n", "utf8");
    await writeFile(path.join(root, "src", "a.ts"), [
      'import { b } from "./b.js";',
      'export { c } from "./c";',
      'void import("./d");',
      'require("left-pad/subpath");',
      'import "node:fs";',
      'import "./missing";',
      "export const value = b;",
    ].join("\n"), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), 'import "./a";\nexport const b = 1;\n', "utf8");
    await writeFile(path.join(root, "src", "c.ts"), "export const c = 1;\n", "utf8");
    await writeFile(path.join(root, "src", "d.ts"), "export const d = 1;\n", "utf8");
    await mkdir(path.join(root, "ignored"), { recursive: true });
    await writeFile(path.join(root, "ignored", "hidden.ts"), 'import "./src/a";\n', "utf8");

    const graph = await new DependencyGraphAnalyzer(root).analyze();
    expect(graph.fileCount).toBe(4);
    expect(graph.edgeCount).toBe(4);
    expect(graph.unresolvedRelativeImports).toContainEqual({ from: "src/a.ts", specifier: "./missing" });
    expect(graph.externalPackages).toContainEqual({ name: "left-pad", imports: 1 });
    expect(graph.cycles).toContainEqual(["src/a.ts", "src/b.ts"]);
    expect(graph.highFanIn[0]).toEqual({ path: "src/a.ts", count: 1 });
  });

  it("honors file and edge limits and reports truncation", async () => {
    const root = await projectDir();
    await writeFile(path.join(root, "src", "a.ts"), 'import "./b";\n', "utf8");
    await writeFile(path.join(root, "src", "b.ts"), 'import "./c";\n', "utf8");
    await writeFile(path.join(root, "src", "c.ts"), "export const c = 1;\n", "utf8");
    const graph = await new DependencyGraphAnalyzer(root).analyze({ maxFiles: 2, maxEdges: 1 });
    expect(graph.fileCount).toBe(2);
    expect(graph.truncated).toBe(true);
  });
});
