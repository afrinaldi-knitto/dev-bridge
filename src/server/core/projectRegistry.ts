import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { projectIdOf } from "./workplan.js";

export interface ProjectEntry {
  id: string;
  root: string;
  name: string;
  addedAt: string;
  lastUsedAt: string;
}

/** Registry project global pemilik (~/.devbridge/projects.json); file project tidak pernah diubah di sini. */
export class ProjectRegistry {
  private projects = new Map<string, ProjectEntry>();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.loadSync();
  }

  private loadSync() {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw?.projects)) return;
      for (const item of raw.projects) {
        if (!item || typeof item.root !== "string" || !item.root) continue;
        const id = typeof item.id === "string" && item.id ? item.id : projectIdOf(item.root);
        this.projects.set(id, {
          id,
          root: item.root,
          name: typeof item.name === "string" && item.name ? item.name : path.basename(item.root),
          addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
          lastUsedAt: typeof item.lastUsedAt === "string" ? item.lastUsedAt : new Date().toISOString(),
        });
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
    const existing = this.projects.get(id);
    const now = new Date().toISOString();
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
