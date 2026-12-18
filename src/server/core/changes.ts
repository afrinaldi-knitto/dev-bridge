import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { guessMime } from "./fileService.js";
import { isDenied, relPosix, resolveSafeDetailed } from "./pathGuard.js";
import { freshEnv } from "./commandEnv.js";

export type ChangeKind = "created" | "modified" | "deleted";

export interface ChangeEntry {
  path: string;
  kind: ChangeKind;
  isDir: boolean;
  binary: boolean;
  additions: number;
  deletions: number;
  status?: string; // kode git XY bila sumber git
}

export interface ChangesResult {
  source: "git" | "session";
  created: ChangeEntry[];
  modified: ChangeEntry[];
  deleted: ChangeEntry[];
  total: number;
}

export interface DiffResult {
  path: string;
  kind: ChangeKind | "unknown";
  source: "git" | "session";
  binary: boolean;
  unavailable?: string;
  diff: string;
  additions: number;
  deletions: number;
  mime: string;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".devbridge", "dist"]);
const MAX_TEXT_BYTES = 5_000_000;

const TEXT_EXTS = new Set(["txt", "md", "json", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "html", "htm", "css", "scss", "yml", "yaml", "toml", "ini", "cfg", "csv", "xml", "sh", "ps1", "bat", "gitignore", "env", "sql", "rs", "go", "java", "c", "cpp", "h", "vue", "svelte"]);
const BINARY_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "ico", "mp4", "mov", "webm", "mkv", "avi", "mp3", "wav", "ogg", "m4a", "flac", "aac", "pdf", "zip", "gz", "tar", "7z", "exe", "dll", "so", "dylib", "bin", "dat", "woff", "woff2", "ttf", "otf", "eot"]);

function isBinaryPath(rel: string, sample?: Buffer): boolean {
  if (sample && sample.subarray(0, 8192).includes(0)) return true;
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  if (TEXT_EXTS.has(ext)) return false;
  if (BINARY_EXTS.has(ext)) return true;
  const mime = guessMime(rel);
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return true;
  if (mime.startsWith("audio/") || mime.startsWith("video/")) return true;
  if (mime === "application/pdf" || mime === "application/zip") return true;
  // octet-stream tak dikenal: sample tanpa NUL (atau tanpa sample) dianggap teks.
  return false;
}

interface Op { type: " " | "-" | "+"; text: string }

/** Unified diff (3 baris konteks) dari dua teks. Middle besar -> satu blok ganti (tetap valid). */
export function unifiedDiff(oldText: string, newText: string, relPath: string): string {
  const split = (t: string) => {
    const arr = t.split("\n");
    if (arr.length && arr[arr.length - 1] === "") arr.pop();
    return arr;
  };
  const a = split(oldText);
  const b = split(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ type: " ", text: a[i]! });
  if (am.length * bm.length <= 4_000_000) {
    // LCS DP untuk middle
    const rows = am.length + 1;
    const cols = bm.length + 1;
    const dp = new Uint32Array(rows * cols);
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        dp[i * cols + j] = am[i] === bm[j] ? dp[(i + 1) * cols + j + 1]! + 1 : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < am.length && j < bm.length) {
      if (am[i] === bm[j]) { ops.push({ type: " ", text: am[i]! }); i++; j++; }
      else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) { ops.push({ type: "-", text: am[i]! }); i++; }
      else { ops.push({ type: "+", text: bm[j]! }); j++; }
    }
    while (i < am.length) { ops.push({ type: "-", text: am[i]! }); i++; }
    while (j < bm.length) { ops.push({ type: "+", text: bm[j]! }); j++; }
  } else {
    for (const t of am) ops.push({ type: "-", text: t });
    for (const t of bm) ops.push({ type: "+", text: t });
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push({ type: " ", text: a[i]! });

  // Kelompokkan ke hunk dengan 3 baris konteks.
  const changedIdx = ops.map((o, i) => (o.type === " " ? -1 : i)).filter((i) => i >= 0);
  if (!changedIdx.length) return "";
  const hunks: [number, number][] = [];
  let hs = Math.max(0, changedIdx[0]! - 3);
  let he = Math.min(ops.length - 1, changedIdx[0]! + 3);
  for (let k = 1; k < changedIdx.length; k++) {
    const ci = changedIdx[k]!;
    if (ci - 3 > he + 1) {
      hunks.push([hs, he]);
      hs = Math.max(0, ci - 3);
    }
    he = Math.min(ops.length - 1, ci + 3);
  }
  hunks.push([hs, he]);

  // Nomor baris lama/baru per posisi op.
  const oldNo: number[] = [];
  const newNo: number[] = [];
  let on = 0, nn = 0;
  for (const o of ops) {
    oldNo.push(on + 1);
    newNo.push(nn + 1);
    if (o.type !== "+") on++;
    if (o.type !== "-") nn++;
  }

  const out: string[] = [
    `diff --git a/${relPath} b/${relPath}`,
    oldText ? `--- a/${relPath}` : "--- /dev/null",
    newText ? `+++ b/${relPath}` : "+++ /dev/null",
  ];
  for (const [s, e] of hunks) {
    const hOld = oldNo[s]!;
    const hNew = newNo[s]!;
    const hOldCount = ops.slice(s, e + 1).filter((o) => o.type !== "+").length;
    const hNewCount = ops.slice(s, e + 1).filter((o) => o.type !== "-").length;
    out.push(`@@ -${hOld},${hOldCount} +${hNew},${hNewCount} @@`);
    for (let i = s; i <= e; i++) out.push(`${ops[i]!.type}${ops[i]!.text}`);
  }
  return out.join("\n") + "\n";
}

