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
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw?.locks)) return;
      for (const item of raw.locks) {
        if (!item || typeof item.path !== "string" || typeof item.agentId !== "string" || typeof item.expiresAt !== "string") continue;
        if (Date.parse(item.expiresAt) > Date.now()) this.locks.set(item.path, item as FileLock);
      }
    } catch {
      // File lock state yang tidak valid diabaikan; tidak mengunci project saat startup.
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
      if (Date.parse(lock.expiresAt) <= now) {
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
    if (lock && lock.agentId !== agentId) {
      throw new ToolError("FILE_LOCKED", `File ${filePath} sedang dikunci oleh agent ${lock.agentLabel}.`, {
        path: filePath,
        owner: lock.agentId,
        expiresAt: lock.expiresAt,
        hint: "Minta pemilik lock melepasnya atau lakukan handoff workplan agar lock ikut dialihkan.",
      });
    }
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
      if (existing && existing.agentId !== input.agentId) {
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
      for (const lock of matches) this.locks.delete(lock.path);
      if (matches.length) await this.writeLocked();
      return matches.length;
    });
  }
}
