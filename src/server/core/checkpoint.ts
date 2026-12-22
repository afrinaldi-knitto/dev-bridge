import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import ignorePkg from "ignore";
import { ToolError, resolveSafeDetailed } from "./pathGuard.js";
import { atomicWrite } from "./atomicWrite.js";

// `ignore` memakai export gaya CJS; normalisasi agar aman di ESM/NodeNext.
const ignore: any = (ignorePkg as any)?.default ?? (ignorePkg as any);

/**
 * Checkpoint = backup per-file ke .devbridge/backups/<id>/ (+ files/ + manifest.json).
 * Cukup untuk rollback setiap mutasi agent dan tidak bergantung pada repo git.
 *
 * Keamanan: id checkpoint dan setiap path di manifest DIVALIDASI sebelum dipakai —
 * manifest buatan (checkpoint_id hasil rekayasa agent) tidak boleh menunjuk keluar root.
 */
export interface CheckpointManifest {
  id: string;
  createdAt: string;
  backups: string[]; // relPath yang dicadangkan (isi semula ada)
  created: string[]; // relPath yang dibuat agent (restore = hapus)
  deleted: { rel: string; trash: string }[]; // restore = kembalikan dari trash
  /** true bila manifest adalah snapshot SELURUH project (restore juga menyapu file baru). */
  fullSnapshot?: boolean;
  /** File yang sengaja tidak disalin saat snapshot karena melebihi batas ukuran. */
  skippedLarge?: string[];
  /** Metadata workplan & lapis checkpoint (opsional, kompatibel mundur). */
  taskId?: string;
  stepId?: string;
  kind?: "session" | "baseline" | "milestone" | "freeze" | "manual";
  label?: string;
}

/** Direktori yang tidak pernah ikut snapshot/sweep (artefak besar & status server sendiri). */
const HARD_SKIP_DIRS = new Set([
  ".git", "node_modules", ".devbridge", "dist",
  ".venv", "venv", "__pycache__", ".next", ".cache", ".tox", "coverage",
  ".mypy_cache", ".pytest_cache", ".turbo",
]);

const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_WALK_FILES = 200_000;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function assertValidCheckpointId(id: string): void {
  if (!ID_RE.test(id ?? "") || id.includes("..")) {
    throw new ToolError("INVALID_CHECKPOINT", `checkpoint_id tidak valid: ${JSON.stringify(id)}`);
  }
}

function assertSafeRel(rel: unknown, what = "path"): string {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
    throw new ToolError("INVALID_CHECKPOINT", `${what} tidak valid di manifest checkpoint: ${JSON.stringify(rel)}`);
  }
  const segs = rel.split("/");
  if (segs.some((s) => s === ".." || s === "" || s === ".")) {
    throw new ToolError("INVALID_CHECKPOINT", `${what} di manifest checkpoint mengandung traversal: ${JSON.stringify(rel)}`);
  }
  if (segs[0] === ".devbridge" || segs[0] === "node_modules") {
    throw new ToolError("INVALID_CHECKPOINT", `${what} di manifest checkpoint dilarang: ${JSON.stringify(rel)}`);
  }
  return rel;
}

function assertSafeTrashRel(rel: unknown): string {
  // Trash path memang berawalan .devbridge/trash/ — validasi segmen sendiri,
  // bukan lewat assertSafeRel yang menolak prefix .devbridge.
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
    throw new ToolError("INVALID_CHECKPOINT", `trash path tidak valid di manifest checkpoint: ${JSON.stringify(rel)}`);
  }
  const segs = rel.split("/");
  if (segs[0] !== ".devbridge" || segs[1] !== "trash" || segs.length < 3 || segs.some((s) => s === ".." || s === "" || s === ".")) {
    throw new ToolError("INVALID_CHECKPOINT", `trash path di manifest harus di bawah .devbridge/trash/: ${JSON.stringify(rel)}`);
  }
  return rel;
}

export class CheckpointStore {
  private sessionId: string | null = null;
  private lastMutationAt = 0;
  private taskCheckpoints = new Map<string, string>();
  constructor(private root: string, private maxTotalBytes = 2 * 1024 * 1024 * 1024) {}

