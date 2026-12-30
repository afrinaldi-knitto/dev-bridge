import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectIdOf } from "./workplan.js";

export interface ProjectEntry {
  id: string;
  root: string;
  name: string;
  addedAt: string;
  lastUsedAt: string;
}

function normalizeRaw(p: string): string {
  const norm = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function normalizeReal(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try { real = realpathSync.native(resolved); } catch { /* path mungkin sudah dihapus */ }
  const norm = real.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/** True bila path berada di dalam folder temp sistem (os.tmpdir / TEMP / TMP), termasuk folder yang sudah dihapus dan alias 8.3 Windows. */
export function isTempProjectPath(root: string): boolean {
  if (!root || typeof root !== "string") return false;
  const targets = new Set<string>([normalizeRaw(root), normalizeReal(root)]);
  const bases = [tmpdir(), process.env.TEMP, process.env.TMP].filter((v): v is string => !!v);
  const candidates = new Set<string>();
  for (const b of bases) {
    candidates.add(normalizeRaw(b));
    candidates.add(normalizeReal(b));
  }
  for (const target of targets) {
    for (const base of candidates) {
      if (!base) continue;
      if (target === base || target.startsWith(base + path.sep)) return true;
    }
  }
  return false;
}

/** Registry project global pemilik (~/.devbridge/projects.json); file project tidak pernah diubah di sini. */
export class ProjectRegistry {
  private projects = new Map<string, ProjectEntry>();
  private readonly file: string;
  readonly ignoreTempProjects: boolean;

  constructor(file: string, opts: { ignoreTempProjects?: boolean } = {}) {
    this.file = file;
    this.ignoreTempProjects = !!opts.ignoreTempProjects;
    this.loadSync();
  }

  private loadSync() {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw?.projects)) return;
      let dropped = false;
      for (const item of raw.projects) {
        if (!item || typeof item.root !== "string" || !item.root) continue;
        if (this.ignoreTempProjects && isTempProjectPath(item.root)) {
          dropped = true;
          continue;
        }
        const id = typeof item.id === "string" && item.id ? item.id : projectIdOf(item.root);
        this.projects.set(id, {
          id,
          root: item.root,
          name: typeof item.name === "string" && item.name ? item.name : path.basename(item.root),
          addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
          lastUsedAt: typeof item.lastUsedAt === "string" ? item.lastUsedAt : new Date().toISOString(),
        });
      }
      if (dropped) {
        try { this.persist(); } catch { /* abaikan gagal tulis pembersihan saat load */ }
      }
    } catch {
      // Registry rusak tidak boleh menggagalkan startup; project default tetap didaftarkan oleh host.
    }
  }

  private persist() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, projects: [...this.projects.values()] }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* abaikan */ }
      throw error;
    }
  }

  list(): ProjectEntry[] {
    return [...this.projects.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => ({ ...p }));
  }

  get(id: string): ProjectEntry | null {
    const p = this.projects.get(String(id ?? ""));
    return p ? { ...p } : null;
  }

  getByRoot(root: string): ProjectEntry | null {
    const id = projectIdOf(root);
    return this.get(id);
  }

  ensure(root: string, name?: string): ProjectEntry {
    const id = projectIdOf(root);
    const now = new Date().toISOString();
    if (this.ignoreTempProjects && isTempProjectPath(root)) {
      return { id, root, name: (name && name.trim()) || path.basename(root), addedAt: now, lastUsedAt: now };
    }
    const existing = this.projects.get(id);
    if (existing) {
      existing.root = root;
      if (name && name.trim()) existing.name = name.trim();
      existing.lastUsedAt = now;
      this.persist();
      return { ...existing };
    }
    const entry: ProjectEntry = { id, root, name: (name && name.trim()) || path.basename(root), addedAt: now, lastUsedAt: now };
    this.projects.set(id, entry);
    this.persist();
    return { ...entry };
  }

  remove(id: string): boolean {
    if (!this.projects.delete(String(id ?? ""))) return false;
    this.persist();
    return true;
  }

  touchUsed(id: string): void {
    const p = this.projects.get(String(id ?? ""));
    if (!p) return;
    p.lastUsedAt = new Date().toISOString();
    this.persist();
  }
}
