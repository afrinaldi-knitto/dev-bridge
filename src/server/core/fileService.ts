import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, copyFile, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import ignorePkg from "ignore";

// `ignore` memakai export gaya CJS; normalisasi agar aman di ESM/NodeNext.
const ignore: any = (ignorePkg as any)?.default ?? (ignorePkg as any);
import { atomicWrite } from "./atomicWrite.js";
import type { CheckpointStore } from "./checkpoint.js";
import { GuardError, ToolError, isDenied, isWriteDenied, matchGlob, relPosix, resolveSafeDetailed } from "./pathGuard.js";
import { detectBom, detectEol, normalizeEol, restoreEol, sha256 } from "./versioning.js";
import type { EventBus } from "../util/eventBus.js";
import { freshEnv, resolveCommand } from "./commandEnv.js";
import { checkQuickSyntax, type SyntaxIssue } from "./tsIntelligence.js";

export interface Limits {
  maxReadBytes: number;
  maxOutputBytes: number;
  maxWriteBytes: number;
  maxBinaryBytes: number;
  maxChunkBytes: number;
}

export interface ReadResult {
  path: string;
  content: string;
  version: string;
  totalLines: number;
  startLine?: number;
  endLine?: number;
  truncated: boolean;
  /** true bila isi dikosongkan karena file tidak berubah sejak bacaan sebelumnya (read-less). */
  unchanged?: boolean;
}

export interface StrReplaceEdit {
  old_str: string;
  new_str: string;
}

/** Format konten teks dengan prefix nomor baris (`12| ...`) agar referensi baris model selalu akurat. */
export function formatWithLineNumbers(content: string, startLine = 1): string {
  if (!content) return "";
  const lines = content.split("\n");
  return lines.map((line, i) => `${startLine + i}| ${line}`).join("\n");
}

/** Cari 2-3 baris terdekat saat NO_MATCH agar model bisa memperbaiki typo/indentasi tanpa baca ulang seluruh file. */
function findNearestLines(normFile: string, needle: string, maxHints = 3): Array<{ line: number; text: string }> {
  const firstNonEmpty = needle.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  if (!firstNonEmpty) return [];
  const needleTokens = new Set(firstNonEmpty.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));
  const lines = normFile.split("\n");
  const scored: Array<{ line: number; text: string; score: number }> = [];
  const lowerFirst = firstNonEmpty.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    let score = 0;
    if (lower === lowerFirst) score = 100;
    else if (lower.includes(lowerFirst) || lowerFirst.includes(lower)) score = 60;
    else if (needleTokens.size > 0) {
      let overlap = 0;
      for (const tok of needleTokens) if (lower.includes(tok)) overlap++;
      score = Math.round((overlap / needleTokens.size) * 50);
    }
    if (score >= 20) scored.push({ line: i + 1, text: trimmed.slice(0, 180), score });
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  return scored.slice(0, maxHints).map(({ line, text }) => ({ line, text }));
}

const SKIP_DIRS = new Set([".git", "node_modules", ".devbridge", "dist"]);

const UPLOAD_TTL_MS = 60 * 60 * 1000;

interface BinaryUploadSession {
  id: string;
  targetAbs: string;
  targetRel: string;
  stagingAbs: string;
  expectedSha256?: string;
  totalBytes?: number;
  receivedBytes: number;
  chunks: number;
  createdAt: number;
  expiresAt: number;
}

/** Decode UTF-8 secara ketat: byte non-UTF-8 akan rusak diam-diam bila dibaca sebagai teks biasa. */
export function decodeUtf8Strict(buf: Buffer, rel: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new ToolError("NOT_TEXT", `file bukan teks UTF-8 valid: ${rel}`, { hint: "Gunakan read_binary_file untuk membaca dan write_binary_file untuk menulis file biner." });
  }
}

/** Decode base64 (standar atau URL-safe, boleh berisi whitespace) dengan validasi ketat. */
export function decodeBase64Strict(input: string, maxDecodedBytes: number): Buffer {
  const clean = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new ToolError("TOO_LARGE", "content_base64 bukan base64 yang valid", { hint: "Kirim base64 standar; jangan sertakan prefix data: URI." });
  }
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const buf = Buffer.from(padded, "base64");
  if (buf.length > maxDecodedBytes) {
    throw new ToolError("TOO_LARGE", `chunk ter-decode ${buf.length} byte melebihi batas ${maxDecodedBytes} byte`, { hint: "Perkecil ukuran chunk (disarankan ≤512KB ter-decode per panggilan) atau naikkan limits.maxChunkBytes." });
  }
  return buf;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon",
  wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo",
  pdf: "application/pdf", zip: "application/zip", json: "application/json",
};

export function guessMime(relPath: string): string {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

async function streamSha256(absPath: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(absPath);
    s.on("data", (d) => h.update(d as Buffer));
    s.on("error", reject);
    s.on("end", () => resolve());
  });
  return h.digest("hex");
}