  /** Antrean serial: read-modify-write manifest tidak pernah berjalan bersamaan. */
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }
  private dir() {
    return path.join(this.root, ".devbridge", "backups");
  }
  private cpDir(id: string) {
    return path.join(this.dir(), id);
  }
  private filesDir(id: string) {
    return path.join(this.cpDir(id), "files");
  }
  private manifestPath(id: string) {
    return path.join(this.cpDir(id), "manifest.json");
  }

  private newId(): string {
    return new Date().toISOString().replace(/[:.]/g, "-");
  }

  private validateManifest(m: CheckpointManifest): CheckpointManifest {
    assertValidCheckpointId(m.id);
    if (!Array.isArray(m.backups) || !Array.isArray(m.created) || !Array.isArray(m.deleted)) {
      throw new ToolError("INVALID_CHECKPOINT", "manifest checkpoint rusak (backups/created/deleted bukan array)");
    }
    m.backups = m.backups.map((r) => assertSafeRel(r, "backups"));
    m.created = m.created.map((r) => assertSafeRel(r, "created"));
    m.deleted = m.deleted.map((d) => ({ rel: assertSafeRel(d?.rel, "deleted"), trash: assertSafeTrashRel(d?.trash) }));
    if (m.skippedLarge) m.skippedLarge = m.skippedLarge.map((r) => assertSafeRel(r, "skippedLarge"));
    if (m.taskId !== undefined && (typeof m.taskId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(m.taskId))) delete m.taskId;
    if (m.stepId !== undefined && (typeof m.stepId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(m.stepId))) delete m.stepId;
    if (m.kind !== undefined && !["session", "baseline", "milestone", "freeze", "manual"].includes(m.kind)) delete m.kind;
    if (m.label !== undefined && typeof m.label !== "string") delete m.label;
    return m;
  }

  async readManifest(id: string): Promise<CheckpointManifest> {
    assertValidCheckpointId(id);
    const raw = JSON.parse(await readFile(this.manifestPath(id), "utf8")) as CheckpointManifest;
    return this.validateManifest(raw);
  }
  private async writeManifest(m: CheckpointManifest) {
    this.validateManifest(m);
    await mkdir(this.cpDir(m.id), { recursive: true });
    // Atomik: pembaca tidak pernah melihat manifest setengah jadi.
    await atomicWrite(this.manifestPath(m.id), JSON.stringify(m, null, 2));
  }

  /** Salin satu file ke dalam backup; kembalikan false bila dilewati (terlalu besar). */
  private async copyIntoBackup(id: string, relPosix: string, absSrc: string): Promise<boolean> {
    try {
      const st = await stat(absSrc);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return false;
    } catch {
      return false;
    }
    const dest = path.join(this.filesDir(id), ...relPosix.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(absSrc, dest);
    return true;
  }

  /** Snapshot isi direktori ke backup sebagai file-file individual di `backups`. */
  private async backupDirectory(id: string, relPosix: string, absDir: string, into: string[]): Promise<void> {
    let count = 0;
    const walk = async (dir: string, relBase: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (count > MAX_WALK_FILES) return;
        if (e.isSymbolicLink()) continue;
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (HARD_SKIP_DIRS.has(e.name)) continue;
          await walk(abs, rel);
        } else if (e.isFile()) {
          count++;
          if (!into.includes(rel) && (await this.copyIntoBackup(id, rel, abs))) into.push(rel);
        }
      }
    };
    await walk(absDir, relPosix);
  }

  /** Checkpoint sesi: dipakai ulang bila mutasi terakhir < 30 detik lalu. */
  async ensureSessionCheckpoint(relPosix: string, absPath: string): Promise<string> {
    return this.serial(() => this.ensureSessionCheckpointLocked(relPosix, absPath));
  }

  private async ensureSessionCheckpointLocked(relPosix: string, absPath: string): Promise<string> {
    if (!relPosix || relPosix === ".") return this.sessionId ?? (await this.createManualLocked()); // root selalu ada
    assertSafeRel(relPosix);
    const now = Date.now();
    if (!this.sessionId || now - this.lastMutationAt > 30_000) {
      this.sessionId = this.newId();
      await this.writeManifest({ id: this.sessionId, createdAt: new Date().toISOString(), backups: [], created: [], deleted: [] });
    }
    this.lastMutationAt = now;
    const m = await this.readManifest(this.sessionId);
    let st: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      st = await stat(absPath);
    } catch {
      st = null;
    }
    if (st?.isDirectory()) {
      await this.backupDirectory(m.id, relPosix, absPath, m.backups);
      await this.writeManifest(m);
    } else if (st?.isFile()) {
      if (!m.backups.includes(relPosix) && (await this.copyIntoBackup(m.id, relPosix, absPath))) {
        m.backups.push(relPosix);
        await this.writeManifest(m);
      }
    } else if (!m.created.includes(relPosix) && !m.backups.includes(relPosix)) {
      m.created.push(relPosix);
      await this.writeManifest(m);
    }
    return m.id;
  }

  /**
   * Checkpoint inkremental terikat workplan (satu checkpoint per taskId):
   * menyimpan isi asli setiap file SEBELUM mutasi pertama dalam tugas itu,
   * tanpa terpecah setiap 30 detik. Aman bila chat terputus di tengah tugas.
   */
  async ensureTaskCheckpoint(taskId: string, stepId: string | undefined, relPosix: string, absPath: string): Promise<string> {
    return this.serial(() => this.ensureTaskCheckpointLocked(taskId, stepId, relPosix, absPath));
  }

  private async ensureTaskCheckpointLocked(taskId: string, stepId: string | undefined, relPosix: string, absPath: string): Promise<string> {
    if (!relPosix || relPosix === ".") return this.createManualLocked();
    assertSafeRel(relPosix);
    const safeTaskId = /^[A-Za-z0-9_-]{1,64}$/.test(taskId) ? taskId : undefined;
    const safeStepId = stepId && /^[A-Za-z0-9_-]{1,64}$/.test(stepId) ? stepId : undefined;
    let id = safeTaskId ? this.taskCheckpoints.get(safeTaskId) : undefined;
    let m: CheckpointManifest | null = null;
    if (id) {
      try { m = await this.readManifest(id); } catch { m = null; id = undefined; }
    }
    if (!id || !m) {
      id = `${this.newId()}-t`;
      m = {
        id,
        createdAt: new Date().toISOString(),
        backups: [],
        created: [],
        deleted: [],
        kind: "session",
        taskId: safeTaskId,
        stepId: safeStepId,
        label: safeTaskId ? `Backup inkremental task ${safeTaskId.slice(0, 8)}` : undefined,
      };
      await this.writeManifest(m);
      if (safeTaskId) this.taskCheckpoints.set(safeTaskId, id);
    }
    // Selaraskan sessionId agar noteCreated/noteDeleted ikut tercatat ke checkpoint task ini.
    this.sessionId = m.id;
    this.lastMutationAt = Date.now();
    let st: Awaited<ReturnType<typeof stat>> | null = null;
    try { st = await stat(absPath); } catch { st = null; }
    if (st?.isDirectory()) {
      await this.backupDirectory(m.id, relPosix, absPath, m.backups);
      await this.writeManifest(m);
    } else if (st?.isFile()) {
      if (!m.backups.includes(relPosix) && (await this.copyIntoBackup(m.id, relPosix, absPath))) {
        m.backups.push(relPosix);
        await this.writeManifest(m);
      }
    } else if (!m.created.includes(relPosix) && !m.backups.includes(relPosix)) {
      m.created.push(relPosix);
      await this.writeManifest(m);
    }
    return m.id;
  }

  /**
   * Backup delta daftar file spesifik (dipakai untuk:
   * - baseline file dirty di repo Git sebelum begin_task mulai
   * - milestone hijau saat step workplan selesai
   * - snapshot freeze saat idle/shutdown/project_switch).
   */
  async backupFileList(
    relPaths: string[],
    meta: { taskId?: string; stepId?: string; kind: "baseline" | "milestone" | "freeze"; label?: string },
  ): Promise<{ id: string; files: number; skippedLarge: string[] }> {
    return this.serial(() => this.backupFileListLocked(relPaths, meta));
  }

  private async backupFileListLocked(
    relPaths: string[],
    meta: { taskId?: string; stepId?: string; kind: "baseline" | "milestone" | "freeze"; label?: string },
  ): Promise<{ id: string; files: number; skippedLarge: string[] }> {
    const unique = [...new Set(relPaths.filter((r) => typeof r === "string" && r && r !== "."))];
    const id = `${this.newId()}-${meta.kind[0]}`;
    const m: CheckpointManifest = {
      id,
      createdAt: new Date().toISOString(),
      backups: [],
      created: [],
      deleted: [],
      kind: meta.kind,
      taskId: meta.taskId && /^[A-Za-z0-9_-]{1,64}$/.test(meta.taskId) ? meta.taskId : undefined,
      stepId: meta.stepId && /^[A-Za-z0-9_-]{1,64}$/.test(meta.stepId) ? meta.stepId : undefined,
      label: meta.label ? meta.label.slice(0, 120) : undefined,
    };
    const skippedLarge: string[] = [];
    let totalBytes = 0;
    for (const rel of unique) {
      let safeRel: string;
      try { safeRel = assertSafeRel(rel); } catch { continue; }
      const segs = safeRel.split("/");
      if (segs.some((s) => HARD_SKIP_DIRS.has(s))) continue;
      let abs: string;
      try { abs = (await resolveSafeDetailed(this.root, safeRel, [])).abs; } catch { continue; }
      const st = await stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      if (st.size > MAX_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_BYTES) {
        skippedLarge.push(safeRel);
        continue;
      }
      if (await this.copyIntoBackup(id, safeRel, abs)) {
        m.backups.push(safeRel);
        totalBytes += st.size;
      }
    }
    if (skippedLarge.length) m.skippedLarge = skippedLarge;
    await this.writeManifest(m);
    await this.pruneLocked().catch(() => {});
    return { id, files: m.backups.length, skippedLarge };
  }

  /** Catat file yang baru dibuat sebagai hasil operasi (mis. tujuan move_path). */
  async noteCreated(relPosix: string): Promise<void> {
    return this.serial(() => this.noteCreatedLocked(relPosix));
  }

  private async noteCreatedLocked(relPosix: string): Promise<void> {
    if (!relPosix || relPosix === ".") return;
    assertSafeRel(relPosix);
    if (!this.sessionId) return;
    try {
      const m = await this.readManifest(this.sessionId);
      if (!m.backups.includes(relPosix) && !m.created.includes(relPosix)) {
        m.created.push(relPosix);
        await this.writeManifest(m);
      }
    } catch {
      /* checkpoint mungkin belum dibuat */
    }
  }

  async noteDeleted(relPosix: string, trashRel: string) {
    return this.serial(() => this.noteDeletedLocked(relPosix, trashRel));
  }

  private async noteDeletedLocked(relPosix: string, trashRel: string) {
    assertSafeRel(relPosix);
    assertSafeTrashRel(trashRel);
    if (!this.sessionId) return;
    try {
      const m = await this.readManifest(this.sessionId);
      m.deleted.push({ rel: relPosix, trash: trashRel });
      await this.writeManifest(m);
    } catch {
      /* checkpoint mungkin belum dibuat */
    }
  }

  async createManual(): Promise<string> {
    return this.serial(() => this.createManualLocked());
  }

  private async createManualLocked(): Promise<string> {
    const id = this.newId();
    await this.writeManifest({ id, createdAt: new Date().toISOString(), backups: [], created: [], deleted: [] });
    this.sessionId = id;
    this.lastMutationAt = Date.now();
    return id;
  }

  private async gitignoreInstance(): Promise<any | null> {
    try {
      const raw = await readFile(path.join(this.root, ".gitignore"), "utf8");
      return ignore().add(raw);
    } catch {
      return null;
    }
  }

  /**
   * Snapshot SELURUH project sekarang (dipakai git_checkpoint & tombol UI):
   * menghormati .gitignore + daftar skip artefak, dengan batas ukuran per-file
   * dan total. Nol token karena isinya tidak pernah dikirim ke agent.
   */
  async snapshotAll(): Promise<{ id: string; files: number; skippedLarge: string[]; bytes: number }> {
    return this.serial(() => this.snapshotAllLocked());
  }

  private async snapshotAllLocked(): Promise<{ id: string; files: number; skippedLarge: string[]; bytes: number }> {
    const id = await this.createManualLocked();
    const m = await this.readManifest(id);
    m.fullSnapshot = true;
    const skippedLarge: string[] = [];
    let totalBytes = 0;
    let fileCount = 0;
    const ig = await this.gitignoreInstance();
    const walk = async (dir: string, relBase: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (HARD_SKIP_DIRS.has(e.name)) continue;
          if (ig && ig.ignores(`${rel}/`)) continue;
          await walk(abs, rel);
        } else if (e.isFile()) {
          if (ig && ig.ignores(rel)) continue;
          if (++fileCount > MAX_WALK_FILES) return;
          let size = 0;
          try { size = (await stat(abs)).size; } catch { continue; }
          if (size > MAX_FILE_BYTES || totalBytes + size > MAX_TOTAL_BYTES) {
            skippedLarge.push(rel);
            continue;
          }
          const dest = path.join(this.filesDir(id), ...rel.split("/"));
          await mkdir(path.dirname(dest), { recursive: true });
          await copyFile(abs, dest);
          m.backups.push(rel);
          totalBytes += size;
        }
      }
    };
    await walk(this.root, "");
    m.skippedLarge = skippedLarge;
    await this.writeManifest(m);
    await this.pruneLocked().catch(() => {});
    return { id, files: m.backups.length, skippedLarge, bytes: totalBytes };
  }

  /** Retensi: simpan `keep` checkpoint terbaru, buang trash lebih tua dari `maxTrashAgeMs`. */
  async prune(opts: { keep?: number; maxTrashAgeMs?: number } = {}): Promise<{ removedCheckpoints: number; removedTrash: number }> {
    return this.serial(() => this.pruneLocked(opts));
  }

  private async pruneLocked(opts: { keep?: number; maxTrashAgeMs?: number } = {}): Promise<{ removedCheckpoints: number; removedTrash: number }> {
    const keep = opts.keep ?? 20;
    const maxTrashAgeMs = opts.maxTrashAgeMs ?? 30 * 24 * 3600 * 1000;
    let removedCheckpoints = 0;
    try {
      const names = (await readdir(this.dir())).sort().reverse();
      for (const name of names.slice(keep)) {
        if (!ID_RE.test(name)) continue;
        await rm(path.join(this.dir(), name), { recursive: true, force: true }).catch(() => {});
        removedCheckpoints++;
      }
    } catch {
      /* belum ada backup */
    }
    // Batas total ukuran backup: buang yang tertua sampai di bawah batas.
    try {
      const dirSize = async (dir: string): Promise<number> => {
        let total = 0;
        const stack = [dir];
        while (stack.length) {
          const d = stack.pop()!;
          for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) stack.push(p);
            else if (e.isFile()) total += (await stat(p).catch(() => null))?.size ?? 0;
          }
        }
        return total;
      };
      const names = (await readdir(this.dir())).filter((n) => ID_RE.test(n)).sort().reverse(); // terbaru dulu
      const sizes = new Map<string, number>();
      let total = 0;
      for (const name of names) {
        const sz = await dirSize(path.join(this.dir(), name));
        sizes.set(name, sz);
        total += sz;
      }
      for (let i = names.length - 1; i >= 0 && total > this.maxTotalBytes; i--) {
        const name = names[i]!;
        await rm(path.join(this.dir(), name), { recursive: true, force: true }).catch(() => {});
        total -= sizes.get(name) ?? 0;
        removedCheckpoints++;
      }
    } catch {
      /* abaikan */
    }
    let removedTrash = 0;
    const cutoff = new Date(Date.now() - maxTrashAgeMs).toISOString().replace(/[:.]/g, "-");
    try {
      const trashRoot = path.join(this.root, ".devbridge", "trash");
      for (const name of await readdir(trashRoot)) {
        if (name < cutoff) {
          await rm(path.join(trashRoot, name), { recursive: true, force: true }).catch(() => {});
          removedTrash++;
        }
      }
    } catch {
      /* belum ada trash */
    }
    return { removedCheckpoints, removedTrash };
  }

  async list(): Promise<CheckpointManifest[]> {
    try {
      const names = (await readdir(this.dir())).sort().reverse();
      const out: CheckpointManifest[] = [];
      for (const n of names) {
        if (!ID_RE.test(n)) continue;
        try {
          out.push(await this.readManifest(n));
        } catch {
          /* manifest tidak valid/rusak — lewati, jangan tampilkan */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** File-file project saat ini yang ikut aturan snapshot yang sama (untuk sweep restore penuh). */
  private async currentProjectFiles(): Promise<string[]> {
    const ig = await this.gitignoreInstance();
    const out: string[] = [];
    const walk = async (dir: string, relBase: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (out.length > MAX_WALK_FILES || e.isSymbolicLink()) continue;
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (HARD_SKIP_DIRS.has(e.name)) continue;
          if (ig && ig.ignores(`${rel}/`)) continue;
          await walk(abs, rel);
        } else if (e.isFile()) {
          if (ig && ig.ignores(rel)) continue;
          out.push(rel);
        }
      }
    };
    await walk(this.root, "");
    return out;
  }

  private async copyTree(src: string, dest: string): Promise<void> {
    const st = await stat(src).catch(() => null);
    if (!st) return;
    if (st.isDirectory()) {
      await mkdir(dest, { recursive: true });
      for (const e of await readdir(src, { withFileTypes: true }).catch(() => [])) {
        await this.copyTree(path.join(src, e.name), path.join(dest, e.name));
      }
      return;
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(src, dest);
  }

  async restore(id: string): Promise<{ restored: string[]; removed: string[]; swept?: number }> {
    return this.serial(() => this.restoreLocked(id));
  }

  private async restoreLocked(id: string): Promise<{ restored: string[]; removed: string[]; swept?: number }> {
    const m = await this.readManifest(id); // tervalidasi: id + semua rel aman
    const restored: string[] = [];

    // 1) Kembalikan file yang dihapus (dari trash) lebih dulu.
    for (const d of m.deleted) {
      const src = path.join(this.root, ...d.trash.split("/"));
      try {
        const dest = (await resolveSafeDetailed(this.root, d.rel, [])).abs;
        await rm(dest, { recursive: true, force: true });
        await mkdir(path.dirname(dest), { recursive: true });
        await rename(src, dest);
        restored.push(d.rel);
      } catch {
        /* sudah tidak ada di trash */
      }
    }

    // 2) Kembalikan isi lama semua file yang di-backup.
    for (const rel of m.backups) {
      const src = path.join(this.filesDir(m.id), ...rel.split("/"));
      // Path asli: symlink di dalam root yang menunjuk keluar ditolak di sini.
      const dest = (await resolveSafeDetailed(this.root, rel, [])).abs;
      const srcStat = await stat(src).catch(() => null);
      if (!srcStat) continue;
      await mkdir(path.dirname(dest), { recursive: true });
      await this.copyTree(src, dest);
      restored.push(rel);
    }

    // 3) Hapus file yang dibuat setelah checkpoint sesi.
    const removed: string[] = [];
    for (const rel of m.created) {
      try {
        const dest = (await resolveSafeDetailed(this.root, rel, [])).abs;
        await rm(dest, { recursive: true, force: true });
        removed.push(rel);
      } catch {
        /* abaikan */
      }
    }

    // 4) Snapshot penuh: sapu file yang muncul SETELAH snapshot agar project
    //    benar-benar kembali persis seperti saat snapshot diambil.
    let swept: number | undefined;
    if (m.fullSnapshot) {
      swept = 0;
      const keep = new Set([...m.backups, ...(m.skippedLarge ?? []), ...m.deleted.map((d) => d.rel)]);
      for (const rel of await this.currentProjectFiles()) {
        if (keep.has(rel)) continue;
        try {
          await rm((await resolveSafeDetailed(this.root, rel, [])).abs, { force: true });
          removed.push(rel);
          swept++;
        } catch {
          /* abaikan */
        }
      }
    }

    return swept === undefined ? { restored, removed } : { restored, removed, swept };
  }
}
