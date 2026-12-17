import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { refreshProjectTasks, registerTask, unregisterTask, type Ctx } from "../context.js";
import { ToolError } from "../core/pathGuard.js";
import { detectPackageManager, gitDiff, gitDiffStat, gitInfo, gitStatus } from "../core/projectInfo.js";
import { textResult, toErrorPayload } from "./errors.js";

type Handler = () => Promise<unknown>;

/**
 * Label aktivitas manusiawi dari tool call — INI yang membuat panel Tasks UI
 * terlihat hidup tanpa agent harus ingat melapor setiap langkah.
 * Tool berisik (polling/chunk) tetap memperbarui bar status, hanya tidak
 * membanjiri riwayat (history=false).
 */
export function deriveActivityLabel(tool: string, a: Record<string, any>): { label: string; history: boolean } {
  const p = (v: unknown) => (typeof v === "string" && v ? v : "");
  switch (tool) {
    case "get_project_context": return { label: "Memuat konteks seluruh project", history: true };
    case "get_project_info": return { label: "Memuat info project", history: true };
    case "list_files": return { label: `Melihat struktur project${p(a.path) && a.path !== "." ? " di " + a.path : ""}`, history: true };
    case "read_file": return { label: `Membaca ${p(a.path)}`, history: true };
    case "read_binary_file": return { label: `Mengambil ${p(a.path)}${a.offset ? " (offset " + a.offset + ")" : ""}`, history: true };
    case "get_file_info": return { label: `Memeriksa ${p(a.path)}`, history: false };
    case "search": return { label: `Mencari "${p(a.query)}"`, history: true };
    case "write_file": return { label: `Menulis ${p(a.path)}`, history: true };
    case "str_replace": return { label: `Mengedit ${p(a.path)}`, history: true };
    case "write_binary_file": return { label: `Menyimpan aset ${p(a.path)}`, history: true };
    case "begin_binary_upload": return { label: `Menyiapkan upload ${p(a.path)}`, history: true };
    case "append_binary_chunk": return { label: `Mengunggah chunk aset…`, history: false };
    case "commit_binary_upload": return { label: `Menyimpan aset ${p(a.path)}`, history: true };
    case "abort_binary_upload": return { label: `Membatalkan upload aset`, history: false };
    case "get_binary_upload_status": return { label: `Memeriksa progres upload`, history: false };
    case "make_dir": return { label: `Membuat folder ${p(a.path)}`, history: true };
    case "move_path": return { label: `Memindahkan ${p(a.from)} → ${p(a.to)}`, history: true };
    case "delete_path": return { label: `Menghapus ${p(a.path)}${a.permanent ? " (permanen)" : ""}`, history: true };
    case "git_checkpoint": return { label: `Membuat checkpoint project`, history: true };
    case "git_restore": return { label: `Memulihkan checkpoint ${p(a.checkpoint_id)}`, history: true };
    case "git_status": return { label: `Memeriksa status git`, history: false };
    case "git_diff": return { label: `Melihat perubahan (git diff)`, history: true };
    case "run_task": {
      const t = p(a.task);
      const phase = /render|build/i.test(t) ? "Merender / membangun" : /test|typecheck|lint/i.test(t) ? "Menguji" : "Menjalankan tugas";
      return { label: `${phase}: ${t}`, history: true };
    }
    case "cancel_task": return { label: `Membatalkan tugas`, history: true };
    case "get_task_output": return { label: `Memeriksa output tugas ${p(a.task) ?? ""}`.trim(), history: false };
    case "run_command": return { label: `Menjalankan ${p(a.cmd)} ${(a.args ?? []).join(" ")}`.trim(), history: true };
    case "run_shell": return { label: `Shell: ${p(a.command).slice(0, 80)}`, history: true };
    case "register_task": return { label: `Mendaftarkan tugas ${p(a.name)}`, history: true };
    case "unregister_task": return { label: `Menghapus tugas ${p(a.name)}`, history: true };
    case "get_diagnostics": return { label: `Membaca diagnostics terakhir`, history: false };
    case "get_activity_log": return { label: `Melihat riwayat aktivitas`, history: false };
    case "list_tasks": return { label: `Melihat daftar tugas yang tersedia`, history: false };
    default: return { label: `Mengerjakan ${tool}`, history: true };
  }
}

