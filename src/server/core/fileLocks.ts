import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomicWrite.js";
import { ToolError } from "./pathGuard.js";
import { redactSecrets } from "../util/redact.js";

export interface FileLock {
  path: string;
  agentId: string;
  agentLabel: string;
  taskId?: string;
  note?: string;
  acquiredAt: string;
  expiresAt: string;
  /** Perubahan eksternal saat lease aktif; penulisan agent diblokir sampai owner merekonsiliasi. */
  externalConflict?: {
    detectedAt: string;
    lastDetectedAt: string;
    eventCount: number;
    version?: string;
  };
}

/** Lease lock project-local; lock kedaluwarsa otomatis agar tidak menjadi deadlock permanen. */
export class FileLockStore {
  private readonly locks = new Map<string, FileLock>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(readonly root: string) {
    this.file = path.join(root, ".devbridge", "file-locks.json");
    this.loadSync();
  }

  private loadSync() {
    if (!existsSync(this.file)) return;
    let raw: any;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new Error(`State file lock rusak di ${this.file}; startup dihentikan agar konflik/lease aktif tidak hilang diam-diam.`, { cause: error });
    }
    if (!raw || raw.version !== 1 || !Array.isArray(raw.locks)) {
      throw new Error(`Format state file lock tidak valid di ${this.file}; startup dihentikan agar konflik/lease aktif tidak hilang diam-diam.`);
    }
    for (const item of raw.locks) {
      if (!item || typeof item.path !== "string" || typeof item.agentId !== "string" ||
          typeof item.agentLabel !== "string" || typeof item.expiresAt !== "string" || !Number.isFinite(Date.parse(item.expiresAt))) {
        throw new Error(`Entri file lock tidak valid di ${this.file}; startup dihentikan.`);
      }
      if (item.externalConflict !== undefined) {
        const conflict = item.externalConflict;
        if (!conflict || typeof conflict.detectedAt !== "string" || typeof conflict.lastDetectedAt !== "string" ||
            !Number.isInteger(conflict.eventCount) || conflict.eventCount < 1 ||
            (conflict.version !== undefined && (typeof conflict.version !== "string" || !/^[a-f0-9]{64}$/i.test(conflict.version)))) {
          throw new Error(`Metadata externalConflict tidak valid di ${this.file}; startup dihentikan.`);
        }
      }
      if (Date.parse(item.expiresAt) > Date.now() || item.externalConflict) this.locks.set(item.path, item as FileLock);
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private purgeExpired() {
    const now = Date.now();
    let changed = false;
    for (const [key, lock] of this.locks) {
      if (Date.parse(lock.expiresAt) <= now && !lock.externalConflict) {
        this.locks.delete(key);
        changed = true;
      }
    }
    if (changed) void this.persist();
  }

  private async writeLocked() {
    const snapshot = [...this.locks.values()].map((x) => structuredClone(x));
    await mkdir(path.dirname(this.file), { recursive: true });
    await atomicWrite(this.file, JSON.stringify({ version: 1, locks: snapshot }, null, 2) + "\n");
  }

  private async persist() {
    return this.serial(() => this.writeLocked());
  }

  list(): FileLock[] {
    this.purgeExpired();
    return [...this.locks.values()].sort((a, b) => a.path.localeCompare(b.path)).map((x) => structuredClone(x));
  }

  assertWritable(filePath: string, agentId: string) {
    this.purgeExpired();
    const lock = this.locks.get(filePath);
    if (lock?.externalConflict) {
      throw new ToolError("FILE_LOCK_CONFLICT", `File ${filePath} berubah dari luar saat sedang dikunci oleh ${lock.agentLabel}.`, {
        path: filePath,
        owner: lock.agentId,
        externalConflict: structuredClone(lock.externalConflict),
        hint: "Baca ulang file, tinjau perubahan eksternal, lalu panggil resolve_file_lock_conflict dengan SHA-256 terbaru dari get_file_info. Konflik juga memblokir owner sampai direkonsiliasi.",
      });
    }
    if (lock && lock.agentId !== agentId) {
      throw new ToolError("FILE_LOCKED", `File ${filePath} sedang dikunci oleh agent ${lock.agentLabel}.`, {
        path: filePath,
        owner: lock.agentId,
        expiresAt: lock.expiresAt,
        hint: "Minta pemilik lock melepasnya atau lakukan handoff workplan agar lock ikut dialihkan.",
      });
    }
  }

  async markExternalChange(filePath: string, version?: string): Promise<FileLock | null> {
    // Mutasi in-memory dilakukan sebelum await agar guard write berikutnya langsung melihat konflik.
    this.purgeExpired();
    const lock = this.locks.get(filePath);
    if (!lock) return null;
    const now = new Date().toISOString();
    const previous = lock.externalConflict;
    lock.externalConflict = {
      detectedAt: previous?.detectedAt ?? now,
      lastDetectedAt: now,
      eventCount: (previous?.eventCount ?? 0) + 1,
      ...(version ? { version } : {}),
    };
    await this.persist();
    return structuredClone(lock);
  }

  /** Hanya owner yang dapat membersihkan konflik setelah hash aktual file diverifikasi server-side. */
  async resolveExternalConflict(filePath: string, agentId: string, currentVersion: string): Promise<boolean> {
    return this.serial(async () => {
      this.purgeExpired();
      const lock = this.locks.get(filePath);
      if (!lock) throw new ToolError("NOT_FOUND", `Tidak ada file lock aktif untuk ${filePath}.`);
      if (lock.agentId !== agentId) {
        throw new ToolError("LOCK_OWNER_MISMATCH", "Hanya owner file lock yang dapat menyelesaikan konflik eksternal.", { path: filePath, owner: lock.agentId });
      }
      const conflict = lock.externalConflict;
      if (!conflict) return false;
      if (!/^[a-f0-9]{64}$/i.test(currentVersion)) {
        throw new ToolError("INVALID_VERSION", "SHA-256 aktual file tidak valid.", { path: filePath });
      }
      if (conflict.version && conflict.version !== currentVersion) {
        throw new ToolError("VERSION_CONFLICT", `File ${filePath} berubah lagi sejak watcher mencatat konflik.`, {
          path: filePath, expected: conflict.version, actual: currentVersion,
          hint: "Baca ulang metadata file dan rekonsiliasi perubahan terbaru sebelum mencoba lagi.",
        });
      }
      delete lock.externalConflict;
      await this.writeLocked();
      return true;
    });
  }

  async acquire(input: {
    path: string;
    agentId: string;
    agentLabel: string;
    taskId?: string;
    note?: string;
    leaseSeconds?: number;
  }): Promise<FileLock> {
    return this.serial(async () => {
      this.purgeExpired();
      const existing = this.locks.get(input.path);
      if (existing && existing.agentId !== input.agentId && Date.parse(existing.expiresAt) > Date.now()) {
        throw new ToolError("FILE_LOCKED", `File ${input.path} sedang dikunci oleh agent ${existing.agentLabel}.`, {
          path: input.path, owner: existing.agentId, expiresAt: existing.expiresAt,
        });
      }
      const now = new Date();
      const leaseSeconds = Math.min(3600, Math.max(30, Math.floor(input.leaseSeconds ?? 300)));
      const lock: FileLock = {
        path: input.path,
        agentId: input.agentId,
        agentLabel: input.agentLabel,
        taskId: input.taskId,
        note: input.note ? redactSecrets(input.note).slice(0, 200) : undefined,
        acquiredAt: existing?.acquiredAt ?? now.toISOString(),
        expiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
        ...(existing?.externalConflict ? { externalConflict: structuredClone(existing.externalConflict) } : {}),
      };
      this.locks.set(input.path, lock);
      await this.writeLocked();
      return structuredClone(lock);
    });
  }

  async release(filePath: string, agentId: string): Promise<boolean> {
    return this.serial(async () => {
      this.purgeExpired();
      const existing = this.locks.get(filePath);
      if (!existing) return false;
      if (existing.agentId !== agentId) {
        throw new ToolError("LOCK_OWNER_MISMATCH", "Hanya pemilik lock yang dapat melepas file lock.", {
          path: filePath, owner: existing.agentId,
        });
      }
      if (existing.externalConflict) {
        throw new ToolError("FILE_LOCK_CONFLICT", "File lock tidak dapat dilepas sebelum konflik eksternal direkonsiliasi.", {
          path: filePath, externalConflict: structuredClone(existing.externalConflict),
          hint: "Tinjau file dan panggil resolve_file_lock_conflict terlebih dahulu.",
        });
      }
      this.locks.delete(filePath);
      await this.writeLocked();
      return true;
    });
  }

  async transferTaskLocks(taskId: string, fromAgent: string, toAgent: string, toLabel: string): Promise<number> {
    return this.serial(async () => {
      this.purgeExpired();
      const matches = [...this.locks.values()].filter((lock) => lock.taskId === taskId);
      const conflict = matches.find((lock) => lock.agentId !== fromAgent);
      if (conflict) {
        throw new ToolError("LOCK_OWNER_MISMATCH", `Lock ${conflict.path} dimiliki agent lain dan tidak dapat dialihkan.`, {
          path: conflict.path, owner: conflict.agentId,
        });
      }
      for (const lock of matches) {
        lock.agentId = toAgent;
        lock.agentLabel = toLabel;
        lock.acquiredAt = new Date().toISOString();
      }
      if (matches.length) await this.writeLocked();
      return matches.length;
    });
  }

  async releaseTaskLocks(taskId: string, agentId: string): Promise<number> {
    return this.serial(async () => {
      this.purgeExpired();
      const matches = [...this.locks.values()].filter((lock) => lock.taskId === taskId);
      const conflict = matches.find((lock) => lock.agentId !== agentId);
      if (conflict) {
        throw new ToolError("LOCK_OWNER_MISMATCH", `Lock ${conflict.path} dimiliki agent lain; task tidak dapat melepasnya.`, {
          path: conflict.path, owner: conflict.agentId,
        });
      }
      const unresolved = matches.find((lock) => lock.externalConflict);
      if (unresolved) {
        throw new ToolError("FILE_LOCK_CONFLICT", `Lock ${unresolved.path} masih memiliki konflik eksternal; task tidak dapat melepasnya.`, {
          path: unresolved.path, externalConflict: structuredClone(unresolved.externalConflict),
          hint: "Tinjau file dan panggil resolve_file_lock_conflict sebelum mengakhiri task.",
        });
      }
      for (const lock of matches) this.locks.delete(lock.path);
      if (matches.length) await this.writeLocked();
      return matches.length;
    });
  }
}
