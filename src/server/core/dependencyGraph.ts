import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";
import ignorePkg from "ignore";
import * as ts from "typescript";

const ignore: any = (ignorePkg as any)?.default ?? (ignorePkg as any);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set([".git", ".devbridge", "node_modules", "dist", "build", "coverage", "vendor", ".next", ".turbo"]);
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

export interface DependencyGraphOptions {
  maxFiles?: number;
  maxEdges?: number;
}

export interface DependencyGraphResult {
  root: string;
  fileCount: number;
  edgeCount: number;
  unresolvedCount: number;
  externalPackageCount: number;
  cycles: string[][];
  highFanIn: Array<{ path: string; count: number }>;
  highFanOut: Array<{ path: string; count: number }>;
  externalPackages: Array<{ name: string; imports: number }>;
  unresolvedRelativeImports: Array<{ from: string; specifier: string }>;
  truncated: boolean;
  skippedLargeFiles: number;
}

interface InternalEdge {
  from: string;
  to: string;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function packageName(specifier: string): string {
  if (specifier.startsWith("@")) return specifier.split("/").slice(0, 2).join("/");
  return specifier.split("/")[0] ?? specifier;
}

function scriptKind(filePath: string): ts.ScriptKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export class DependencyGraphAnalyzer {
  constructor(readonly root: string) {}

  async analyze(options: DependencyGraphOptions = {}): Promise<DependencyGraphResult> {
    const root = path.resolve(this.root);
    const maxFiles = Math.max(1, Math.min(options.maxFiles ?? 2000, 5000));
    const maxEdges = Math.max(1, Math.min(options.maxEdges ?? 10000, 50000));
    const ignored = ignore();
    try {
      ignored.add(await readFile(path.join(root, ".gitignore"), "utf8"));
    } catch {
      // Project tanpa .gitignore tetap dianalisis dengan daftar direktori bawaan.
    }

    const files: string[] = [];
    let truncated = false;
    let skippedLargeFiles = 0;
    const walk = async (directory: string): Promise<void> => {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files.length >= maxFiles) {
          truncated = true;
          break;
        }
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute).split(path.sep).join("/");
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || ignored.ignores(`${relative}/`)) continue;
          await walk(absolute);
          continue;
        }
        if (!entry.isFile() || !SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        if (ignored.ignores(relative)) continue;
        try {
          const info = await stat(absolute);
          if (info.size > 2_000_000) {
            skippedLargeFiles += 1;
            continue;
          }
          files.push(relative);
        } catch {
          // File hilang/terkunci saat scan: abaikan tanpa menggagalkan seluruh graph.
        }
      }
    };
    await walk(root);

    const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
    let compilerOptions: ts.CompilerOptions = {
      allowJs: true,
      resolveJsonModule: true,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    };
    if (configPath) {
      const config = ts.readConfigFile(configPath, ts.sys.readFile);
      if (!config.error) {
        compilerOptions = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath)).options;
      }
    }

    const fileSet = new Set(files);
    const edges: InternalEdge[] = [];
    const unresolvedRelativeImports: Array<{ from: string; specifier: string }> = [];
    const externalCounts = new Map<string, number>();
    const addSpecifier = (from: string, specifier: string) => {
      if (!specifier || BUILTINS.has(specifier)) return;
      const resolved = ts.resolveModuleName(specifier, path.join(root, from), compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved && isWithin(root, path.resolve(resolved))) {
        const target = path.relative(root, path.resolve(resolved)).split(path.sep).join("/");
        if (fileSet.has(target)) {
          if (edges.length < maxEdges) edges.push({ from, to: target });
          else truncated = true;
        } else if (specifier.startsWith(".")) {
          unresolvedRelativeImports.push({ from, specifier });
        }
        return;
      }
      if (specifier.startsWith(".")) {
        unresolvedRelativeImports.push({ from, specifier });
        return;
      }
      const name = packageName(specifier);
      if (name) externalCounts.set(name, (externalCounts.get(name) ?? 0) + 1);
    };

    for (const relative of files) {
      let content: string;
      try {
        content = await readFile(path.join(root, relative), "utf8");
      } catch {
        continue;
      }
      const source = ts.createSourceFile(relative, content, ts.ScriptTarget.Latest, true, scriptKind(relative));
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          addSpecifier(relative, node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          addSpecifier(relative, node.moduleSpecifier.text);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
          addSpecifier(relative, node.moduleReference.expression.text);
        } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword) addSpecifier(relative, node.arguments[0].text);
          else if (ts.isIdentifier(node.expression) && node.expression.text === "require") addSpecifier(relative, node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    const incoming = new Map<string, number>();
    const outgoing = new Map<string, number>();
    const adjacency = new Map<string, string[]>();
    for (const file of files) adjacency.set(file, []);
    for (const edge of edges) {
      outgoing.set(edge.from, (outgoing.get(edge.from) ?? 0) + 1);
      incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
      adjacency.get(edge.from)?.push(edge.to);
    }

    const cycles: string[][] = [];
    const indices = new Map<string, number>();
    const lowLinks = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    let nextIndex = 0;
    const connect = (node: string) => {
      indices.set(node, nextIndex);
      lowLinks.set(node, nextIndex);
      nextIndex += 1;
      stack.push(node);
      onStack.add(node);
      for (const target of adjacency.get(node) ?? []) {
        if (!indices.has(target)) {
          connect(target);
          lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(target)!));
        } else if (onStack.has(target)) {
          lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(target)!));
        }
      }
      if (lowLinks.get(node) === indices.get(node)) {
        const component: string[] = [];
        let current = "";
        do {
          current = stack.pop()!;
          onStack.delete(current);
          component.push(current);
        } while (current !== node);
        if (component.length > 1 || (adjacency.get(node) ?? []).includes(node)) cycles.push(component.sort());
      }
    };
    for (const file of files) if (!indices.has(file)) connect(file);

    const top = (counts: Map<string, number>) => [...counts.entries()]
      .map(([file, count]) => ({ path: file, count }))
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
      .slice(0, 25);
    const externalPackages = [...externalCounts.entries()]
      .map(([name, imports]) => ({ name, imports }))
      .sort((a, b) => b.imports - a.imports || a.name.localeCompare(b.name))
      .slice(0, 100);

    return {
      root,
      fileCount: files.length,
      edgeCount: edges.length,
      unresolvedCount: unresolvedRelativeImports.length,
      externalPackageCount: externalCounts.size,
      cycles: cycles.slice(0, 100),
      highFanIn: top(incoming),
      highFanOut: top(outgoing),
      externalPackages,
      unresolvedRelativeImports: unresolvedRelativeImports.slice(0, 100),
      truncated: truncated || cycles.length > 100 || unresolvedRelativeImports.length > 100,
      skippedLargeFiles,
    };
  }
}