async function wrap(ctx: Ctx, tool: string, argsSummary: Record<string, unknown>, detail: string, fn: Handler) {
  const t0 = Date.now();
  const summary = JSON.stringify(argsSummary).slice(0, 400);
  // Status live untuk UI — diatur server, BUKAN kewajiban agent melaporkan tiap langkah.
  // set_agent_status dikecualikan: label eksplisitnya tidak boleh ditimpa turunan otomatis.
  if (tool !== "set_agent_status") {
    const d = deriveActivityLabel(tool, argsSummary);
    ctx.agentStatus.setActivity(d.label, tool, "mcp", { history: d.history });
  }
  try {
    await ctx.policy.check(tool, `${tool}: ${detail}`);
    const result = await fn();
    ctx.activity.record({ source: "mcp", tool, argsSummary: summary, ok: true, durationMs: Date.now() - t0 });
    return textResult(result);
  } catch (e) {
    const payload = toErrorPayload(e);
    ctx.activity.record({ source: "mcp", tool, argsSummary: summary, ok: false, durationMs: Date.now() - t0, error: String(payload.error ?? "INTERNAL") });
    return textResult(payload, true);
  }
}

async function readJsonSafe(file: string): Promise<any | null> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Ringkasan tsconfig yang relevan untuk agent (bukan seluruh file bila besar). */
function tsconfigSummary(raw: any): Record<string, unknown> {
  if (!raw) return { present: true, note: "tsconfig.json ada tetapi tidak bisa di-parse sebagai JSON murni (mungkin berisi komentar)" };
  const c = raw.compilerOptions ?? {};
  const pick: Record<string, unknown> = {};
  for (const k of ["target", "module", "moduleResolution", "strict", "outDir", "rootDir", "baseUrl", "jsx", "lib"]) {
    if (c[k] !== undefined) pick[k] = c[k];
  }
  return { present: true, compilerOptions: pick, include: raw.include, files: raw.files, extends: raw.extends };
}

/** Daftar file yang berubah menurut git (porcelain), dipangkas agar hemat token. */
async function changedFiles(root: string, cap = 100): Promise<{ files: string[]; truncated: boolean }> {
  const out: string[] = [];
  await new Promise<void>((resolve) => {
    execFile("git", ["status", "--porcelain=v1"], { cwd: root, maxBuffer: 1_000_000 }, (_err, stdout) => {
      for (const line of String(stdout).split("\n")) {
        if (!line.trim()) continue;
        out.push(line.slice(3).trim());
        if (out.length > cap) break;
      }
      resolve();
    });
  });
  return { files: out.slice(0, cap), truncated: out.length > cap };
}

async function readmeExcerpt(root: string, maxChars = 600): Promise<string | null> {
  for (const name of ["README.md", "readme.md"]) {
    try {
      const raw = await readFile(path.join(root, name), "utf8");
      return raw.slice(0, maxChars).replace(/\s+/g, " ").trim();
    } catch { /* coba nama berikutnya */ }
  }
  return null;
}

/** Handler run_command/run_shell: eksekusi langsung tanpa allowlist (policy/killswitch tetap berlaku). */
async function adhocTool(ctx: Ctx, tool: "run_command" | "run_shell", spec: { cmd?: string; args?: string[]; shellCommand?: string; timeoutMs?: number }, argsSummary: Record<string, unknown>, waitSeconds: number) {
  const t0 = Date.now();
  const d = deriveActivityLabel(tool, argsSummary);
  ctx.agentStatus.setActivity(d.label, tool, "mcp");
  try {
    await ctx.policy.check(tool, `${tool}: ${d.label}`);
    const result = await ctx.tasks.runAdHoc(spec, waitSeconds);
    ctx.activity.record({ source: "mcp", tool, argsSummary: JSON.stringify(argsSummary).slice(0, 300), ok: true, durationMs: Date.now() - t0 });
    return textResult(result);
  } catch (e) {
    const payload = toErrorPayload(e);
    ctx.activity.record({ source: "mcp", tool, argsSummary: JSON.stringify(argsSummary).slice(0, 300), ok: false, durationMs: Date.now() - t0, error: String(payload.error ?? "INTERNAL") });
    return textResult(payload, true);
  }
}

function reg(server: McpServer, name: string, cfg: Record<string, unknown>, handler: (args: any) => Promise<unknown>) {
  // registerTool ada di SDK >=1.17; cast any agar tahan perubahan kecil antar versi.
  (server as any).registerTool(name, cfg, handler);
}