export class FileService {
  constructor(
    readonly root: string,
    // autoCheckpoint=false (DEFAULT): mutasi langsung ke file sasaran — tanpa
    // menyalin backup dulu. Backup server-side sendiri nol token (isinya tidak
    // pernah dikirim ke LLM), tetapi mode langsung menghilangkan langkah perantara
    // dan id checkpoint dari respons. Nyalakan true bila ingin rollback otomatis.
    private opts: {
      limits: Limits;
      denylist: string[];
      checkpoints: CheckpointStore;
      bus: EventBus;
      autoCheckpoint?: boolean;
      activeTask?: () => { id: string; stepId?: string } | null;
      autoBackupOnActiveTask?: () => boolean;
      beforeWrite?: (relPath: string, source: "agent" | "ui") => void;
    },
  ) {}
  /** Backup saat ada workplan aktif (terikat taskId) atau bila autoCheckpoint aktif. */
  private async maybeCheckpoint(rel: string, abs: string): Promise<string | null> {
    const active = this.opts.activeTask?.();
    if (active && (this.opts.autoBackupOnActiveTask?.() ?? true)) {
      return this.opts.checkpoints.ensureTaskCheckpoint(active.id, active.stepId, rel, abs);
    }
    if (!this.opts.autoCheckpoint) return null;
    return this.opts.checkpoints.ensureSessionCheckpoint(rel, abs);
  }
  /** Terapkan config hasil live-reload (autoCheckpoint/denylist) tanpa mengganti instance. */
  applyConfig(patch: { autoCheckpoint?: boolean; denylist?: string[] }) {
    if (patch.autoCheckpoint !== undefined) this.opts.autoCheckpoint = patch.autoCheckpoint;
    if (patch.denylist) this.opts.denylist = patch.denylist;
  }
  get limits() {
    return this.opts.limits;
  }
  get denylist() {
    return this.opts.denylist;
  }

  /** Path relatif kanonis setelah melewati guard root/symlink yang sama dengan operasi file. */
  async canonicalPath(userPath: string): Promise<string> {
    return this.rel(await this.safe(userPath));
  }

  private async safe(p: string) {
    const { abs, realRoot } = await resolveSafeDetailed(this.root, p, this.denylist);
    // Cache realRoot bentuk-panjang dari resolveSafe: di Windows root yang
    // diberikan bisa berform 8.3 pendek (FRONTE~1) sementara abs berform
    // panjang — rel() harus membandingkan apel dengan apel.
    if (!this._realRoot) this._realRoot = realRoot;
    return abs;
  }
  private _realRoot: string | null = null;
  private rel(abs: string) {
    return relPosix(this._realRoot ?? this.root, abs);
  }
  private assertWritable(rel: string, source: "agent" | "ui" = "agent") {
    if (isWriteDenied(rel)) throw new ToolError("DENIED_PATH", `penulisan ke ${rel} dilarang`);
    // Config keamanan & definisi MCP TIDAK boleh ditulis langsung oleh agent — hanya lewat
    // register_task/unregister_task atau pemilik via UI/editor.
    const lower = rel.toLowerCase();
    if (source === "agent" && (lower === "devbridge.config.json" || lower === ".mcp.json")) {
      throw new ToolError("DENIED_PATH", `penulisan ${rel} dilarang untuk agent`, {
        hint: "File konfigurasi keamanan/MCP hanya boleh diubah oleh pemilik di UI/editor.",
      });
    }
    this.opts.beforeWrite?.(rel, source);
  }
  private emit(rel: string, version?: string, source: "agent" | "ui" | "external" = "agent") {
    this.opts.bus.emitEvent({ type: "file.changed", path: rel, version, source });
  }

  async read(
    userPath: string,
    startLine?: number,
    endLine?: number,
    source: "agent" | "ui" = "agent",
    maxChars?: number,
    ifVersion?: string,
    opts: { lineNumbers?: boolean } = {},
  ): Promise<ReadResult> {
    const abs = await this.safe(userPath);
    // Tolak file raksasa di muka (stat) — jangan muat puluhan MB ke memori untuk dipotong.
    const st = await stat(abs).catch((e: any) => {
      if (e?.code === "ENOENT") throw new ToolError("NOT_FOUND", `file tidak ditemukan: ${userPath}`);
      throw e;
    });
    if (st.size > 50_000_000) {
      throw new ToolError("TOO_LARGE", `file terlalu besar untuk dibaca sebagai teks (${st.size} byte)`, { hint: "Gunakan search untuk potongan teks, atau read_binary_file untuk file biner besar." });
    }
    let raw: string;
    try {
      raw = decodeUtf8Strict(await readFile(abs), this.rel(abs));
    } catch (e: any) {
      if (e?.code === "ENOENT") throw new ToolError("NOT_FOUND", `file tidak ditemukan: ${userPath}`);
      throw e;
    }
    const version = sha256(raw);
    const lines = raw.split("\n");
    const totalLines = lines.length;
    const relPath = this.rel(abs);
    // Read-less eksplisit: konten hanya dikosongkan bila pemanggil mengirim if_version yang cocok
    // (membuktikan versi tersebut masih ada di konteks model). Auto-stub berbasis waktu lintas
    // agent/sesi dihapus agar sesi baru atau pasca-compaction tidak pernah menerima isi kosong.
    if (source === "agent" && startLine === undefined && endLine === undefined && maxChars === undefined && ifVersion && ifVersion === version) {
      return { path: relPath, content: "", version, totalLines, truncated: false, unchanged: true };
    }
    let content = raw;
    let truncated = false;
    let resolvedStart = 1;
    let resolvedEnd = totalLines;
    if (startLine !== undefined || endLine !== undefined) {
      resolvedStart = Math.max(1, startLine ?? 1);
      resolvedEnd = Math.min(totalLines, endLine ?? totalLines);
      content = lines.slice(resolvedStart - 1, resolvedEnd).join("\n");
    } else if (maxChars !== undefined && content.length > maxChars) {
      // Batas eksplisit dari agent: hemat token, file utuh tetap bisa dibaca per rentang baris.
      content = content.slice(0, maxChars);
      truncated = true;
    } else if (Buffer.byteLength(raw, "utf8") > this.limits.maxReadBytes) {
      content = raw.slice(0, this.limits.maxReadBytes);
      truncated = true;
    }
    if (opts.lineNumbers) {
      content = formatWithLineNumbers(content, resolvedStart);
    }
    return {
      path: relPath,
      content,
      version,
      totalLines,
      ...(startLine !== undefined || endLine !== undefined || opts.lineNumbers ? { startLine: resolvedStart, endLine: resolvedEnd } : {}),
      truncated,
    };
  }

