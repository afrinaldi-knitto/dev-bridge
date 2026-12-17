import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Checkpoint MVP = backup per-file ke .devbridge/backups/<id>/.
 * (Rencana 5.3 menyebut git stash-create sebagai tahap lanjut; backup per-file
 *  cukup untuk rollback setiap mutasi agent dan tidak bergantung pada repo git.)
 */
export interface CheckpointManifest {
  id: string;
  createdAt: string;
  backups: string[]; // relPath yang dicadangkan (isi semula ada)
  created: string[]; // relPath yang dibuat agent (restore = hapus)
  deleted: { rel: string; trash: string }[]; // restore = kembalikan dari trash
}

export class CheckpointStore {
  private sessionId: string | null = null;
  private lastMutationAt = 0;
  constructor(private root: string) {}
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

  async readManifest(id: string): Promise<CheckpointManifest> {
    return JSON.parse(await readFile(this.manifestPath(id), "utf8")) as CheckpointManifest;
  }
  private async writeManifest(m: CheckpointManifest) {
    await mkdir(this.cpDir(m.id), { recursive: true });
    await writeFile(this.manifestPath(m.id), JSON.stringify(m, null, 2), "utf8");
  }

  /** Checkpoint sesi: dipakai ulang bila mutasi terakhir < 30 detik lalu. */
  async ensureSessionCheckpoint(relPosix: string, absPath: string): Promise<string> {
    const now = Date.now();
    if (!this.sessionId || now - this.lastMutationAt > 30_000) {
      this.sessionId = this.newId();
      await this.writeManifest({ id: this.sessionId, createdAt: new Date().toISOString(), backups: [], created: [], deleted: [] });
    }
    this.lastMutationAt = now;
    const m = await this.readManifest(this.sessionId);
    let exists = false;
    try {
      await stat(absPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      if (!m.backups.includes(relPosix)) {
        const dest = path.join(this.filesDir(m.id), ...relPosix.split("/"));
        await mkdir(path.dirname(dest), { recursive: true });
        await copyFile(absPath, dest);
        m.backups.push(relPosix);
        await this.writeManifest(m);
      }
    } else if (!m.created.includes(relPosix) && !m.backups.includes(relPosix)) {
      m.created.push(relPosix);
      await this.writeManifest(m);
    }
    return m.id;
  }

  async noteDeleted(relPosix: string, trashRel: string) {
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
    const id = this.newId();
    await this.writeManifest({ id, createdAt: new Date().toISOString(), backups: [], created: [], deleted: [] });
    this.sessionId = id;
    this.lastMutationAt = Date.now();
    return id;
  }

  /**
   * Snapshot SELURUH project sekarang (dipakai git_checkpoint saat autoCheckpoint mati):
   * semua file disalin server-side ke checkpoint — nol token, karena isinya tidak
   * pernah dikirim ke agent. Restore kemudian mengembalikan keadaan persis ini.
   */
  async snapshotAll(): Promise<{ id: string; files: number }> {
    const id = await this.createManual();
    const m = await this.readManifest(id);
    const SKIP = new Set([".git", "node_modules", ".devbridge", "dist"]);
    const walk = async (dir: string, relBase: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (SKIP.has(e.name)) continue;
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(abs, rel);
        } else if (e.isFile()) {
          const dest = path.join(this.filesDir(id), ...rel.split("/"));
          await mkdir(path.dirname(dest), { recursive: true });
          await copyFile(abs, dest);
          m.backups.push(rel);
        }
      }
    };
    await walk(this.root, "");
    await this.writeManifest(m);
    return { id, files: m.backups.length };
  }

  async list(): Promise<CheckpointManifest[]> {
    try {
      const names = (await readdir(this.dir())).sort().reverse();
      const out: CheckpointManifest[] = [];
      for (const n of names) {
        try {
          out.push(await this.readManifest(n));
        } catch {
          /* lewati */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async restore(id: string): Promise<{ restored: string[]; removed: string[] }> {
    const m = await this.readManifest(id);
    const restored: string[] = [];
    for (const rel of m.backups) {
      const src = path.join(this.filesDir(id), ...rel.split("/"));
      const dest = path.join(this.root, ...rel.split("/"));
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      restored.push(rel);
    }
    for (const d of m.deleted) {
      const src = path.join(this.root, ...d.trash.split("/"));
      const dest = path.join(this.root, ...d.rel.split("/"));
      try {
        await mkdir(path.dirname(dest), { recursive: true });
        await rename(src, dest);
        restored.push(d.rel);
      } catch {
        /* sudah tidak ada di trash */
      }
    }
    const removed: string[] = [];
    for (const rel of m.created) {
      const dest = path.join(this.root, ...rel.split("/"));
      try {
        await rm(dest, { recursive: true, force: true });
        removed.push(rel);
      } catch {
        /* abaikan */
      }
    }
    return { restored, removed };
  }
}
