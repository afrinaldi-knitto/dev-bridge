import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { FileService } from "../src/server/core/fileService.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { DEFAULT_LIMITS } from "../src/server/config/defaults.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileLockStore } from "../src/server/core/fileLocks.js";
import { startWatcher } from "../src/server/core/watcher.js";

const roots: string[] = [];
async function root() {
  const value = await mkdtemp(path.join(tmpdir(), "devbridge-locks-"));
  roots.push(value);
  return value;
}
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("FileLockStore", () => {
  it("menolak writer lain, mempertahankan owner, dan mendukung transfer saat handoff", async () => {
    const dir = await root();
    const locks = new FileLockStore(dir);
    const lock = await locks.acquire({
      path: "src/index.ts",
      agentId: "oauth:claude",
      agentLabel: "Claude",
      taskId: "task-1",
      leaseSeconds: 60,
    });
    expect(lock.agentId).toBe("oauth:claude");
    expect(() => locks.assertWritable("src/index.ts", "oauth:gemini")).toThrow(/dikunci/);
    expect(() => locks.assertWritable("src/index.ts", "oauth:claude")).not.toThrow();

    await expect(locks.release("src/index.ts", "oauth:gemini")).rejects.toThrow(/pemilik lock/);
    expect(await locks.transferTaskLocks("task-1", "oauth:claude", "oauth:gemini", "Gemini")).toBe(1);
    expect(() => locks.assertWritable("src/index.ts", "oauth:gemini")).not.toThrow();
    expect(() => locks.assertWritable("src/index.ts", "oauth:claude")).toThrow(/dikunci/);

    const restored = new FileLockStore(dir);
    expect(restored.list()[0]?.agentId).toBe("oauth:gemini");
    await restored.acquire({ path: "src/other.ts", agentId: "oauth:gemini", agentLabel: "Gemini", taskId: "task-2", leaseSeconds: 60 });
    expect(await restored.releaseTaskLocks("task-2", "oauth:gemini")).toBe(1);
    expect(await restored.release("src/index.ts", "oauth:gemini")).toBe(true);
    expect(restored.list()).toHaveLength(0);
  });

  it("mencegah dua agent memperoleh lock yang sama secara paralel", async () => {
    const locks = new FileLockStore(await root());
    const results = await Promise.allSettled([
      locks.acquire({ path: "same.ts", agentId: "oauth:a", agentLabel: "A", leaseSeconds: 60 }),
      locks.acquire({ path: "same.ts", agentId: "oauth:b", agentLabel: "B", leaseSeconds: 60 }),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
  });

  it("mengintegrasikan lock guard ke semua mutasi FileService agent", async () => {
    const dir = await root();
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "a.ts"), "before", "utf8");
    const locks = new FileLockStore(dir);
    const files = new FileService(dir, {
      limits: { ...DEFAULT_LIMITS },
      denylist: [],
      checkpoints: new CheckpointStore(dir),
      bus: new EventBus(),
      beforeWrite: (rel, source) => { if (source === "agent") locks.assertWritable(rel, "oauth:writer"); },
    });
    await locks.acquire({ path: "src/a.ts", agentId: "oauth:other", agentLabel: "Other", leaseSeconds: 60 });
    await expect(files.write("src/a.ts", "agent change", undefined, false, "agent")).rejects.toThrow(/dikunci/);
    await files.write("src/a.ts", "owner change", undefined, false, "ui");
  });

  it("mencatat perubahan eksternal dan memblokir semua writer sampai owner merekonsiliasi", async () => {
    const dir = await root();
    const locks = new FileLockStore(dir);
    await locks.acquire({ path: "src/a.ts", agentId: "oauth:owner", agentLabel: "Owner", taskId: "task-1", leaseSeconds: 60 });

    const marked = await locks.markExternalChange("src/a.ts", "a".repeat(64));
    expect(marked?.externalConflict).toMatchObject({ eventCount: 1, version: "a".repeat(64) });
    expect(() => locks.assertWritable("src/a.ts", "oauth:owner")).toThrow(/berubah dari luar/);
    expect(() => locks.assertWritable("src/a.ts", "oauth:other")).toThrow(/berubah dari luar/);
    await expect(locks.resolveExternalConflict("src/a.ts", "oauth:other", "a".repeat(64))).rejects.toThrow(/owner file lock/);
    await expect(locks.resolveExternalConflict("src/a.ts", "oauth:owner", "b".repeat(64))).rejects.toThrow(/berubah lagi/);
    await expect(locks.release("src/a.ts", "oauth:owner")).rejects.toThrow(/konflik eksternal/);
    await expect(locks.releaseTaskLocks("task-1", "oauth:owner")).rejects.toThrow(/konflik eksternal/);

    // Renewal dan restart tidak boleh menghapus konflik yang belum diselesaikan.
    const renewed = await locks.acquire({ path: "src/a.ts", agentId: "oauth:owner", agentLabel: "Owner", leaseSeconds: 60 });
    expect(renewed.externalConflict?.eventCount).toBe(1);
    const restored = new FileLockStore(dir);
    expect(restored.list()[0]?.externalConflict?.version).toBe("a".repeat(64));

    expect(await restored.resolveExternalConflict("src/a.ts", "oauth:owner", "a".repeat(64))).toBe(true);
    expect(() => restored.assertWritable("src/a.ts", "oauth:owner")).not.toThrow();
    expect(restored.list()[0]?.externalConflict).toBeUndefined();
    expect(await restored.release("src/a.ts", "oauth:owner")).toBe(true);
  });

  it("tidak menganggap write FileService milik agent sebagai perubahan eksternal watcher, tetapi mendeteksi write disk langsung", async () => {
    const dir = await root();
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "a.ts"), "before", "utf8");
    const bus = new EventBus();
    const locks = new FileLockStore(dir);
    const files = new FileService(dir, {
      limits: { ...DEFAULT_LIMITS },
      denylist: [],
      checkpoints: new CheckpointStore(dir),
      bus,
      beforeWrite: (rel, source) => { if (source === "agent") locks.assertWritable(rel, "oauth:owner"); },
    });
    await locks.acquire({ path: "src/a.ts", agentId: "oauth:owner", agentLabel: "Owner", leaseSeconds: 60 });
    const watcher = startWatcher(dir, bus, { usePolling: true });
    await new Promise<void>((resolve) => watcher.once("ready", resolve));
    const unsubscribe = bus.subscribe((event) => {
      if (event.type === "file.changed" && (event.source === "external" || event.source === "ui")) {
        void locks.markExternalChange(event.path, event.version);
      }
    });
    try {
      await files.write("src/a.ts", "agent-owned write", undefined, false, "agent");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(locks.list()[0]?.externalConflict).toBeUndefined();

      const externalEvent = new Promise<void>((resolve) => {
        const off = bus.subscribe((event) => {
          if (event.type === "file.changed" && event.path === "src/a.ts" && event.source === "external") {
            off();
            resolve();
          }
        });
      });
      await writeFile(path.join(dir, "src", "a.ts"), "direct external write", "utf8");
      await externalEvent;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(locks.list().find((lock) => lock.path === "src/a.ts")?.externalConflict?.eventCount).toBe(1);
      expect(() => locks.assertWritable("src/a.ts", "oauth:owner")).toThrow(/berubah dari luar/);

      // Binary FileService write melewati ambang hash watcher biasa; internal event
      // tetap harus dicocokkan dengan SHA-256 streaming, bukan dianggap external.
      await locks.acquire({ path: "src/big.bin", agentId: "oauth:owner", agentLabel: "Owner", leaseSeconds: 60 });
      const binary = Buffer.alloc(3 * 1024 * 1024, 1);
      await files.writeBinary("src/big.bin", binary.toString("base64"), { source: "agent" });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(locks.list().find((lock) => lock.path === "src/big.bin")?.externalConflict).toBeUndefined();

      const largeExternalEvent = new Promise<void>((resolve) => {
        const off = bus.subscribe((event) => {
          if (event.type === "file.changed" && event.path === "src/big.bin" && event.source === "external") {
            off();
            resolve();
          }
        });
      });
      binary[0] = 2;
      await writeFile(path.join(dir, "src", "big.bin"), binary, "binary");
      await largeExternalEvent;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(locks.list().find((lock) => lock.path === "src/big.bin")?.externalConflict?.eventCount).toBe(1);
    } finally {
      unsubscribe();
      await watcher.close();
    }
  });

  it("mempertahankan externalConflict setelah lease kedaluwarsa dan saat lock dialihkan", async () => {
    const dir = await root();
    const locks = new FileLockStore(dir);
    await locks.acquire({ path: "src/a.ts", agentId: "oauth:old", agentLabel: "Old", leaseSeconds: 60 });
    await locks.markExternalChange("src/a.ts", "c".repeat(64));
    const expired = { ...locks.list()[0]!, expiresAt: new Date(Date.now() - 1_000).toISOString() };
    await writeFile(path.join(dir, ".devbridge", "file-locks.json"), JSON.stringify({ version: 1, locks: [expired] }), "utf8");

    const restored = new FileLockStore(dir);
    expect(restored.list()[0]?.externalConflict?.version).toBe("c".repeat(64));
    const reassigned = await restored.acquire({ path: "src/a.ts", agentId: "oauth:new", agentLabel: "New", leaseSeconds: 60 });
    expect(reassigned.externalConflict?.version).toBe("c".repeat(64));
    expect(() => restored.assertWritable("src/a.ts", "oauth:new")).toThrow(/berubah dari luar/);
    await expect(restored.resolveExternalConflict("src/a.ts", "oauth:old", "c".repeat(64))).rejects.toThrow(/owner file lock/);
    expect(await restored.resolveExternalConflict("src/a.ts", "oauth:new", "c".repeat(64))).toBe(true);
  });

  it("fail-closed saat state file lock rusak", async () => {
    const dir = await root();
    await mkdir(path.join(dir, ".devbridge"), { recursive: true });
    await writeFile(path.join(dir, ".devbridge", "file-locks.json"), "{broken", "utf8");
    expect(() => new FileLockStore(dir)).toThrow(/State file lock rusak/);
  });
});
