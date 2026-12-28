import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { relPosix, resolveSafeDetailed, ToolError } from "./pathGuard.js";

export interface SyntaxIssue {
  line: number;
  col: number;
  message: string;
}

export interface TsDiagnostic {
  file: string;
  line: number;
  col: number;
  code: string;
  message: string;
  severity: "error" | "warning";
}

export interface TsDiagnosticsResult {
  available: boolean;
  ok: boolean;
  configPath: string | null;
  diagnostics: TsDiagnostic[];
  total: number;
  truncated: boolean;
  durationMs: number;
  note?: string;
}

export interface SymbolLocation {
  path: string;
  line: number;
  col: number;
  kind?: string;
  isWriteAccess?: boolean;
  preview: string;
}

export interface FindSymbolResult {
  available: boolean;
  target: { path: string; line: number; col: number; symbol: string | null };
  definitions: SymbolLocation[];
  references: SymbolLocation[];
  referencingFiles: string[];
  testFiles: string[];
  totalReferences: number;
  truncated: boolean;
  note?: string;
}

const TS_JS_EXT = /\.(?:[cm]?[jt]sx?)$/i;

function scriptKindOf(filePath: string): ts.ScriptKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parseTsSyntax(fileName: string, content: string, lineOffset = 0, scriptKind?: ts.ScriptKind): SyntaxIssue[] {
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, scriptKind ?? scriptKindOf(fileName));
  const diags = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
  const out: SyntaxIssue[] = [];
  for (const d of diags.slice(0, 10)) {
    const start = d.start ?? 0;
    const lc = sf.getLineAndCharacterOfPosition(start);
    out.push({
      line: lc.line + 1 + lineOffset,
      col: lc.character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, " "),
    });
  }
  return out;
}

/**
 * Validasi sintaks instan in-process (<10 ms, nol proses spawn) untuk TS/JS, JSON, dan <script> inline HTML.
 * Dipakai langsung di respons write_file / str_replace agar typo sintaks langsung terlihat di turn yang sama.
 */
export function checkQuickSyntax(relPath: string, content: string): SyntaxIssue[] {
  if (content.length > 500_000) return [];
  const ext = path.extname(relPath).toLowerCase();
  if (TS_JS_EXT.test(relPath)) {
    return parseTsSyntax(relPath, content);
  }
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return [];
    } catch (e) {
      const msg = (e as Error).message || "JSON tidak valid";
      const posMatch = msg.match(/position\s+(\d+)/i);
      const lineMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
      if (lineMatch) {
        return [{ line: Number(lineMatch[1]), col: Number(lineMatch[2]), message: msg }];
      }
      if (posMatch) {
        const pos = Math.min(content.length, Math.max(0, Number(posMatch[1])));
        const before = content.slice(0, pos).split("\n");
        return [{ line: before.length, col: (before[before.length - 1]?.length ?? 0) + 1, message: msg }];
      }
      return [{ line: 1, col: 1, message: msg }];
    }
  }
  if (ext === ".html" || ext === ".htm") {
    const issues: SyntaxIssue[] = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null && issues.length < 10) {
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      if (/\bsrc\s*=/i.test(attrs)) continue;
      const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
      const mime = typeMatch?.[1]?.toLowerCase() ?? "";
      if (mime && !/(javascript|ecmascript|module)/i.test(mime)) continue;
      if (!body.trim()) continue;
      const tagEndOffset = m.index + m[0].indexOf(">") + 1;
      const lineOffset = content.slice(0, tagEndOffset).split("\n").length - 1;
      const found = parseTsSyntax(`${relPath}#script.js`, body, lineOffset, ts.ScriptKind.JS);
      for (const f of found) {
        if (issues.length < 10) issues.push(f);
      }
    }
    return issues;
  }
  return [];
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function linePreview(content: string, lineZeroBased: number): string {
  const lines = content.split(/\r?\n/);
  return (lines[lineZeroBased] ?? "").trim().slice(0, 180);
}