  /** Baca beberapa file atau rentang baris sekaligus dalam 1 panggilan dengan batas total karakter. */
  async readMany(
    items: Array<{ path: string; start_line?: number; end_line?: number; if_version?: string }>,
    opts: { lineNumbers?: boolean; maxTotalChars?: number } = {},
  ): Promise<{
    files: Array<(ReadResult & { ok: true }) | { path: string; ok: false; error: string; message: string }>;
    returnedChars: number;
    truncated: boolean;
  }> {
    const budget = Math.max(1000, Math.min(opts.maxTotalChars ?? 60_000, 200_000));
    const lineNumbers = opts.lineNumbers ?? true;
    let used = 0;
    let anyTruncated = false;
    const files: Array<(ReadResult & { ok: true }) | { path: string; ok: false; error: string; message: string }> = [];
    for (const item of items.slice(0, 12)) {
      const remaining = Math.max(0, budget - used);
      if (remaining === 0) {
        anyTruncated = true;
        files.push({ path: item.path, ok: false, error: "BUDGET_EXCEEDED", message: "Batas max_total_chars tercapai; baca file ini terpisah dengan read_file." });
        continue;
      }
      try {
        const res = await this.read(item.path, item.start_line, item.end_line, "agent", item.start_line === undefined && item.end_line === undefined ? remaining : undefined, item.if_version, { lineNumbers });
        let content = res.content;
        let truncated = res.truncated;
        if (content.length > remaining) {
          content = content.slice(0, remaining);
          truncated = true;
        }
        if (truncated) anyTruncated = true;
        used += content.length;
        files.push({ ...res, content, truncated, ok: true });
      } catch (e: any) {
        files.push({
          path: item.path,
          ok: false,
          error: String(e?.code ?? "INTERNAL"),
          message: String(e?.message ?? e),
        });
      }
    }
    return { files, returnedChars: used, truncated: anyTruncated };
  }

  async write(
    userPath: string,
    content: string,
    expectedVersion?: string,
    createOnly = false,
    source: "agent" | "ui" = "agent",
    opts: { allowShrink?: boolean } = {},
  ): Promise<{ path: string; version: string; checkpointId: string | null; created: boolean; syntaxErrors?: SyntaxIssue[] }> {
    if (Buffer.byteLength(content, "utf8") > this.limits.maxWriteBytes)
      throw new ToolError("TOO_LARGE", `konten melebihi batas ${this.limits.maxWriteBytes} byte`);
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel, source);
    let existing: string | null = null;
    try {
      existing = decodeUtf8Strict(await readFile(abs), rel);
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (createOnly && existing !== null) throw new ToolError("VERSION_CONFLICT", `file sudah ada: ${rel}`, { hint: "Gunakan create_only=false atau str_replace." });
    if (expectedVersion && existing !== null && sha256(existing) !== expectedVersion)
      throw new ToolError("VERSION_CONFLICT", `versi file berubah sejak dibaca: ${rel}`, { currentVersion: sha256(existing), hint: "read_file ulang, lalu kirim expected_version terbaru." });
    if (expectedVersion && existing === null)
      throw new ToolError("NOT_FOUND", `file tidak ada untuk expected_version: ${rel}`);
    // Shrink guard: agent yang membaca file secara terpotong (truncated/rentang/max_chars)
    // lalu menuliskan ulang potongan itu akan memotong file permanen — cek versi lolos
    // karena version yang dikembalikan read_file selalu hash file utuh. Tolak penyusutan
    // drastis kecuali dinyatakan eksplisit (allow_shrink) — penyusutan yang disengaja
    // tetap bisa dilakukan lewat str_replace terarah atau allow_shrink=true.
    if (expectedVersion && existing !== null && !opts.allowShrink && source === "agent") {
      const oldBytes = Buffer.byteLength(existing, "utf8");
      const newBytes = Buffer.byteLength(content, "utf8");
      if (oldBytes > 4096 && newBytes < oldBytes * 0.5 && oldBytes - newBytes > 1024) {
        throw new ToolError("SHRINK_BLOCKED", `penulisan akan menyusutkan ${rel} dari ${oldBytes} menjadi ${newBytes} byte — kemungkinan dari hasil read_file yang terpotong`, {
          oldBytes, newBytes,
          hint: "Baca file utuh tanpa rentang/max_chars, atau gunakan str_replace. Bila pengecilan ini disengaja, kirim allow_shrink=true.",
        });
      }
    }
    const checkpointId = await this.maybeCheckpoint(rel, abs);
    await mkdir(path.dirname(abs), { recursive: true });
    await atomicWrite(abs, content);
    const version = sha256(content);
    this.emit(rel, version, source);
    const syntaxErrors = source === "agent" ? checkQuickSyntax(rel, content) : [];
    return { path: rel, version, checkpointId, created: existing === null, ...(syntaxErrors.length ? { syntaxErrors } : {}) };
  }

