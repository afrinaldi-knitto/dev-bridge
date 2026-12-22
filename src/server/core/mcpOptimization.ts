import { Buffer } from "node:buffer";
import * as ts from "typescript";

export interface McpToolUsage {
  calls: number;
  errors: number;
  inputBytes: number;
  outputBytes: number;
  maxOutputBytes: number;
}

interface ProjectUsage {
  calls: number;
  errors: number;
  inputBytes: number;
  outputBytes: number;
  tools: Record<string, McpToolUsage>;
}

const usageByProject = new Map<string, ProjectUsage>();

export function recordMcpToolUsage(projectId: string, tool: string, input: unknown, output: unknown, failed = false): void {
  let state = usageByProject.get(projectId);
  if (!state) {
    state = { calls: 0, errors: 0, inputBytes: 0, outputBytes: 0, tools: {} };
    usageByProject.set(projectId, state);
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(input ?? {}) ?? "{}", "utf8");
  const outputBytes = Buffer.byteLength(JSON.stringify(output ?? null) ?? "null", "utf8");
  const metric = state.tools[tool] ??= { calls: 0, errors: 0, inputBytes: 0, outputBytes: 0, maxOutputBytes: 0 };
  metric.calls += 1;
  metric.errors += failed ? 1 : 0;
  metric.inputBytes += inputBytes;
  metric.outputBytes += outputBytes;
  metric.maxOutputBytes = Math.max(metric.maxOutputBytes, outputBytes);
  state.calls += 1;
  state.errors += failed ? 1 : 0;
  state.inputBytes += inputBytes;
  state.outputBytes += outputBytes;
}

export function getMcpToolUsage(projectId: string): ProjectUsage {
  const state = usageByProject.get(projectId);
  if (!state) return { calls: 0, errors: 0, inputBytes: 0, outputBytes: 0, tools: {} };
  return {
    ...state,
    tools: Object.fromEntries(Object.entries(state.tools).sort((a, b) => b[1].outputBytes - a[1].outputBytes)),
  };
}

export interface CodeContextOptions {
  path: string;
  content: string;
  symbol?: string;
  maxDeclarations?: number;
  maxChars?: number;
}

/** Parse TS/JS with the project's already-installed TypeScript compiler; emit signatures, not function bodies. */
export function summarizeCodeContext(opts: CodeContextOptions): Record<string, unknown> {
  const ext = opts.path.toLowerCase().split(".").pop() ?? "";
  const scriptKind = ext === "tsx" ? ts.ScriptKind.TSX
    : ext === "jsx" ? ts.ScriptKind.JSX
    : ext === "js" || ext === "mjs" || ext === "cjs" ? ts.ScriptKind.JS
    : ts.ScriptKind.TS;
  const source = ts.createSourceFile(opts.path, opts.content, ts.ScriptTarget.Latest, true, scriptKind);
  const maxDeclarations = Math.max(1, Math.min(opts.maxDeclarations ?? 80, 200));
  const maxChars = Math.max(1000, Math.min(opts.maxChars ?? 12_000, 24_000));
  const imports: Array<{ module: string; names: string[] }> = [];
  const declarations: Array<Record<string, unknown>> = [];

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const module = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : "";
      const clause = statement.importClause;
      const names: string[] = [];
      if (clause?.name) names.push(clause.name.text);
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.push("* as " + clause.namedBindings.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        names.push(...clause.namedBindings.elements.map((e) => e.propertyName ? e.propertyName.text + " as " + e.name.text : e.name.text));
      }
      imports.push({ module, names: names.slice(0, 30) });
      continue;
    }

    let name: string | undefined;
    let kind = ts.SyntaxKind[statement.kind] ?? "Declaration";
    let signature = "";
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)
      || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      name = statement.name?.text;
      if (ts.isFunctionDeclaration(statement)) {
        signature = opts.content.slice(statement.getStart(source), statement.body?.getStart(source) ?? statement.end).trim();
      } else if (ts.isClassDeclaration(statement)) {
        const members = statement.members.slice(0, 40).map((member) => {
          const memberName = member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isNumericLiteral(member.name))
            ? member.name.text : "[computed]";
          const memberKind = ts.SyntaxKind[member.kind] ?? "Member";
          if (ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member)) {
            return memberKind + " " + memberName + opts.content.slice(member.getStart(source), member.body?.getStart(source) ?? member.end).trim().slice(member.name ? member.name.getStart(source) - member.getStart(source) : 0, 400);
          }
          return memberKind + " " + memberName;
        });
        signature = members.join("; ");
      } else {
        signature = opts.content.slice(statement.getStart(source), Math.min(statement.end, statement.getStart(source) + 700)).trim();
      }
    } else if (ts.isVariableStatement(statement)) {
      kind = "VariableStatement";
      const vars = statement.declarationList.declarations.map((d) => d.name.getText(source)).slice(0, 30);
      name = vars.join(", ");
      signature = vars.join(", ");
    } else {
      continue;
    }

    const exported = !!ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (opts.symbol && name !== opts.symbol) continue;
    declarations.push({ name: name ?? "(anonymous)", kind, exported, signature: signature.slice(0, 900) });
    if (declarations.length >= maxDeclarations) break;
  }

  const parseDiagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  let truncated = declarations.length >= maxDeclarations;
  let rendered = JSON.stringify({ imports, declarations });
  while (rendered.length > maxChars && declarations.length > 1) {
    declarations.pop();
    truncated = true;
    rendered = JSON.stringify({ imports, declarations });
  }
  if (rendered.length > maxChars && declarations.length === 1) {
    const declaration = declarations[0]!;
    const signature = String(declaration.signature ?? "");
    declaration.signature = signature.slice(0, Math.max(0, signature.length - (rendered.length - maxChars) - 32));
    truncated = true;
    rendered = JSON.stringify({ imports, declarations });
  }
  while (rendered.length > maxChars && imports.length > 0) {
    imports.pop();
    truncated = true;
    rendered = JSON.stringify({ imports, declarations });
  }
  return {
    path: opts.path,
    language: scriptKind === ts.ScriptKind.JS || scriptKind === ts.ScriptKind.JSX ? "javascript" : "typescript",
    completeParse: parseDiagnostics.length === 0,
    parseDiagnostics: parseDiagnostics.slice(0, 10).map((d) => ({
      message: ts.flattenDiagnosticMessageText(d.messageText, " "),
      start: d.start ?? null,
    })),
    symbol: opts.symbol ?? null,
    symbolFound: opts.symbol ? declarations.length > 0 : null,
    imports,
    declarations,
    declarationCount: declarations.length,
    truncated,
    serializedChars: rendered.length,
    note: "Ringkasan AST berisi import dan deklarasi/signature, bukan body fungsi. Jika file input terpotong, symbolFound tidak dapat dipakai untuk menyimpulkan simbol tidak ada.",
  };
}