export function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "devbridge", version: "0.1.0" });

  reg(server, "get_project_info", {
    title: "Info project",
    description: "Panggilan pertama yang direkomendasikan. Satu panggilan memberi konteks utuh: daftar file (flat, dipangkas), package manager, scripts, dependencies, ringkasan tsconfig, entry points, tasks allowlist, dan file yang berubah di git — cukup untuk langsung bekerja tanpa bolak-balik list_files.",
    inputSchema: { max_files: z.number().int().min(0).max(2000).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_project_info", a, "info", async () => {
    await refreshProjectTasks(ctx); // pemilik bisa saja baru mengedit devbridge.config.json
    const pkg = (await readJsonSafe(path.join(ctx.root, "package.json"))) ?? {};
    const tsRaw = await readJsonSafe(path.join(ctx.root, "tsconfig.json"));
    let hasTsconfig = false;
    try { await stat(path.join(ctx.root, "tsconfig.json")); hasTsconfig = true; } catch { /* tidak ada */ }
    const maxFiles = a.max_files ?? 300;
    const all = maxFiles > 0 ? await ctx.files.listFlat("", 12) : [];
    const changed = await changedFiles(ctx.root);
    const entryPoints: string[] = [];
    for (const cand of ["src/index.ts", "src/index.tsx", "index.ts", "src/main.ts", "src/main.tsx", "main.ts"]) {
      if (all.includes(cand)) entryPoints.push(cand);
    }
    if (pkg.main) entryPoints.push(String(pkg.main));
    return {
      root: ctx.root,
      name: pkg.name ?? path.basename(ctx.root),
      description: pkg.description ?? null,
      packageManager: await detectPackageManager(ctx.root),
      scripts: pkg.scripts ?? {},
      dependencies: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})],
      main: pkg.main ?? null,
      entryPoints,
      files: all.slice(0, maxFiles),
      fileCount: all.length,
      filesTruncated: all.length > maxFiles,
      tasks: ctx.tasks.listTasks(),
      tsconfig: hasTsconfig ? tsconfigSummary(tsRaw) : null,
      git: { ...(await gitInfo(ctx.root)), changedFiles: changed.files, changedTruncated: changed.truncated },
      autoCheckpoint: ctx.config.autoCheckpoint ?? false,
    };
  }));

  reg(server, "get_project_context", {
    title: "Konteks project (satu panggilan)",
    description: "Ringkasan konteks SELURUH project dalam satu teks kompak: struktur file, scripts & dependencies, konfigurasi tsconfig, tasks, status git, dan cuplikan README. Gunakan ini sebagai panggilan pertama agar bisa langsung mengedit dengan percaya diri tanpa rangkaian list_files/read_file. Dibatasi ~12000 karakter; gunakan list_files/search/read_file untuk detail file tertentu.",
    inputSchema: { max_files: z.number().int().min(0).max(2000).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_project_context", a, "context", async () => {
    await refreshProjectTasks(ctx);
    const pkg = (await readJsonSafe(path.join(ctx.root, "package.json"))) ?? {};
    const tsRaw = await readJsonSafe(path.join(ctx.root, "tsconfig.json"));
    const maxFiles = a.max_files ?? 500;
    const all = await ctx.files.listFlat("", 12);
    const changed = await changedFiles(ctx.root, 50);
    const lines: string[] = [
      `# ${pkg.name ?? path.basename(ctx.root)} — ${ctx.root}`,
      pkg.description ? `Deskripsi: ${pkg.description}` : "",
      `Package manager: ${await detectPackageManager(ctx.root)} | File: ${all.length} (ditampilkan ${Math.min(all.length, maxFiles)})`,
      pkg.scripts && Object.keys(pkg.scripts).length ? `Scripts: ${Object.entries(pkg.scripts).map(([k, v]) => `${k}=${v}`).join("; ")}` : "",
      `Dependencies: ${[...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].join(", ") || "(tidak ada)"}`,
      `Tasks (allowlist): ${ctx.tasks.listTasks().map((t) => `${t.name} [${t.cmd} ${t.args.join(" ")}]`).join("; ")}`,
      tsRaw ? `tsconfig: ${JSON.stringify(tsconfigSummary(tsRaw))}` : "tsconfig: (tidak ada)",
      `Git berubah: ${changed.files.join(", ") || "(bersih)"}`,
      "Status UI: panggil set_agent_status sekali per fase (label ringkas untuk manusia + phase, mis. creating/rendering/testing) agar pemilik mesin melihat apa yang sedang kamu kerjakan di panel Tasks; aktivitas per-file diturunkan server otomatis.",
      "Eksekusi bebas: LANGSUNG jalankan perintah dengan run_command/run_shell — jangan meminta/menunggu nama task dari pengguna dan jangan berhenti hanya karena allowlist kosong. run_task/register_task hanya untuk perintah bernama yang dipakai berulang.",
      "File:",
      ...all.slice(0, maxFiles).map((f) => `- ${f}`),
    ];
    const readme = await readmeExcerpt(ctx.root);
    if (readme) lines.push(`README (cuplikan): ${readme}`);
    let text = lines.filter(Boolean).join("\n");
    if (text.length > 12000) text = text.slice(0, 12000) + "\n[…dipangkas; gunakan list_files/search/read_file untuk detail]";
    return text;
  }));

  reg(server, "list_files", {
    title: "Daftar file",
    description: "Daftar file di bawah path. Default format compact: array string path datar (jauh lebih hemat token daripada pohon JSON). format=tree hanya bila benar-benar butuh struktur folder bersarang. Menghormati .gitignore dan denylist; node_modules/.git/.devbridge dilewati.",
    inputSchema: { path: z.string().optional(), depth: z.number().int().min(1).max(12).optional(), glob: z.string().optional(), format: z.enum(["compact", "tree"]).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "list_files", a, a.path ?? ".", async () => {
    if (a.format === "tree") return ctx.files.tree(a.path ?? "", a.depth ?? 3, a.glob);
    const { matchGlob } = await import("../core/pathGuard.js");
    let files = await ctx.files.listFlat(a.path ?? "", a.depth ?? 12);
    if (a.glob) files = files.filter((f) => matchGlob(a.glob, f));
    const CAP = 1000;
    return { path: a.path ?? ".", files: files.slice(0, CAP), count: files.length, truncated: files.length > CAP };
  }));

  reg(server, "read_file", {
    title: "Baca file",
    description: "Baca file teks lengkap atau rentang baris. Mengembalikan version=sha256 konten; selalu kirim version ini sebagai expected_version saat mengedit.",
    inputSchema: { path: z.string(), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional(), max_chars: z.number().int().min(1).max(262144).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "read_file", a, a.path, () => ctx.files.read(a.path, a.start_line, a.end_line, "agent", a.max_chars)));

  reg(server, "search", {
    title: "Cari teks",
    description: "Cari teks (atau regex bila regex=true) di seluruh project menggunakan ripgrep bila tersedia. Mengembalikan [{path,line,text}].",
    inputSchema: { query: z.string().min(1), path: z.string().optional(), glob: z.string().optional(), regex: z.boolean().optional(), max_results: z.number().int().min(1).max(500).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "search", a, a.query, () => ctx.files.search(a.query, { path: a.path, glob: a.glob, regex: a.regex, maxResults: a.max_results })));

  reg(server, "get_diagnostics", {
    title: "Diagnostics terakhir",
    description: "Diagnostics tsc dari run_task typecheck terakhir (cepat, tanpa menjalankan ulang). Kosong bila belum pernah run.",
    inputSchema: { files: z.array(z.string()).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_diagnostics", a, "cache", async () => {
    const all = ctx.tasks.lastDiagnostics;
    return a.files?.length ? all.filter((d) => a.files.some((f: string) => d.file.includes(f))) : all;
  }));

  reg(server, "git_status", {
    title: "Git status",
    description: "Status git ringkas (porcelain + branch).",
    inputSchema: { path: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "git_status", a, "status", () => gitStatus(ctx.root).then((s) => ({ status: s.slice(0, 4000), truncated: s.length > 4000 }))));

  reg(server, "git_diff", {
    title: "Git diff",
    description: "Diff terhadap HEAD (atau `against`). Selalu disertai ringkasan --stat; teks diff dipangkas maks 12000 karakter (field truncated + total bytes) agar tidak menghabiskan token pada perubahan besar — persempit dengan `path` untuk diff satu file penuh.",
    inputSchema: { path: z.string().optional(), against: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "git_diff", a, a.path ?? "all", async () => {
    const [d, stat] = await Promise.all([gitDiff(ctx.root, a.path, a.against), gitDiffStat(ctx.root, a.path, a.against)]);
    const CAP = 12000;
    return { stat: stat.slice(0, 2000), diff: d.slice(0, CAP), diffBytes: d.length, truncated: d.length > CAP };
  }));

  reg(server, "get_activity_log", {
    title: "Activity log",
    description: "Aksi terakhir yang tercatat (tool call agent/UI) agar tahu apa yang sudah dilakukan.",
    inputSchema: { limit: z.number().int().min(1).max(500).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_activity_log", a, "log", async () => ({ entries: ctx.activity.list(a.limit ?? 20) })));

  reg(server, "set_agent_status", {
    title: "Laporkan status pekerjaan",
    description: "Nyatakan apa yang sedang kamu kerjakan pada label status UI pemilik mesin di panel Tasks — mis. label='fitur login' phase='creating', label='video intro' phase='rendering', label='teks subtitle' phase='editing'. Panggil SEKALI di awal setiap fase (memahami/membuat fitur/memrender/menguji), BUKAN setiap tool call; label aktivitas per-file sudah diturunkan server otomatis. Label harus berupa ringkasan pekerjaan untuk manusia (bukan path mentah). Kosongkan label untuk membersihkan konteks.",
    inputSchema: {
      label: z.string().max(200),
      phase: z.enum(["working", "reading", "editing", "creating", "rendering", "testing", "uploading", "done", "blocked"]).optional(),
      detail: z.string().max(300).optional(),
    },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "set_agent_status", { label: a.label, phase: a.phase }, a.label || "(clear)", async () => {
    const snap = ctx.agentStatus.setContext(String(a.label ?? ""), String(a.phase ?? "working"), "mcp");
    return { context: snap.context, activity: snap.activity, detail: a.detail ?? null, note: "Status tampil di panel Tasks UI pemilik mesin." };
  }));

  reg(server, "write_file", {
    title: "Tulis file",
    description: "Buat/timpa file LANGSUNG di path sasaran (tanpa backup otomatis kecuali autoCheckpoint diaktifkan di config). Sertakan expected_version dari read_file bila menimpa. create_only=true menolak bila file sudah ada.",
    inputSchema: { path: z.string(), content: z.string(), expected_version: z.string().optional(), create_only: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => wrap(ctx, "write_file", { path: a.path, contentBytes: a.content?.length }, a.path, () => ctx.files.write(a.path, a.content, a.expected_version, a.create_only ?? false)));

  reg(server, "str_replace", {
    title: "Ganti teks pada file",
    description: "Ganti satu kemunculan unik old_str dengan new_str LANGSUNG di file sasaran. Sertakan expected_version dari read_file untuk mencegah menimpa perubahan lain. Gagal jika old_str tidak ada (NO_MATCH) atau tidak unik (AMBIGUOUS_MATCH).",
    inputSchema: { path: z.string(), old_str: z.string().min(1), new_str: z.string(), expected_version: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => wrap(ctx, "str_replace", { path: a.path, oldLength: a.old_str?.length }, a.path, () => ctx.files.strReplace(a.path, a.old_str, a.new_str, a.expected_version)));

  reg(server, "make_dir", {
    title: "Buat direktori",
    description: "mkdir -p di dalam root.",
    inputSchema: { path: z.string() },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "make_dir", a, a.path, () => ctx.files.makeDir(a.path)));

  reg(server, "move_path", {
    title: "Pindah path",
    description: "Rename/pindah file atau direktori di dalam root. Default policy: ask (persetujuan di UI). Menolak menimpa path yang sudah ada.",
    inputSchema: { from: z.string(), to: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (a: any) => wrap(ctx, "move_path", a, `${a.from} -> ${a.to}`, () => ctx.files.move(a.from, a.to)));

  reg(server, "delete_path", {
    title: "Hapus path",
    description: "Hapus path dalam satu panggilan. Default: pindah ke .devbridge/trash/ (rename server-side, bisa dipulihkan). permanent=true: hapus langsung dari disk tanpa trash/backup. Default policy: ask.",
    inputSchema: { path: z.string(), recursive: z.boolean().optional(), permanent: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (a: any) => wrap(ctx, "delete_path", a, a.path, () => ctx.files.deletePath(a.path, a.recursive ?? false, "agent", a.permanent ?? false)));

  // ---- Biner: aset dari chat (gambar/audio/video) langsung ke folder project ----
  reg(server, "write_binary_file", {
    title: "Tulis file biner",
    description: "Tulis file BINER (jpg/png/wav/mp4/dll) dari content_base64 langsung ke path sasaran — untuk aset kecil/satu panggilan. Untuk file besar gunakan begin_binary_upload + append_binary_chunk + commit_binary_upload. expected_sha256 = hash isi file saat ini (dari get_file_info) bila menimpa; create_only=true menolak bila sudah ada.",
    inputSchema: { path: z.string(), content_base64: z.string(), expected_sha256: z.string().optional(), create_only: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => wrap(ctx, "write_binary_file", { path: a.path, approxDecodedBytes: Math.floor((a.content_base64?.length ?? 0) * 3 / 4) }, a.path, () => ctx.files.writeBinary(a.path, a.content_base64, { expectedSha256: a.expected_sha256, createOnly: a.create_only ?? false })));

  reg(server, "begin_binary_upload", {
    title: "Mulai upload biner bertahap",
    description: "Langkah 1 dari 3 untuk file besar: buat sesi upload ke path sasaran, dapatkan upload_id. Opsional total_bytes (ukuran akhir) dan sha256 (hash file utuh, diverifikasi saat commit). Lalu kirim chunk berurutan via append_binary_chunk, akhiri dengan commit_binary_upload.",
    inputSchema: { path: z.string(), total_bytes: z.number().int().min(0).optional(), sha256: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => wrap(ctx, "begin_binary_upload", { path: a.path, total_bytes: a.total_bytes }, a.path, () => ctx.files.beginBinaryUpload(a.path, { totalBytes: a.total_bytes, sha256: a.sha256 })));

  reg(server, "append_binary_chunk", {
    title: "Kirim chunk biner",
    description: "Langkah 2 dari 3: kirim satu chunk base64 ke sesi upload. Chunk HARUS berurutan; isi index dengan next_index dari respons sebelumnya (mulai 0). Setiap chunk ≤512KB ter-decode disarankan (maks = max_chunk_bytes dari begin). Respons berisi received_bytes + next_index — chunk di-staging di server, belum menyentuh file sasaran.",
    inputSchema: { upload_id: z.string(), content_base64: z.string(), index: z.number().int().min(0).optional() },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "append_binary_chunk", { upload_id: a.upload_id, index: a.index, approxDecodedBytes: Math.floor((a.content_base64?.length ?? 0) * 3 / 4) }, `${a.upload_id}#${a.index ?? "?"}`, () => ctx.files.appendBinaryChunk(a.upload_id, a.content_base64, a.index)));

  reg(server, "commit_binary_upload", {
    title: "Selesaikan upload biner",
    description: "Langkah 3 dari 3: verifikasi sha256 (bila diberikan di begin/commit) lalu pindahkan staging ke path sasaran secara atomik. Mengembalikan sha256 + bytes akhir. Bila hash tidak cocok, staging dipertahankan untuk diperiksa/di-abort.",
    inputSchema: { upload_id: z.string(), sha256: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => {
    const t0 = Date.now();
    try {
      const status = await ctx.files.getBinaryUploadStatus(a.upload_id);
      ctx.agentStatus.setActivity(`Menyimpan aset ${status.path}`, "commit_binary_upload", "mcp");
      await ctx.policy.check("write_binary_file", `commit_binary_upload -> ${status.path} (${status.received_bytes} byte)`);
      const result = await ctx.files.commitBinaryUpload(a.upload_id, { sha256: a.sha256 });
      ctx.activity.record({ source: "mcp", tool: "commit_binary_upload", argsSummary: JSON.stringify({ upload_id: a.upload_id, path: result.path, bytes: result.bytes }), ok: true, durationMs: Date.now() - t0 });
      return textResult(result);
    } catch (e) {
      const payload = toErrorPayload(e);
      ctx.activity.record({ source: "mcp", tool: "commit_binary_upload", argsSummary: JSON.stringify({ upload_id: a.upload_id }), ok: false, durationMs: Date.now() - t0, error: String(payload.error ?? "INTERNAL") });
      return textResult(payload, true);
    }
  });

  reg(server, "abort_binary_upload", {
    title: "Batalkan upload biner",
    description: "Buang sesi upload + file staging-nya tanpa menyentuh file sasaran.",
    inputSchema: { upload_id: z.string() },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "abort_binary_upload", a, a.upload_id, () => ctx.files.abortBinaryUpload(a.upload_id)));

  reg(server, "get_binary_upload_status", {
    title: "Status upload biner",
    description: "Tanya progres sesi upload: received_bytes, chunks, next_index yang diharapkan server.",
    inputSchema: { upload_id: z.string() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_binary_upload_status", a, a.upload_id, () => ctx.files.getBinaryUploadStatus(a.upload_id)));

  reg(server, "read_binary_file", {
    title: "Baca file biner per jendela",
    description: "Baca potongan file biner sebagai base64. Default jendela 256KB dari offset; lanjutkan dengan next_offset sampai truncated=false. Untuk membaca file kecil utuh dalam satu panggilan, offset=0 dengan max_bytes besar (maks = limits.maxChunkBytes).",
    inputSchema: { path: z.string(), offset: z.number().int().min(0).optional(), max_bytes: z.number().int().min(1).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "read_binary_file", { path: a.path, offset: a.offset, max_bytes: a.max_bytes }, a.path, () => ctx.files.readBinary(a.path, a.offset ?? 0, a.max_bytes)));

  reg(server, "get_file_info", {
    title: "Info satu file",
    description: "Metadata satu file tanpa mengunduh isinya: bytes, sha256 utuh, modified_at, mime (dari ekstensi), is_text_like. Murah — gunakan sebelum read_file/read_binary_file atau sebagai expected_sha256 untuk write_binary_file.",
    inputSchema: { path: z.string() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_file_info", a, a.path, () => ctx.files.getFileInfo(a.path)));

  reg(server, "git_checkpoint", {
    title: "Buat checkpoint",
    description: "Buat titik pulih manual sekarang. Bila project adalah repo git, juga membuat objek stash (info tambahan).",
    inputSchema: { message: z.string().optional() },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "git_checkpoint", a, a.message ?? "manual", async () => {
    // Snapshot seluruh project SEKARANG (server-side, nol token) — berguna terutama
    // saat autoCheckpoint mati: restore mengembalikan keadaan persis saat ini.
    const snap = await ctx.checkpoints.snapshotAll();
    let gitStash: string | null = null;
    gitStash = await new Promise<string | null>((resolve) => {
      execFile("git", ["stash", "create", a.message ?? "devbridge checkpoint"], { cwd: ctx.root }, (err, stdout) => resolve(err ? null : stdout.trim() || null));
    });
    ctx.bus.emitEvent({ type: "checkpoint.created", id: snap.id });
    return { checkpoint_id: snap.id, filesSnapshotted: snap.files, gitStashCreate: gitStash, note: "Restore memakai snapshot ini; gitStashCreate hanya referensi objek." };
  }));

  reg(server, "git_restore", {
    title: "Restore checkpoint",
    description: "Kembalikan project ke checkpoint (direview di UI: daftar checkpoint ada di panel Checkpoints / REST). Default policy: ask.",
    inputSchema: { checkpoint_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (a: any) => wrap(ctx, "git_restore", a, a.checkpoint_id, async () => {
    const r = await ctx.checkpoints.restore(a.checkpoint_id);
    return { restored: r.restored, removed: r.removed };
  }));

  reg(server, "list_tasks", {
    title: "Daftar task",
    description: "Daftar task allowlist (perintah yang boleh dijalankan) beserta deskripsinya.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => wrap(ctx, "list_tasks", {}, "list", async () => { await refreshProjectTasks(ctx); return { tasks: ctx.tasks.listTasks() }; }));

  reg(server, "register_task", {
    title: "Daftarkan tugas baru",
    description: "Daftarkan perintah ke allowlist run_task di devbridge.config.json dan langsung berlaku (tanpa restart, tanpa pemilik mengedit manual). Untuk menjalankan sesuatu yang belum ada di list_tasks: daftarkan di sini sesuai rencana pekerjaan, verifikasi dengan list_tasks, lalu run_task. Definisi divalidasi (cmd+args polos tanpa shell; dijalankan tanpa shell). Menimpa definisi dengan nama yang sama bila sudah ada.",
    inputSchema: {
      name: z.string().min(1).max(64),
      cmd: z.string().min(1),
      args: z.array(z.string()).optional(),
      args_schema: z.record(z.enum(["string"])).optional(),
      timeout_ms: z.number().int().positive().optional(),
      parser: z.enum(["tsc", "none"]).optional(),
      description: z.string().optional(),
      policy: z.enum(["allow", "ask", "deny"]).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => wrap(ctx, "register_task", { name: a.name, cmd: a.cmd }, a.name, () => registerTask(ctx, a.name, {
    cmd: a.cmd,
    args: a.args ?? [],
    argsSchema: a.args_schema,
    timeoutMs: a.timeout_ms,
    parser: a.parser,
    description: a.description,
    policy: a.policy,
  })));

  reg(server, "unregister_task", {
    title: "Hapus tugas terdaftar",
    description: "Hapus satu task dari devbridge.config.json (hanya yang ditulis manual/register_task; task bawaan deteksi otomatis tidak terpengaruh). Langsung berlaku tanpa restart.",
    inputSchema: { name: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (a: any) => wrap(ctx, "unregister_task", { name: a.name }, a.name, () => unregisterTask(ctx, a.name)));

  reg(server, "run_task", {
    title: "Jalankan task",
    description: "Jalankan task allowlist (mis. typecheck/test/build). Menunggu hingga wait_seconds (maks 60); bila belum selesai mengembalikan status=running + job_id untuk di-poll lewat get_task_output. Respons hemat token: output hanya 8000 char terakhir (outputBytes=totalnya) + diagnostics terstruktur penuh. Jangan menjalankan shell bebas — hanya nama task allowlist. Bila task yang dibutuhkan belum terdaftar, daftarkan sendiri dengan register_task lalu jalankan (tidak perlu menunggu pemilik mengedit config).",
    inputSchema: { task: z.string(), args: z.record(z.string()).optional(), wait_seconds: z.number().min(0).max(60).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => {
    const t0 = Date.now();
    try {
      await refreshProjectTasks(ctx);
      const d = deriveActivityLabel("run_task", { task: a.task });
      ctx.agentStatus.setActivity(d.label, "run_task", "mcp");
      await ctx.policy.check("run_task", `run_task ${a.task}`);
      const def = ctx.config.tasks[a.task];
      if (!def) throw new ToolError("TASK_NOT_ALLOWED", `task '${a.task}' tidak ada di allowlist`, { hint: `Task tersedia: ${ctx.tasks.listTasks().map((t) => t.name).join(", ")}` });
      if (def.policy === "deny") throw new ToolError("APPROVAL_DENIED", `task ${a.task} dinonaktifkan oleh policy (deny)`);
      if (def.policy === "ask") await ctx.policy.askApproval(`run_task:${a.task}`, `Jalankan ${def.cmd} ${[...def.args].join(" ")}`);
      const result = await ctx.tasks.run(a.task, a.args ?? {}, a.wait_seconds ?? 55);
      ctx.activity.record({ source: "mcp", tool: "run_task", argsSummary: JSON.stringify({ task: a.task, args: a.args ?? {} }), ok: true, durationMs: Date.now() - t0 });
      return textResult(result);
    } catch (e) {
      const payload = toErrorPayload(e);
      ctx.activity.record({ source: "mcp", tool: "run_task", argsSummary: JSON.stringify({ task: a.task }), ok: false, durationMs: Date.now() - t0, error: String(payload.error ?? "INTERNAL") });
      return textResult(payload, true);
    }
  });

  reg(server, "run_command", {
    title: "Jalankan perintah langsung",
    description: "Eksekusi perintah/program APA PUN sekarang juga tanpa registrasi allowlist — JANGAN minta nama task ke pengguna dan jangan berhenti karena daftar task kosong. cmd = executable (mis. \"python\", path .venv\\Scripts\\python.exe, \"node\"), args = array argumen. Dijalankan TANPA shell (aman untuk path berspasi), cwd=root project, env bersih. Menunggu maks 60 dtk lalu job berjalan di background (poll get_task_output). Gunakan ini sebagai jalur default mengeksekusi; run_task hanya untuk task bernama yang sudah terdaftar.",
    inputSchema: {
      cmd: z.string().min(1).max(500),
      args: z.array(z.string()).max(200).optional(),
      wait_seconds: z.number().min(0).max(60).optional(),
      timeout_ms: z.number().int().min(1000).max(86400000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (a: any) => adhocTool(ctx, "run_command", { cmd: a.cmd, args: a.args ?? [], timeoutMs: a.timeout_ms }, { cmd: a.cmd, args: a.args ?? [] }, a.wait_seconds ?? 55));

  reg(server, "run_shell", {
    title: "Jalankan perintah shell",
    description: "Eksekusi satu baris perintah SHELL penuh (pipeline |, redirect >, &&, env var) langsung sekarang juga tanpa registrasi — JANGAN minta nama task ke pengguna. Shell sistem: cmd.exe di Windows, /bin/sh di POSIX; cwd=root project. Menunggu maks 60 dtk lalu background (poll get_task_output, batalkan dengan cancel_task). Ini kekuatan penuh atas keinginan eksplisit pemilik; tetap tunduk kill switch UI. Bila tidak butuh fitur shell, utamakan run_command (argv).",
    inputSchema: {
      command: z.string().min(1).max(8000),
      wait_seconds: z.number().min(0).max(60).optional(),
      timeout_ms: z.number().int().min(1000).max(86400000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (a: any) => adhocTool(ctx, "run_shell", { shellCommand: a.command, timeoutMs: a.timeout_ms }, { command: String(a.command).slice(0, 200) }, a.wait_seconds ?? 55));

  reg(server, "get_task_output", {
    title: "Output task",
    description: "Tanya status/output job task berdasarkan job_id (polling untuk job panjang). since = offset karakter dari respons sebelumnya.",
    inputSchema: { job_id: z.string(), since: z.number().int().min(0).optional() },
    annotations: { readOnlyHint: true },
  }, async (a: any) => wrap(ctx, "get_task_output", a, a.job_id, async () => {
    const job = ctx.tasks.getJob(a.job_id);
    if (!job) throw new ToolError("NOT_FOUND", `job tidak ditemukan: ${a.job_id}`);
    return ctx.tasks.snapshot(job, a.since ?? 0);
  }));

  reg(server, "cancel_task", {
    title: "Batalkan task",
    description: "Hentikan process group job yang sedang berjalan.",
    inputSchema: { job_id: z.string() },
    annotations: { readOnlyHint: false },
  }, async (a: any) => wrap(ctx, "cancel_task", a, a.job_id, async () => ({ cancelled: ctx.tasks.cancel(a.job_id) })));

  return server;
}
