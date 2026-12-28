import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_DENYLIST, DEFAULT_LIMITS, defaultProjectConfig } from "../src/server/config/defaults.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { FileService } from "../src/server/core/fileService.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";
import { TaskRunner } from "../src/server/core/taskRunner.js";
import { checkQuickSyntax, TsProjectService } from "../src/server/core/tsIntelligence.js";
import { runVerifyLevel } from "../src/server/core/verify.js";
import { startDevBridge } from "../src/server/index.js";
import { SERVER_INSTRUCTIONS } from "../src/server/mcp/buildServer.js";
import { EventBus } from "../src/server/util/eventBus.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSrc = path.join(here, "fixtures", "ts-sample");

describe("7 metode critical kecepatan & presisi", () => {
  it("1) str_replace mendukung multi-edit atomik, menolak overlap tanpa merusak file, dan memberi nearestLines saat NO_MATCH", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-multiedit-"));
    try {
      const files = new FileService(root, {
        limits: { ...DEFAULT_LIMITS },
        denylist: DEFAULT_DENYLIST,
        checkpoints: new CheckpointStore(root),
        bus: new EventBus(),
        autoCheckpoint: false,
      });
      const initial = [
        "import { a } from './a';",
        "export const judul = 'lama';",
        "export function hitung(x: number) {",
        "  return x + 1;",
        "}",
      ].join("\n") + "\n";
      await writeFile(path.join(root, "app.ts"), initial, "utf8");

      const r0 = await files.read("app.ts");
      const res = await files.strReplaceBatch(
        "app.ts",
        [
          { old_str: "import { a } from './a';", new_str: "import { a, b } from './a';" },
          { old_str: "export const judul = 'lama';", new_str: "export const judul = 'baru';" },
          { old_str: "return x + 1;", new_str: "return x + 2;" },
        ],
        r0.version,
      );
      expect(res.editsApplied).toBe(3);
      expect(res.syntaxErrors).toBeUndefined();
      const updated = await readFile(path.join(root, "app.ts"), "utf8");
      expect(updated).toContain("import { a, b } from './a';");
      expect(updated).toContain("export const judul = 'baru';");
      expect(updated).toContain("return x + 2;");

      // All-or-nothing: jika edit #1 gagal NO_MATCH, edit #0 TIDAK boleh tertulis dan nearestLines disertakan.
      const err: any = await files.strReplaceBatch("app.ts", [
        { old_str: "export const judul = 'baru';", new_str: "export const judul = 'batal';" },
        { old_str: "return x + 999;", new_str: "return x + 1000;" },
      ]).catch((e) => e);
      expect(err.code).toBe("NO_MATCH");
      expect(err.extra.editIndex).toBe(1);
      expect(Array.isArray(err.extra.nearestLines)).toBe(true);
      expect(err.extra.nearestLines.some((h: any) => h.line === 4 && h.text.includes("return x + 2;"))).toBe(true);
      // File tetap utuh (tidak setengah berubah).
      expect(await readFile(path.join(root, "app.ts"), "utf8")).toContain("export const judul = 'baru';");

      // Overlap antar edit ditolak sebelum menulis.
      await expect(files.strReplaceBatch("app.ts", [
        { old_str: "export function hitung(x: number) {\n  return x + 2;", new_str: "x" },
        { old_str: "return x + 2;\n}", new_str: "y" },
      ])).rejects.toMatchObject({ code: "AMBIGUOUS_MATCH" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("3) read_files batch + opsi line_numbers pada read_file mengembalikan nomor baris akurat dan toleran error per file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-readbatch-"));
    try {
      const files = new FileService(root, {
        limits: { ...DEFAULT_LIMITS },
        denylist: DEFAULT_DENYLIST,
        checkpoints: new CheckpointStore(root),
        bus: new EventBus(),
        autoCheckpoint: false,
      });
      await writeFile(path.join(root, "a.ts"), "line1\nline2\nline3\nline4\n", "utf8");
      await writeFile(path.join(root, "b.ts"), "alpha\nbeta\n", "utf8");
      await writeFile(path.join(root, ".env"), "SECRET=1\n", "utf8");

      const single = await files.read("a.ts", 2, 3, "agent", undefined, undefined, { lineNumbers: true });
      expect(single.startLine).toBe(2);
      expect(single.endLine).toBe(3);
      expect(single.content).toBe("2| line2\n3| line3");

      const batch = await files.readMany([
        { path: "a.ts", start_line: 2, end_line: 3 },
        { path: "b.ts" },
        { path: ".env" },
        { path: "tidak-ada.ts" },
      ]);
      expect(batch.files).toHaveLength(4);
      expect(batch.files[0]).toMatchObject({ ok: true, path: "a.ts", content: "2| line2\n3| line3" });
      expect(batch.files[1]).toMatchObject({ ok: true, path: "b.ts", content: "1| alpha\n2| beta\n3| " });
      expect(batch.files[2]).toMatchObject({ ok: false, path: ".env", error: "DENIED_PATH" });
      expect(batch.files[3]).toMatchObject({ ok: false, path: "tidak-ada.ts", error: "NOT_FOUND" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("4) validasi sintaks instan (TS/JS, JSON, HTML inline script) muncul langsung di respons write_file/str_replace", async () => {
    expect(checkQuickSyntax("ok.ts", "export const n: number = 1;\n")).toEqual([]);
    expect(checkQuickSyntax("bad.ts", "export const n = (\n").length).toBeGreaterThan(0);
    expect(checkQuickSyntax("bad.json", '{"a": 1,}').length).toBeGreaterThan(0);
    expect(checkQuickSyntax("ok.html", "<html><body><script>const x = 1;</script></body></html>")).toEqual([]);
    const htmlErrs = checkQuickSyntax("bad.html", "<html>\n<body>\n<script>\nconst x = ;\n</script>\n</body></html>");
    expect(htmlErrs.length).toBeGreaterThan(0);
    expect(htmlErrs[0]!.line).toBeGreaterThanOrEqual(4);

    const root = await mkdtemp(path.join(tmpdir(), "devbridge-syntax-"));
    try {
      const files = new FileService(root, {
        limits: { ...DEFAULT_LIMITS },
        denylist: DEFAULT_DENYLIST,
        checkpoints: new CheckpointStore(root),
        bus: new EventBus(),
        autoCheckpoint: false,
      });
      const w = await files.write("broken.ts", "export function f( { return 1; }\n");
      expect(w.syntaxErrors && w.syntaxErrors.length).toBeGreaterThan(0);
      const fix = await files.strReplace("broken.ts", "export function f( { return 1; }", "export function f() { return 1; }");
      expect(fix.syntaxErrors).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("5) SERVER_INSTRUCTIONS ringkas (<2500 char) namun tetap mempertahankan seluruh aturan inti", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(2500);
    expect(SERVER_INSTRUCTIONS).toContain("INTEGRITAS LAPORAN");
    expect(SERVER_INSTRUCTIONS).toContain("Ponytail");
    expect(SERVER_INSTRUCTIONS).toContain("ui-design");
    expect(SERVER_INSTRUCTIONS).toContain("inspect_ui_layout");
    expect(SERVER_INSTRUCTIONS).toContain("find_symbol");
    expect(SERVER_INSTRUCTIONS).toContain("read_files");
  });

  it("6 & 7) TsProjectService: warm incremental diagnostics, autoVerify fallback aman, dan find_symbol semantik tanpa false positive grep", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-tsintel-"));
    await cp(fixtureSrc, root, { recursive: true });
    // Tambah caller lintas-file yang benar-benar mengimpor greet() dari src/index.ts,
    // plus file noise yang mengandung komentar & variabel lokal bernama "greet" TIDAK terkait.
    await writeFile(
      path.join(root, "src", "caller.ts"),
      `import { greet } from "./index.js";\nexport const haloCaller = greet("dunia");\n`,
      "utf8",
    );
    await writeFile(
      path.join(root, "src", "unrelated.ts"),
      `// komentar menyebut greet\nexport function demo() {\n  const greet = "bukan fungsi index";\n  return greet + " greet";\n}\n`,
      "utf8",
    );
    const tsSvc = new TsProjectService(root);
    try {
      // 6a. Incremental diagnostics menangkap 2 error tipe asli di fixture ts-sample.
      const d1 = tsSvc.getDiagnostics();
      expect(d1.available).toBe(true);
      expect(d1.ok).toBe(false);
      expect(d1.total).toBeGreaterThanOrEqual(2);
      expect(d1.diagnostics.some((d) => d.file === "src/index.ts" && d.code === "TS2322")).toBe(true);

      // 7. Semantic find_symbol dari src/caller.ts menemukan definisi asli di src/index.ts & referensi di src/index.ts + src/caller.ts,
      //    dan TIDAK mencampur komentar/variabel lokal di src/unrelated.ts!
      const sym = await tsSvc.findSymbol({ relPath: "src/caller.ts", denylist: DEFAULT_DENYLIST, symbol: "greet" });
      expect(sym.available).toBe(true);
      expect(sym.definitions.some((d) => d.path === "src/index.ts" && d.line === 2)).toBe(true);
      expect(sym.referencingFiles).toContain("src/index.ts");
      expect(sym.referencingFiles).toContain("src/caller.ts");
      expect(sym.referencingFiles).not.toContain("src/unrelated.ts");

      // 6b. Setelah file diperbaiki + diinvalidasi, warm diagnostics langsung hijau (ok=true).
      await writeFile(
        path.join(root, "src", "index.ts"),
        `export function greet(name: string): string { return \`Halo, \${name}!\`; }\nexport const answer: number = 42;\nexport const message = greet("42");\n`,
        "utf8",
      );
      tsSvc.invalidateFile("src/index.ts");
      const d2 = tsSvc.getDiagnostics();
      expect(d2.ok).toBe(true);
      expect(d2.total).toBe(0);

      // 6c. autoVerify fallback: meski `npm run typecheck` kena blocked-risk di mode auto,
      //     in-process TS diagnostics tetap berjalan aman dan melaporkan ok=true!
      const cfg = defaultProjectConfig();
      cfg.tasks = { typecheck: { cmd: "npm", args: ["run", "typecheck"] } };
      const runner = new TaskRunner(root, cfg.tasks, new EventBus());
      const vAuto = await runVerifyLevel({ tasks: runner, config: cfg, tsDiagnostics: () => tsSvc.getDiagnostics() }, "quick", 30_000, { mode: "auto" });
      expect(vAuto.configured).toBe(true);
      expect(vAuto.ok).toBe(true);
      expect(vAuto.steps[0]?.label).toBe("tsc (in-process)");
    } finally {
      tsSvc.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("2) MCP e2e mode default balanced: hanya ~24 tool inti terekspos, tool jarang deferred, serta read_files/find_symbol/str_replace edits[]/get_diagnostics jalan end-to-end", async () => {
    const fakeHome = await mkdtemp(path.join(tmpdir(), "devbridge-bal-home-"));
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-bal-root-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    let started: Awaited<ReturnType<typeof startDevBridge>> | null = null;
    try {
      await cp(fixtureSrc, root, { recursive: true });
      started = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
      started.ctx.executionMode = "autonomous-safe";
      started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));

      const rpc = async (method: string, params: unknown) => {
        const r = await fetch(`http://127.0.0.1:${started!.port}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${started!.ctx.token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }),
        });
        const j = (await r.json()) as any;
        return j.result;
      };
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await rpc("tools/call", { name, arguments: args });
        return JSON.parse(res.content[0].text);
      };

      // Mode default balanced: hanya core tools + discovery terekspos (<30 tool vs ~67 di full).
      const listed = await rpc("tools/list", {});
      const names: string[] = listed.tools.map((t: any) => t.name);
      expect(names.length).toBeLessThanOrEqual(28);
      for (const core of ["get_project_info", "read_file", "read_files", "str_replace", "write_file", "find_symbol", "get_diagnostics", "inspect_ui_layout", "discover_tools", "invoke_tool"]) {
        expect(names).toContain(core);
      }
      // Tool jarang tidak membanjiri tools/list, tetapi tersedia via discover_tools + invoke_tool.
      expect(names).not.toContain("begin_binary_upload");
      expect(names).not.toContain("git_worktree_create");
      const disc = await call("discover_tools", { query: "binary" });
      expect(disc.mode).toBe("balanced");
      expect(disc.tools.some((t: any) => t.name === "begin_binary_upload")).toBe(true);

      // Batch read_files
      const batch = await call("read_files", { files: [{ path: "src/index.ts" }, { path: "src/util.ts" }] });
      expect(batch.files).toHaveLength(2);
      expect(batch.files[0].content).toContain("1| ");

      // Semantic find_symbol pada src/index.ts menemukan definisi greet di baris 2 dan 2 referensi di src/index.ts.
      const sym = await call("find_symbol", { path: "src/index.ts", symbol: "greet" });
      expect(sym.available).toBe(true);
      expect(sym.definitions[0].path).toBe("src/index.ts");
      expect(sym.definitions[0].line).toBe(2);
      expect(sym.totalReferences).toBeGreaterThanOrEqual(2);

      // Warm get_diagnostics menangkap error awal, lalu multi-edit str_replace memperbaikinya dalam 1 turn!
      const diagBefore = await call("get_diagnostics", {});
      expect(diagBefore.available).toBe(true);
      expect(diagBefore.ok).toBe(false);

      const editRes = await call("str_replace", {
        path: "src/index.ts",
        expected_version: batch.files[0].version,
        edits: [
          { old_str: 'export const answer: number = "empat puluh dua";', new_str: "export const answer: number = 42;" },
          { old_str: "export const message = greet(42);", new_str: 'export const message = greet("42");' },
        ],
      });
      expect(editRes.editsApplied).toBe(2);
      expect(editRes.syntaxErrors).toBeUndefined();

      const diagAfter = await call("get_diagnostics", {});
      expect(diagAfter.ok).toBe(true);
      expect(diagAfter.total).toBe(0);
    } finally {
      await (started as any)?.closeForUpdate?.();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      await rm(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
