import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { FileService } from "../src/server/core/fileService.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { DEFAULT_LIMITS } from "../src/server/config/defaults.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileLockStore } from "../src/server/core/fileLocks.js";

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
});