/**
 * TypeScript Language Service in-process yang hangat (lazy-init per project).
 * Mempercepat typecheck inkremental (sub-detik setelah inisialisasi awal) dan menyediakan
 * navigasi simbol semantik (find_definition + find_references) tanpa false positive grep.
 */
export class TsProjectService {
  private service: ts.LanguageService | null = null;
  private configPath: string | null = null;
  private compilerOptions: ts.CompilerOptions = {};
  private rootFileNames: string[] = [];
  private fileVersions = new Map<string, number>();
  private snapshotCache = new Map<string, { version: number; mtimeMs: number; snapshot: ts.IScriptSnapshot }>();
  private realPathCache = new Map<string, string>();
  private configChecked = false;
  private filesDirty = false;
  private projectDirty = true;

  constructor(root: string) {
    // Normalisasi 8.3 short path di Windows (FRONTE~1 -> Front End Knitto) agar cocok dengan resolveSafeDetailed.
    try { this.root = realpathSync(root); } catch { this.root = path.resolve(root); }
  }
  private root: string;

  private toRel(fileName: string): string {
    let real = this.realPathCache.get(fileName);
    if (!real) {
      try { real = realpathSync(fileName); } catch { real = path.resolve(fileName); }
      this.realPathCache.set(fileName, real);
    }
    return relPosix(this.root, real);
  }

  private discoverConfig(): { configPath: string; parsed: ts.ParsedCommandLine } | null {
    const candidates = ["tsconfig.json", "tsconfig.server.json", "tsconfig.app.json", "jsconfig.json"];
    for (const name of candidates) {
      const candidate = path.join(this.root, name);
      if (!existsSync(candidate)) continue;
      const parsed = this.parseConfig(candidate);
      if (!parsed) continue;
      if (parsed.fileNames.length > 0) return { configPath: candidate, parsed };
      // Solution-style tsconfig (files: [], references: [...]): cek referensi pertama yang berisi file.
      const refs = parsed.projectReferences ?? [];
      for (const ref of refs) {
        const refPath = ref.path.endsWith(".json") ? ref.path : path.join(ref.path, "tsconfig.json");
        if (!existsSync(refPath)) continue;
        const refParsed = this.parseConfig(refPath);
        if (refParsed && refParsed.fileNames.length > 0) return { configPath: refPath, parsed: refParsed };
      }
    }
    return null;
  }