export function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0, deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

interface BaselineEntry { size: number; mtimeMs: number; isDir: boolean }

export class ChangeService {
  private baseline: Map<string, BaselineEntry> | null = null;
  private baselinePromise: Promise<Map<string, BaselineEntry>> | null = null;
  private gitRepoCache: boolean | null = null;

  constructor(
    private root: string,
    private denylist: string[],
  ) {}

  private runGit(args: string[]): Promise<{ stdout: string; code: number }> {
    return new Promise((resolve) => {
      execFile("git", args, { cwd: this.root, maxBuffer: 8_000_000, env: freshEnv(), windowsHide: true }, (err, stdout) => {
        resolve({ stdout: String(stdout ?? ""), code: err ? ((err as any).code === "ENOENT" ? -1 : 1) : 0 });
      });
    });
  }

  async isGitRepo(): Promise<boolean> {
    if (this.gitRepoCache !== null) return this.gitRepoCache;
    const r = await this.runGit(["rev-parse", "--is-inside-work-tree"]);
    this.gitRepoCache = r.code === 0 && r.stdout.trim() === "true";
    return this.gitRepoCache;
  }

  private async walk(): Promise<Map<string, BaselineEntry>> {
    const out = new Map<string, BaselineEntry>();
    const rec = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        const rel = relPosix(this.root, abs);
        if (isDenied(rel, this.denylist)) continue;
        try {
          const st = await stat(abs);
          out.set(rel, { size: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() });
        } catch {
          continue;
        }
        if (e.isDirectory()) await rec(abs);
      }
    };
    await rec(this.root);
    return out;
  }

  captureBaseline(): Promise<Map<string, BaselineEntry>> {
    if (!this.baselinePromise) {
      this.baselinePromise = this.walk().then((m) => {
        this.baseline = m;
        return m;
      });
    }
    return this.baselinePromise;
  }

  async resetBaseline(): Promise<void> {
    this.baseline = null;
    this.baselinePromise = null;
    await this.captureBaseline();
  }

  private async readTextCapped(abs: string): Promise<{ text: string; binary: boolean } | null> {
    try {
      const st = await stat(abs);
      if (st.size > MAX_TEXT_BYTES) return { text: "", binary: true };
      const buf = await readFile(abs);
      if (isBinaryPath(abs, buf)) return { text: "", binary: true };
      return { text: buf.toString("utf8"), binary: false };
    } catch {
      return null;
    }
  }

  private async lineCount(abs: string, rel: string): Promise<{ additions: number; binary: boolean }> {
    const r = await this.readTextCapped(abs);
    if (!r || r.binary) return { additions: 0, binary: true };
    if (!r.text) return { additions: 0, binary: isBinaryPath(rel) };
    const n = r.text.split("\n").length - (r.text.endsWith("\n") ? 1 : 0);
    return { additions: n, binary: false };
  }

  /** Konten lama dari checkpoint terbaru (bila ada) untuk mode sesi. */
  private async checkpointOldText(rel: string): Promise<string | null> {
    const dir = path.join(this.root, ".devbridge", "backups");
    let names: string[] = [];
    try {
      names = (await readdir(dir)).sort().reverse();
    } catch {
      return null;
    }
    for (const n of names) {
      const p = path.join(dir, n, "files", ...rel.split("/"));
      try {
        const st = await stat(p);
        if (st.size > MAX_TEXT_BYTES) return null;
        return await readFile(p, "utf8");
      } catch {
        continue;
      }
    }
    return null;
  }

  async listChanges(): Promise<ChangesResult> {
    if (await this.isGitRepo()) return this.gitChanges();
    return this.sessionChanges();
  }

  private async gitChanges(): Promise<ChangesResult> {
    const created: ChangeEntry[] = [];
    const modified: ChangeEntry[] = [];
    const deleted: ChangeEntry[] = [];
    const status = await this.runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const numstat = await this.runGit(["diff", "--numstat", "HEAD"]);
    const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
    for (const line of numstat.stdout.split("\n")) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const p = parts.slice(2).join("\t");
      stats.set(p, { additions: parts[0] === "-" ? 0 : Number(parts[0]) || 0, deletions: parts[1] === "-" ? 0 : Number(parts[1]) || 0, binary: parts[0] === "-" });
    }
    const tokens = status.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.length < 4) continue;
      const xy = tok.slice(0, 2);
      const p = tok.slice(3);
      if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++; // token berikutnya = path asal
      if (!p || p.startsWith(".devbridge/") || isDenied(p, this.denylist)) continue;
      const abs = path.join(this.root, ...p.split("/"));
      const isDirEntry = p.endsWith("/");
      let kind: ChangeKind;
      if (xy === "??") kind = "created";
      else if (xy.includes("D")) kind = "deleted";
      else kind = "modified";
      let additions = 0, deletions = 0, binary = isBinaryPath(p);
      const st2 = stats.get(p);
      if (st2) { additions = st2.additions; deletions = st2.deletions; binary = st2.binary; }
      else if (kind === "created" && !isDirEntry) {
        const lc = await this.lineCount(abs, p);
        additions = lc.additions;
        binary = lc.binary;
      }
      const entry: ChangeEntry = { path: p, kind, isDir: isDirEntry, binary, additions, deletions, status: xy };
      if (kind === "created") created.push(entry);
      else if (kind === "deleted") deleted.push(entry);
      else modified.push(entry);
    }
    const byPath = (a: ChangeEntry, b: ChangeEntry) => a.path.localeCompare(b.path);
    created.sort(byPath); modified.sort(byPath); deleted.sort(byPath);
    return { source: "git", created, modified, deleted, total: created.length + modified.length + deleted.length };
  }

  private async sessionChanges(): Promise<ChangesResult> {
    const base = await this.captureBaseline();
    const now = await this.walk();
    const created: ChangeEntry[] = [];
    const modified: ChangeEntry[] = [];
    const deleted: ChangeEntry[] = [];
    for (const [rel, cur] of now) {
      const old = base.get(rel);
      const abs = path.join(this.root, ...rel.split("/"));
      if (!old) {
        let additions = 0, binary = false;
        if (!cur.isDir) {
          const lc = await this.lineCount(abs, rel);
          additions = lc.additions; binary = lc.binary;
        }
        created.push({ path: rel, kind: "created", isDir: cur.isDir, binary, additions, deletions: 0 });
      } else if (cur.isDir !== old.isDir || cur.size !== old.size || cur.mtimeMs !== old.mtimeMs) {
        let additions = 0, deletions = 0, binary = false;
        if (!cur.isDir) {
          const curText = await this.readTextCapped(abs);
          binary = curText?.binary ?? isBinaryPath(rel);
          if (curText && !binary) {
            const oldText = await this.checkpointOldText(rel);
            if (oldText !== null) {
              const st = diffStats(unifiedDiff(oldText, curText.text, rel));
              additions = st.additions; deletions = st.deletions;
            }
          }
        }
        modified.push({ path: rel, kind: "modified", isDir: cur.isDir, binary, additions, deletions });
      }
    }
    for (const [rel, old] of base) {
      if (now.has(rel)) continue;
      let deletions = 0, binary = isBinaryPath(rel);
      if (!old.isDir) {
        const oldText = await this.checkpointOldText(rel);
        if (oldText !== null) deletions = diffStats(unifiedDiff(oldText, "", rel)).deletions;
      }
      deleted.push({ path: rel, kind: "deleted", isDir: old.isDir, binary, additions: 0, deletions });
    }
    const byPath = (a: ChangeEntry, b: ChangeEntry) => a.path.localeCompare(b.path);
    created.sort(byPath); modified.sort(byPath); deleted.sort(byPath);
    return { source: "session", created, modified, deleted, total: created.length + modified.length + deleted.length };
  }

  async getDiff(userPath: string): Promise<DiffResult> {
    const { abs, realRoot } = await resolveSafeDetailed(this.root, userPath, this.denylist);
    const rel = relPosix(realRoot, abs);
    const mime = guessMime(rel);
    const exists = await stat(abs).then(() => true).catch(() => false);
    const git = await this.isGitRepo();

    if (git) {
      const pathForGit = rel;
      const headHas = (await this.runGit(["cat-file", "-e", `HEAD:${pathForGit}`])).code === 0;
      if (!exists && !headHas) {
        return { path: rel, kind: "unknown", source: "git", binary: false, unavailable: "File tidak ada di working tree maupun di HEAD.", diff: "", additions: 0, deletions: 0, mime };
      }
      if (!headHas && exists) {
        // File baru (untracked) -> semua baris adalah tambahan.
        if (isBinaryPath(rel)) {
          const st = await stat(abs);
          return { path: rel, kind: "created", source: "git", binary: true, unavailable: `File biner baru (${st.size} byte) — tidak ada diff teks.`, diff: "", additions: 0, deletions: 0, mime };
        }
        const cur = await this.readTextCapped(abs);
        const diff = unifiedDiff("", cur?.text ?? "", rel);
        const st = diffStats(diff);
        return { path: rel, kind: "created", source: "git", binary: false, diff, ...st, mime };
      }
      const d = await this.runGit(["diff", "HEAD", "--no-color", "--unified=3", "--", pathForGit]);
      const st = diffStats(d.stdout);
      const binary = isBinaryPath(rel) || /^Binary files .* differ$/m.test(d.stdout);
      const kind: ChangeKind = !exists ? "deleted" : d.stdout ? "modified" : "modified";
      return { path: rel, kind, source: "git", binary, diff: binary ? "" : d.stdout, unavailable: binary ? "File biner berubah — tidak ada diff teks." : undefined, ...st, mime };
    }

    // Mode sesi (non-git)
    const base = await this.captureBaseline();
    const inBase = base.has(rel);
    if (!exists && inBase) {
      const oldText = await this.checkpointOldText(rel);
      if (oldText === null) return { path: rel, kind: "deleted", source: "session", binary: isBinaryPath(rel), unavailable: "File dihapus; konten lamanya tidak tersedia (bukan repo git dan tidak ada backup checkpoint).", diff: "", additions: 0, deletions: 0, mime };
      const diff = unifiedDiff(oldText, "", rel);
      return { path: rel, kind: "deleted", source: "session", binary: false, diff, ...diffStats(diff), mime };
    }
    if (exists && !inBase) {
      if (isBinaryPath(rel)) {
        const st = await stat(abs);
        return { path: rel, kind: "created", source: "session", binary: true, unavailable: `File biner baru (${st.size} byte) — tidak ada diff teks.`, diff: "", additions: 0, deletions: 0, mime };
      }
      const cur = await this.readTextCapped(abs);
      const diff = unifiedDiff("", cur?.text ?? "", rel);
      return { path: rel, kind: "created", source: "session", binary: false, diff, ...diffStats(diff), mime };
    }
    if (exists && inBase) {
      if (isBinaryPath(rel)) return { path: rel, kind: "modified", source: "session", binary: true, unavailable: "File biner berubah — tidak ada diff teks.", diff: "", additions: 0, deletions: 0, mime };
      const oldText = await this.checkpointOldText(rel);
      if (oldText === null) return { path: rel, kind: "modified", source: "session", binary: false, unavailable: "Konten lama tidak tersedia (bukan repo git dan tidak ada backup checkpoint untuk file ini). Aktifkan autoCheckpoint untuk diff sesi, atau inisialisasi git.", diff: "", additions: 0, deletions: 0, mime };
      const cur = await this.readTextCapped(abs);
      const diff = unifiedDiff(oldText, cur?.text ?? "", rel);
      return { path: rel, kind: "modified", source: "session", binary: false, diff, ...diffStats(diff), mime };
    }
    return { path: rel, kind: "unknown", source: "session", binary: false, unavailable: "File tidak ditemukan di working tree maupun baseline sesi.", diff: "", additions: 0, deletions: 0, mime };
  }
}