  /**
   * Terapkan beberapa penggantian unik dalam satu file secara ATOMIK (all-or-nothing).
   * Seluruh `old_str` dicocokkan terhadap isi file sebelum penulisan dan tidak boleh tumpang tindih.
   * Saat NO_MATCH, sertakan `nearestLines` agar model langsung melihat baris terdekat tanpa baca ulang penuh.
   */
  async strReplaceBatch(
    userPath: string,
    edits: StrReplaceEdit[],
    expectedVersion?: string,
    source: "agent" | "ui" = "agent",
  ): Promise<{ path: string; version: string; checkpointId: string | null; editsApplied: number; syntaxErrors?: SyntaxIssue[] }> {
    if (!Array.isArray(edits) || edits.length === 0) throw new ToolError("INVALID_ARGS", "daftar edits kosong");
    if (edits.length > 50) throw new ToolError("INVALID_ARGS", "maksimal 50 edits per panggilan str_replace");
    for (let i = 0; i < edits.length; i++) {
      if (!edits[i]?.old_str) throw new ToolError("NO_MATCH", `old_str kosong pada edit #${i}`);
    }
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel, source);
    let raw: string;
    try {
      raw = decodeUtf8Strict(await readFile(abs), rel);
    } catch (e: any) {
      if (e?.code === "ENOENT") throw new ToolError("NOT_FOUND", `file tidak ditemukan: ${rel}`);
      throw e;
    }
    const curVersion = sha256(raw);
    if (expectedVersion && curVersion !== expectedVersion) {
      throw new ToolError("VERSION_CONFLICT", `versi file berubah sejak dibaca: ${rel}`, { currentVersion: curVersion, hint: "read_file ulang, lalu kirim expected_version terbaru." });
    }
    const eol = detectEol(raw);
    const bom = detectBom(raw);
    const norm = normalizeEol(raw);

    const spans: Array<{ editIndex: number; start: number; end: number; repl: string }> = [];
    for (let i = 0; i < edits.length; i++) {
      const needle = normalizeEol(edits[i]!.old_str);
      const repl = normalizeEol(edits[i]!.new_str);
      const idx: number[] = [];
      for (let pos = norm.indexOf(needle); pos !== -1; pos = norm.indexOf(needle, pos + needle.length)) idx.push(pos);
      if (idx.length === 0) {
        const nearestLines = findNearestLines(norm, needle);
        throw new ToolError("NO_MATCH", `old_str tidak ditemukan di ${rel}${edits.length > 1 ? ` (edit #${i})` : ""}`, {
          ...(edits.length > 1 ? { editIndex: i } : {}),
          ...(nearestLines.length ? { nearestLines } : {}),
          hint: nearestLines.length
            ? "Periksa nearestLines di atas (mungkin berbeda spasi/indentasi) atau read_file pada rentang baris tersebut."
            : "read_file ulang dan salin teks persis, termasuk indentasi.",
        });
      }
      if (idx.length > 1) {
        throw new ToolError("AMBIGUOUS_MATCH", `old_str muncul ${idx.length} kali di ${rel}${edits.length > 1 ? ` (edit #${i})` : ""}`, {
          ...(edits.length > 1 ? { editIndex: i } : {}),
          matches: idx.map((pos) => ({ line: norm.slice(0, pos).split("\n").length })),
          hint: "Tambahkan beberapa baris konteks di sekitar old_str agar unik.",
        });
      }
      spans.push({ editIndex: i, start: idx[0]!, end: idx[0]! + needle.length, repl });
    }