  private parseConfig(cfgPath: string): ts.ParsedCommandLine | null {
    const read = ts.readConfigFile(cfgPath, ts.sys.readFile);
    if (read.error || !read.config) return null;
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(cfgPath), undefined, cfgPath);
    return parsed;
  }

  private ensureService(): ts.LanguageService | null {
    if (this.service) {
      if (this.filesDirty && this.configPath) {
        const reparsed = this.parseConfig(this.configPath);
        if (reparsed && reparsed.fileNames.length > 0) {
          this.rootFileNames = reparsed.fileNames;
          this.compilerOptions = { ...reparsed.options, noEmit: true };
        }
        this.filesDirty = false;
      }
      return this.service;
    }
    if (this.configChecked && !this.configPath) return null;
    this.configChecked = true;
    const found = this.discoverConfig();
    if (!found) {
      this.configPath = null;
      return null;
    }
    this.configPath = found.configPath;
    this.rootFileNames = found.parsed.fileNames;
    this.compilerOptions = { ...found.parsed.options, noEmit: true };
    for (const f of this.rootFileNames) {
      const k = normalizePathKey(f);
      if (!this.fileVersions.has(k)) this.fileVersions.set(k, 1);
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => this.rootFileNames,
      getScriptVersion: (fileName) => {
        const k = normalizePathKey(fileName);
        let v = this.fileVersions.get(k);
        if (v === undefined) {
          v = 1;
          this.fileVersions.set(k, v);
        }
        // Cek mtime agar edit dari luar/disk tetap terdeteksi meski event watcher belum datang.
        try {
          const st = statSync(fileName);
          const cached = this.snapshotCache.get(k);
          if (cached && cached.mtimeMs !== st.mtimeMs) {
            v = cached.version + 1;
            this.fileVersions.set(k, v);
            this.snapshotCache.delete(k);
          }
        } catch { /* file bisa sudah dihapus */ }
        return String(v);
      },
      getScriptSnapshot: (fileName) => {
        const k = normalizePathKey(fileName);
        let st;
        try {
          st = statSync(fileName);
        } catch {
          this.snapshotCache.delete(k);
          return undefined;
        }
        const v = this.fileVersions.get(k) ?? 1;
        const cached = this.snapshotCache.get(k);
        if (cached && cached.version === v && cached.mtimeMs === st.mtimeMs) return cached.snapshot;
        try {
          const text = readFileSync(fileName, "utf8");
          const snapshot = ts.ScriptSnapshot.fromString(text);
          this.snapshotCache.set(k, { version: v, mtimeMs: st.mtimeMs, snapshot });
          return snapshot;
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => this.root,
      getCompilationSettings: () => this.compilerOptions,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: (p) => {
        try { return realpathSync(p); } catch { return p; }
      },
    };

    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
    return this.service;
  }

  /** Tandai file berubah (dipanggil dari event file.changed agar LanguageService inkremental tetap segar). */
  invalidateFile(relPath: string): void {
    const abs = path.resolve(this.root, ...relPath.split("/"));
    const key = normalizePathKey(abs);
    if (/^(tsconfig|jsconfig).*\.json$/i.test(path.basename(relPath))) {
      this.dispose();
      return;
    }
    this.projectDirty = true;
    if (!this.service) return;
    const prev = this.fileVersions.get(key) ?? 1;
    this.fileVersions.set(key, prev + 1);
    this.snapshotCache.delete(key);
    const known = this.rootFileNames.some((f) => normalizePathKey(f) === key);
    if (!known && TS_JS_EXT.test(relPath)) this.filesDirty = true;
    if (known && !existsSync(abs)) this.filesDirty = true;
  }

  hasDirtyChanges(): boolean {
    return this.projectDirty;
  }

  isAvailable(): boolean {
    if (this.configPath) return true;
    if (this.configChecked) return false;
    return this.discoverConfig() !== null;
  }

  /** Jalankan typecheck inkremental in-process (read-only, tanpa spawn npm/shell). */
  getDiagnostics(filterFiles?: string[], maxDiagnostics = 50): TsDiagnosticsResult {
    const t0 = Date.now();
    const svc = this.ensureService();
    if (!svc) {
      return {
        available: false,
        ok: true,
        configPath: null,
        diagnostics: [],
        total: 0,
        truncated: false,
        durationMs: Date.now() - t0,
        note: "Tidak ditemukan tsconfig.json/jsconfig.json dengan file TS/JS pada project ini.",
      };
    }

    const program = svc.getProgram();
    if (!program) {
      return {
        available: false,
        ok: false,
        configPath: this.configPath ? relPosix(this.root, this.configPath) : null,
        diagnostics: [],
        total: 0,
        truncated: false,
        durationMs: Date.now() - t0,
        note: "Program TypeScript gagal dibangun.",
      };
    }

    const targets = filterFiles?.length
      ? this.rootFileNames.filter((f) => {
          const rel = this.toRel(f);
          return filterFiles.some((q) => rel === q || rel.endsWith(q) || rel.includes(q));
        })
      : this.rootFileNames;

    const all: TsDiagnostic[] = [];
    let total = 0;
    for (const fileName of targets) {
      const sf = program.getSourceFile(fileName);
      if (!sf || sf.isDeclarationFile) continue;
      const raw = [
        ...svc.getSyntacticDiagnostics(fileName),
        ...svc.getSemanticDiagnostics(fileName),
      ];
      for (const d of raw) {
        if (d.category !== ts.DiagnosticCategory.Error && d.category !== ts.DiagnosticCategory.Warning) continue;
        total++;
        if (all.length >= maxDiagnostics) continue;
        const pos = d.start ?? 0;
        const lc = sf.getLineAndCharacterOfPosition(pos);
        all.push({
          file: this.toRel(sf.fileName),
          line: lc.line + 1,
          col: lc.character + 1,
          code: `TS${d.code}`,
          message: ts.flattenDiagnosticMessageText(d.messageText, " "),
          severity: d.category === ts.DiagnosticCategory.Warning ? "warning" : "error",
        });
      }
    }

    if (!filterFiles?.length) this.projectDirty = false;
    const errorCount = all.filter((d) => d.severity === "error").length;
    return {
      available: true,
      ok: errorCount === 0 && total === 0,
      configPath: this.configPath ? this.toRel(this.configPath) : null,
      diagnostics: all,
      total,
      truncated: total > all.length,
      durationMs: Date.now() - t0,
    };
  }

  /** Navigasi simbol semantik (definisi + seluruh referensi asli tanpa false positive grep). */
  async findSymbol(opts: {
    relPath: string;
    denylist: string[];
    line?: number;
    col?: number;
    symbol?: string;
    action?: "definition" | "references" | "both";
    maxReferences?: number;
  }): Promise<FindSymbolResult> {
    if (!opts.symbol && (opts.line === undefined || opts.col === undefined)) {
      throw new ToolError("INVALID_ARGS", "Berikan `symbol` (nama simbol) atau pasangan `line` + `col` pada `path`.");
    }
    const { abs, realRoot } = await resolveSafeDetailed(this.root, opts.relPath, opts.denylist);
    const rel = relPosix(realRoot, abs);
    if (!TS_JS_EXT.test(rel)) {
      return {
        available: false,
        target: { path: rel, line: opts.line ?? 1, col: opts.col ?? 1, symbol: opts.symbol ?? null },
        definitions: [],
        references: [],
        referencingFiles: [],
        testFiles: [],
        totalReferences: 0,
        truncated: false,
        note: "find_symbol berbasis TypeScript Language Service hanya mendukung file TS/JS; gunakan search atau impact_analysis untuk bahasa lain.",
      };
    }

    const svc = this.ensureService();
    if (!svc) {
      return {
        available: false,
        target: { path: rel, line: opts.line ?? 1, col: opts.col ?? 1, symbol: opts.symbol ?? null },
        definitions: [],
        references: [],
        referencingFiles: [],
        testFiles: [],
        totalReferences: 0,
        truncated: false,
        note: "Project belum memiliki tsconfig.json/jsconfig.json; gunakan search atau impact_analysis.",
      };
    }

    // Pastikan file target ada di rootFileNames bila file baru dibuat setelah init.
    const key = normalizePathKey(abs);
    if (!this.rootFileNames.some((f) => normalizePathKey(f) === key)) {
      this.filesDirty = true;
      this.ensureService();
    }
    const program = svc.getProgram();
    const sf = program?.getSourceFile(abs)
      ?? program?.getSourceFiles().find((s) => normalizePathKey(s.fileName) === key || this.toRel(s.fileName) === rel);
    if (!sf) {
      throw new ToolError("NOT_FOUND", `File tidak termasuk dalam program TypeScript aktif: ${rel}`, {
        hint: "Periksa include di tsconfig.json atau gunakan search untuk file di luar tsconfig.",
      });
    }

    const fullText = sf.getFullText();
    let offset = -1;
    let resolvedSymbol: string | null = opts.symbol ?? null;

    if (opts.line !== undefined && opts.col !== undefined && !opts.symbol) {
      try {
        offset = sf.getPositionOfLineAndCharacter(Math.max(0, opts.line - 1), Math.max(0, opts.col - 1));
      } catch {
        throw new ToolError("INVALID_ARGS", `Posisi line=${opts.line} col=${opts.col} di luar rentang file ${rel}`);
      }
    } else if (opts.symbol) {
      // Cari node identifier AST yang tepat cocok dengan nama simbol (prioritaskan baris yg diminta, lalu deklarasi).
      let best: { pos: number; score: number } | null = null;
      const wantLine = opts.line !== undefined ? opts.line - 1 : null;
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && node.text === opts.symbol) {
          const pos = node.getStart(sf);
          const lc = sf.getLineAndCharacterOfPosition(pos);
          let score = 2;
          if (wantLine !== null && lc.line === wantLine) score += 100;
          const parent = node.parent;
          if (ts.isImportSpecifier(parent) || ts.isImportClause(parent)) {
            // Prioritaskan pemakaian nyata / deklarasi daripada import specifier agar go-to-definition tepat ke modul asal.
            score -= 1;
          } else if (
            (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)
              || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) || ts.isMethodDeclaration(parent)
              || ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent))
            && parent.name === node
          ) {
            score += 20;
          }
          if (!best || score > best.score) best = { pos, score };
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (!best) {
        throw new ToolError("NOT_FOUND", `Simbol '${opts.symbol}' tidak ditemukan sebagai identifier di ${rel}`, {
          hint: "Pastikan nama simbol persis seperti di kode, atau kirim line + col.",
        });
      }
      offset = (best as { pos: number; score: number }).pos;
    }

    const targetLc = sf.getLineAndCharacterOfPosition(offset);
    const action = opts.action ?? "both";
    const maxRefs = Math.max(1, Math.min(opts.maxReferences ?? 60, 200));

    const definitions: SymbolLocation[] = [];
    if (action === "definition" || action === "both") {
      const defInfo = svc.getDefinitionAndBoundSpan(sf.fileName, offset);
      for (const d of defInfo?.definitions ?? []) {
        const defSf = program?.getSourceFile(d.fileName);
        if (!defSf) continue;
        const lc = defSf.getLineAndCharacterOfPosition(d.textSpan.start);
        const defRel = this.toRel(defSf.fileName);
        definitions.push({
          path: defRel,
          line: lc.line + 1,
          col: lc.character + 1,
          kind: d.kind,
          preview: linePreview(defSf.getFullText(), lc.line),
        });
      }
    }

    const references: SymbolLocation[] = [];
    const referencingFilesSet = new Set<string>();
    let totalReferences = 0;
    if (action === "references" || action === "both") {
      const refGroups = svc.findReferences(sf.fileName, offset) ?? [];
      const seen = new Set<string>();
      for (const grp of refGroups) {
        for (const r of grp.references) {
          const refSf = program?.getSourceFile(r.fileName);
          if (!refSf) continue;
          const refRel = this.toRel(refSf.fileName);
          // Lewati referensi di luar root atau di dalam node_modules agar bebas noise.
          if (refRel.startsWith("..") || refRel.split("/").includes("node_modules")) continue;
          const lc = refSf.getLineAndCharacterOfPosition(r.textSpan.start);
          const dedupe = `${refRel}:${lc.line}:${lc.character}`;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          totalReferences++;
          referencingFilesSet.add(refRel);
          if (references.length < maxRefs) {
            references.push({
              path: refRel,
              line: lc.line + 1,
              col: lc.character + 1,
              isWriteAccess: !!r.isWriteAccess,
              preview: linePreview(refSf.getFullText(), lc.line),
            });
          }
        }
      }
    }

    // Jika simbol tidak dikirim (pakai line+col), ekstrak teks identifier pada offset.
    if (!resolvedSymbol) {
      const slice = fullText.slice(offset, offset + 80);
      const idMatch = slice.match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      resolvedSymbol = idMatch?.[0] ?? null;
    }

    const referencingFiles = [...referencingFilesSet].sort();
    const testFiles = referencingFiles.filter((f) => /(^|\/)(__tests__|tests?|test|spec)(\/|$)|\.(test|spec)\./.test(f));

    return {
      available: true,
      target: { path: rel, line: targetLc.line + 1, col: targetLc.character + 1, symbol: resolvedSymbol },
      definitions,
      references,
      referencingFiles,
      testFiles,
      totalReferences,
      truncated: totalReferences > references.length,
    };
  }

  dispose(): void {
    try { this.service?.dispose(); } catch { /* abaikan */ }
    this.service = null;
    this.configPath = null;
    this.rootFileNames = [];
    this.fileVersions.clear();
    this.snapshotCache.clear();
    this.realPathCache.clear();
    this.configChecked = false;
    this.filesDirty = false;
    this.projectDirty = true;
  }
}