    // Pastikan tidak ada dua edit yang saling bertumpuk rentangnya (validasi sebelum tulis).
    const sortedAsc = [...spans].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sortedAsc.length; i++) {
      if (sortedAsc[i]!.start < sortedAsc[i - 1]!.end) {
        throw new ToolError("AMBIGUOUS_MATCH", `edit #${sortedAsc[i - 1]!.editIndex} dan edit #${sortedAsc[i]!.editIndex} saling tumpang tindih di ${rel}`, {
          hint: "Gabungkan dua perubahan yang berdekatan/bertumpuk menjadi satu blok old_str/new_str.",
        });
      }
    }

    // Terapkan dari offset terbesar ke terkecil agar offset edit sebelumnya tidak bergeser.
    let out = norm;
    for (const s of [...sortedAsc].reverse()) {
      out = out.slice(0, s.start) + s.repl + out.slice(s.end);
    }

    const final = restoreEol(out, eol, bom);
    if (Buffer.byteLength(final, "utf8") > this.limits.maxWriteBytes) throw new ToolError("TOO_LARGE", "hasil edit melebihi batas ukuran tulis");
    const checkpointId = await this.maybeCheckpoint(rel, abs);
    await atomicWrite(abs, final);
    const version = sha256(final);
    this.emit(rel, version, source);
    const syntaxErrors = source === "agent" ? checkQuickSyntax(rel, final) : [];
    return { path: rel, version, checkpointId, editsApplied: edits.length, ...(syntaxErrors.length ? { syntaxErrors } : {}) };
  }

  async strReplace(
    userPath: string,
    oldStr: string,
    newStr: string,
    expectedVersion?: string,
    source: "agent" | "ui" = "agent",
  ): Promise<{ path: string; version: string; checkpointId: string | null; editsApplied: number; syntaxErrors?: SyntaxIssue[] }> {
    return this.strReplaceBatch(userPath, [{ old_str: oldStr, new_str: newStr }], expectedVersion, source);
  }

  // ----------------------------- BINER -----------------------------
  // Aset dari chat (gambar Nano Banana, audio Speech/Lyria, video) masuk sebagai
  // base64. File kecil: writeBinary sekali jalan. File besar: upload bertahap
  // begin -> append(chunks) -> commit, staging di .devbridge/uploads (server-side).

  private uploads = new Map<string, BinaryUploadSession>();

  private stagingPath(id: string) {
    return path.join(this.root, ".devbridge", "uploads", `${id}.part`);
  }
  private async pruneUploads() {
    const now = Date.now();
    for (const [id, s] of this.uploads) {
      if (s.expiresAt < now) {
        this.uploads.delete(id);
        try {
          await unlink(s.stagingAbs);
        } catch {
          /* abaikan */
        }
      }
    }
  }
  private getUpload(id: string): BinaryUploadSession {
    const s = this.uploads.get(id);
    if (!s) throw new ToolError("NOT_FOUND", `upload tidak ditemukan (mungkin kedaluwarsa): ${id}`, { hint: "Mulai ulang dengan begin_binary_upload." });
    if (s.expiresAt < Date.now()) {
      this.uploads.delete(id);
      void unlink(s.stagingAbs).catch(() => {});
      throw new ToolError("NOT_FOUND", `upload kedaluwarsa: ${id}`, { hint: "Mulai ulang dengan begin_binary_upload." });
    }
    return s;
  }

  async writeBinary(
    userPath: string,
    contentBase64: string,
    opts: { expectedSha256?: string; createOnly?: boolean; source?: "agent" | "ui" } = {},
  ): Promise<{ path: string; sha256: string; bytes: number; checkpointId: string | null }> {
    const buf = decodeBase64Strict(contentBase64, this.limits.maxBinaryBytes);
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel, opts.source ?? "agent");
    let exists = false;
    try {
      await stat(abs);
      exists = true;
    } catch {
      exists = false;
    }
    if (opts.createOnly && exists) throw new ToolError("VERSION_CONFLICT", `file sudah ada: ${rel}`, { hint: "Gunakan create_only=false untuk menimpa, atau pilih path lain." });
    if (opts.expectedSha256) {
      if (!exists) throw new ToolError("NOT_FOUND", `file tidak ada untuk expected_sha256: ${rel}`);
      const cur = await streamSha256(abs);
      if (cur !== opts.expectedSha256) throw new ToolError("VERSION_CONFLICT", `isi file berubah sejak dibaca: ${rel}`, { currentSha256: cur, hint: "read_binary_file/get_file_info ulang, lalu kirim hash terbaru." });
    }
    const checkpointId = await this.maybeCheckpoint(rel, abs);
    await mkdir(path.dirname(abs), { recursive: true });
    await atomicWrite(abs, buf);
    const sha = sha256(buf);
    this.emit(rel, sha, opts.source ?? "agent");
    return { path: rel, sha256: sha, bytes: buf.length, checkpointId };
  }

  async beginBinaryUpload(
    userPath: string,
    opts: { totalBytes?: number; sha256?: string } = {},
  ): Promise<{ upload_id: string; path: string; max_chunk_bytes: number; expires_at: string }> {
    if (opts.totalBytes !== undefined && opts.totalBytes > this.limits.maxBinaryBytes) {
      throw new ToolError("TOO_LARGE", `total_bytes ${opts.totalBytes} melebihi batas limits.maxBinaryBytes (${this.limits.maxBinaryBytes})`, { hint: "Naikkan limits.maxBinaryBytes di devbridge.config.json, atau kompres/pecah asetnya." });
    }
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel);
    await this.pruneUploads();
    const id = randomUUID();
    const stagingAbs = this.stagingPath(id);
    await mkdir(path.dirname(stagingAbs), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(stagingAbs, Buffer.alloc(0));
    const now = Date.now();
    this.uploads.set(id, {
      id, targetAbs: abs, targetRel: rel, stagingAbs,
      expectedSha256: opts.sha256, totalBytes: opts.totalBytes,
      receivedBytes: 0, chunks: 0, createdAt: now, expiresAt: now + UPLOAD_TTL_MS,
    });
    return { upload_id: id, path: rel, max_chunk_bytes: this.limits.maxChunkBytes, expires_at: new Date(now + UPLOAD_TTL_MS).toISOString() };
  }

  async appendBinaryChunk(
    uploadId: string,
    contentBase64: string,
    index?: number,
  ): Promise<{ upload_id: string; received_bytes: number; chunks: number; next_index: number }> {
    const s = this.getUpload(uploadId);
    if (index !== undefined && index !== s.chunks) {
      throw new ToolError("CHUNK_OUT_OF_ORDER", `chunk tidak urut: diterima index ${index}, server menunggu ${s.chunks}`, { expectedIndex: s.chunks, receivedBytes: s.receivedBytes, hint: "Kirim chunk berikutnya dengan index=next_index dari respons sebelumnya." });
    }
    const buf = decodeBase64Strict(contentBase64, this.limits.maxChunkBytes);
    if (s.receivedBytes + buf.length > this.limits.maxBinaryBytes) {
      throw new ToolError("TOO_LARGE", `total upload akan melebihi limits.maxBinaryBytes (${this.limits.maxBinaryBytes} byte)`, { hint: "Naikkan limits.maxBinaryBytes di devbridge.config.json." });
    }
    await appendFile(s.stagingAbs, buf);
    s.receivedBytes += buf.length;
    s.chunks += 1;
    s.expiresAt = Date.now() + UPLOAD_TTL_MS; // aktivitas memperpanjang sesi
    return { upload_id: s.id, received_bytes: s.receivedBytes, chunks: s.chunks, next_index: s.chunks };
  }

  async getBinaryUploadStatus(uploadId: string) {
    const s = this.getUpload(uploadId);
    return {
      upload_id: s.id, path: s.targetRel, received_bytes: s.receivedBytes, chunks: s.chunks,
      next_index: s.chunks, total_bytes: s.totalBytes ?? null, expected_sha256: s.expectedSha256 ?? null,
      expires_at: new Date(s.expiresAt).toISOString(),
    };
  }

  async abortBinaryUpload(uploadId: string, source: "agent" | "ui" = "agent"): Promise<{ upload_id: string; aborted: boolean }> {
    void source;
    const s = this.uploads.get(uploadId);
    if (!s) return { upload_id: uploadId, aborted: false };
    this.uploads.delete(uploadId);
    try {
      await unlink(s.stagingAbs);
    } catch {
      /* abaikan */
    }
    return { upload_id: uploadId, aborted: true };
  }

  async commitBinaryUpload(
    uploadId: string,
    opts: { sha256?: string; source?: "agent" | "ui" } = {},
  ): Promise<{ path: string; sha256: string; bytes: number; checkpointId: string | null }> {
    const s = this.getUpload(uploadId);
    if (s.totalBytes !== undefined && s.receivedBytes !== s.totalBytes) {
      throw new ToolError("TOO_LARGE", `byte diterima ${s.receivedBytes} ≠ total_bytes ${s.totalBytes}`, { receivedBytes: s.receivedBytes, hint: "Lanjutkan append_binary_chunk sampai received_bytes = total_bytes." });
    }
    const actual = await streamSha256(s.stagingAbs);
    const expected = opts.sha256 ?? s.expectedSha256;
    if (expected && expected !== actual) {
      throw new ToolError("VERSION_CONFLICT", "sha256 hasil upload tidak cocok dengan yang diharapkan", { actualSha256: actual, expectedSha256: expected, receivedBytes: s.receivedBytes, hint: "Chunk mungkin hilang/tertukar. Periksa status upload, abort, lalu upload ulang." });
    }
    this.assertWritable(s.targetRel, opts.source ?? "agent");
    const checkpointId = await this.maybeCheckpoint(s.targetRel, s.targetAbs);
    await mkdir(path.dirname(s.targetAbs), { recursive: true });
    await rename(s.stagingAbs, s.targetAbs);
    this.uploads.delete(s.id);
    this.emit(s.targetRel, actual, opts.source ?? "agent");
    return { path: s.targetRel, sha256: actual, bytes: s.receivedBytes, checkpointId };
  }

  async readBinary(userPath: string, offset = 0, maxBytes?: number): Promise<{
    path: string; content_base64: string; total_bytes: number; offset: number;
    returned_bytes: number; next_offset: number; truncated: boolean; window_sha256: string; mime: string;
  }> {
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    let total: number;
    try {
      total = (await stat(abs)).size;
    } catch {
      throw new ToolError("NOT_FOUND", `file tidak ditemukan: ${rel}`);
    }
    const want = Math.max(0, Math.min(maxBytes ?? 262_144, this.limits.maxChunkBytes));
    const start = Math.max(0, Math.min(offset, total));
    const len = Math.min(want, total - start);
    const buf = Buffer.alloc(len);
    if (len > 0) {
      const fh = await open(abs, "r");
      try {
        await fh.read(buf, 0, len, start);
      } finally {
        await fh.close();
      }
    }
    return {
      path: rel, content_base64: buf.toString("base64"), total_bytes: total,
      offset: start, returned_bytes: len, next_offset: start + len,
      truncated: start + len < total, window_sha256: sha256(buf), mime: guessMime(rel),
    };
  }

  async getFileInfo(userPath: string): Promise<{ path: string; bytes: number; sha256: string; modified_at: string; mime: string; is_text_like: boolean }> {
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    let st;
    try {
      st = await stat(abs);
    } catch {
      throw new ToolError("NOT_FOUND", `file tidak ditemukan: ${rel}`);
    }
    if (st.isDirectory()) throw new ToolError("DENIED_PATH", `path adalah direktori: ${rel}`, { hint: "Gunakan list_files untuk melihat isinya." });
    const textLike = ["ts", "tsx", "js", "jsx", "json", "md", "txt", "css", "html", "py", "yml", "yaml", "toml", "csv"].includes(rel.split(".").pop()?.toLowerCase() ?? "");
    return { path: rel, bytes: st.size, sha256: await streamSha256(abs), modified_at: st.mtime.toISOString(), mime: guessMime(rel), is_text_like: textLike };
  }

  async makeDir(userPath: string, source: "agent" | "ui" = "agent") {
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel, source);
    await this.maybeCheckpoint(rel, abs);
    await mkdir(abs, { recursive: true });
    this.emit(rel, undefined, source);
    return { path: rel, created: true };
  }

  async move(from: string, to: string, source: "agent" | "ui" = "agent") {
    const absFrom = await this.safe(from);
    const absTo = await this.safe(to);
    const relFrom = this.rel(absFrom);
    const relTo = this.rel(absTo);
    this.assertWritable(relFrom, source);
    this.assertWritable(relTo, source);
    try {
      await stat(absTo);
      throw new ToolError("VERSION_CONFLICT", `tujuan sudah ada: ${relTo}`, { hint: "Pilih nama tujuan lain; menimpa butuh persetujuan eksplisit di UI." });
    } catch (e: any) {
      if (e instanceof ToolError) throw e;
      if (e?.code !== "ENOENT") throw e;
    }
    const cpId = await this.maybeCheckpoint(relFrom, absFrom);
    // Tujuan move adalah "file baru" dari sudut checkpoint: restore harus
    // mengembalikan isi sumber DAN menghapus tujuan agar tidak dobel.
    if (cpId) await this.opts.checkpoints.noteCreated(relTo);
    await mkdir(path.dirname(absTo), { recursive: true });
    await rename(absFrom, absTo);
    this.emit(relFrom, undefined, source);
    this.emit(relTo, undefined, source);
    return { from: relFrom, to: relTo };
  }

  /**
   * Hapus. Default: SATU rename server-side ke trash (langsung dari sudut pandang
   * agent — satu panggilan, nol token isi file) sehingga masih bisa dipulihkan.
   * permanent=true: hapus langsung dari disk, tanpa trash/backup sama sekali.
   */
  async deletePath(userPath: string, recursive = false, source: "agent" | "ui" = "agent", permanent = false) {
    const abs = await this.safe(userPath);
    const rel = this.rel(abs);
    this.assertWritable(rel, source);
    if (!rel) throw new ToolError("DENIED_PATH", "tidak boleh menghapus root");
    let st;
    try {
      st = await stat(abs);
    } catch {
      throw new ToolError("NOT_FOUND", `path tidak ditemukan: ${rel}`);
    }
    if (st.isDirectory() && !recursive) throw new ToolError("DENIED_PATH", `path adalah direktori; kirim recursive=true untuk menghapus: ${rel}`);
    if (permanent) {
      await this.maybeCheckpoint(rel, abs);
      const { rm } = await import("node:fs/promises");
      await rm(abs, { recursive: st.isDirectory(), force: true });
      this.emit(rel, undefined, source);
      return { path: rel, deleted: true as const };
    }
    await this.maybeCheckpoint(rel, abs);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const trashRel = `.devbridge/trash/${ts}/${rel}`;
    const trashAbs = path.join(this.root, ...trashRel.split("/"));
    await mkdir(path.dirname(trashAbs), { recursive: true });
    await rename(abs, trashAbs);
    await this.opts.checkpoints.noteDeleted(rel, trashRel);
    this.emit(rel, undefined, source);
    return { path: rel, trashedTo: trashRel };
  }

  private async gitignoreFilter(): Promise<(rel: string, isDir: boolean) => boolean> {
    let ig: ReturnType<typeof ignore> | null = null;
    try {
      const raw = await readFile(path.join(this.root, ".gitignore"), "utf8");
      ig = ignore().add(raw);
    } catch {
      ig = null;
    }
    return (rel, isDir) => {
      if (!rel) return false;
      const parts = rel.split("/");
      if (parts.some((p) => SKIP_DIRS.has(p))) return true;
      if (isDenied(rel, this.denylist)) return true;
      if (ig && ig.ignores(isDir ? `${rel}/` : rel)) return true;
      return false;
    };
  }

  async tree(userPath = "", depth = 3, glob?: string): Promise<unknown> {
    const baseAbs = await this.safe(userPath || ".");
    const shouldSkip = await this.gitignoreFilter();
    const walk = async (dir: string, d: number): Promise<unknown> => {
      const rel = this.rel(dir);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return { path: rel || ".", error: "tidak dapat dibaca" };
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const children: unknown[] = [];
      for (const e of entries) {
        const childAbs = path.join(dir, e.name);
        const childRel = this.rel(childAbs);
        if (shouldSkip(childRel, e.isDirectory())) continue;
        if (glob && !e.isDirectory() && !matchGlob(glob, childRel) && !matchGlob(glob, e.name)) continue;
        if (e.isDirectory()) {
          children.push(d < depth ? { name: e.name, path: childRel, type: "dir", children: await walk(childAbs, d + 1) } : { name: e.name, path: childRel, type: "dir" });
        } else {
          children.push({ name: e.name, path: childRel, type: "file" });
        }
      }
      return children;
    };
    if (userPath) {
      try {
        const st = await stat(baseAbs);
        if (!st.isDirectory()) return { path: this.rel(baseAbs), type: "file" };
      } catch {
        throw new ToolError("NOT_FOUND", `path tidak ditemukan: ${userPath}`);
      }
    }
    return { path: userPath || ".", children: await walk(baseAbs, 1) };
  }

  async listFlat(userPath = "", depth = 6): Promise<string[]> {
    const baseAbs = await this.safe(userPath || ".");
    const shouldSkip = await this.gitignoreFilter();
    const out: string[] = [];
    const walk = async (dir: string, d: number) => {
      if (d > depth) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        const rel = this.rel(abs);
        if (shouldSkip(rel, e.isDirectory())) continue;
        if (e.isDirectory()) await walk(abs, d + 1);
        else out.push(rel);
      }
    };
    await walk(baseAbs, 1);
    return out.sort();
  }

  async search(query: string, opts: { path?: string; glob?: string; regex?: boolean; maxResults?: number } = {}): Promise<unknown[]> {
    const max = Math.min(opts.maxResults ?? 50, 500);
    const baseAbs = await this.safe(opts.path ?? ".");
    // Jalur cepat: ripgrep bila tersedia.
    const rgResults = await this.searchWithRipgrep(query, baseAbs, opts);
    if (rgResults) return rgResults.slice(0, max);
    // Fallback JS murni.
    const files = await this.listFlat(opts.path ?? "", 12);
    const results: unknown[] = [];
    const re = opts.regex ? safeRegex(query) : null;
    for (const rel of files) {
      if (opts.glob && !matchGlob(opts.glob, rel)) continue;
      if (results.length >= max) break;
      let raw: string;
      try {
        // Fallback JS tidak membaca file raksasa utuh ke memori (log/render).
        const st = await stat(path.join(this.root, ...rel.split("/")));
        if (st.size > 2_000_000) continue;
        raw = await readFile(path.join(this.root, ...rel.split("/")), "utf8");
      } catch {
        continue;
      }
      if (raw.includes("\0")) continue;
      const lines = raw.split("\n");
      lines.forEach((text, i) => {
        if (results.length >= max) return;
        const hit = re ? re.test(text) : text.includes(query);
        if (hit) results.push({ path: rel, line: i + 1, text: text.trim().slice(0, 200) });
      });
    }
    return results;
  }

  private searchWithRipgrep(query: string, baseAbs: string, opts: { glob?: string; regex?: boolean; maxResults?: number }): Promise<unknown[] | null> {
    return new Promise((resolve) => {
      const args = ["--json", "-n", "--max-count", "200"];
      if (opts.glob) args.push("--glob", opts.glob);
      if (!opts.regex) args.push("--fixed-strings");
      args.push("--", query, baseAbs);
      const exe = process.platform === "win32" ? (resolveCommand("rg.exe") ?? resolveCommand("rg") ?? "rg.exe") : "rg";
      const child = spawn(exe, args, { cwd: this.root, shell: false, env: freshEnv(), windowsHide: true });
      let out = "";
      let overflow = false;
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { child.kill(); } catch { /* abaikan */ }
          resolve(null);
        }
      }, 10_000);
      child.stdout.on("data", (d) => {
        out += d;
        if (out.length > 4_000_000 && !overflow) {
          overflow = true;
          try { child.kill(); } catch { /* abaikan */ }
        }
      });
      child.on("error", () => {
        if (!done) { done = true; clearTimeout(timer); resolve(null); }
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (overflow) return resolve(null); // output rg tak terbatas — jatuh ke fallback JS yang dibatasi
        if (code !== 0 && code !== 1) return resolve(null); // 1 = tidak ada match (tetap pakai hasil kosong di bawah)
        const results: unknown[] = [];
        for (const line of out.split("\n")) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.type === "match") {
              const abs: string = j.data.path.text;
              results.push({ path: this.rel(abs), line: j.data.line_number, text: String(j.data.lines.text).trim().slice(0, 200) });
              if (results.length >= (opts.maxResults ?? 50)) break;
            }
          } catch { /* lewati baris rusak */ }
        }
        // Buang hasil di direktori terlarang/denylist yang mungkin lolos dari rg.
        resolve(results.filter((r: any) => !isDenied(r.path, this.denylist) && !r.path.split("/").some((p: string) => SKIP_DIRS.has(p))));
      });
    });
  }
}

function safeRegex(q: string): RegExp {
  try {
    return new RegExp(q);
  } catch (e: any) {
    throw new ToolError("NO_MATCH", `regex tidak valid: ${e?.message ?? q}`);
  }
}

export { GuardError };
export async function copyBackup(src: string, dest: string) {
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(src, dest);
}
