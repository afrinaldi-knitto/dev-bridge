import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSafe } from "../src/server/core/pathGuard.js";
import { DEFAULT_DENYLIST } from "../src/server/config/defaults.js";

async function tempRoot(): Promise<string> {
  const dir = path.join(tmpdir(), `devbridge-pg-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(dir, ".env"), "SECRET=1\n");
  return dir;
}

describe("PathGuard.resolveSafe", () => {
  it("mengizinkan path normal di dalam root", async () => {
    const root = await tempRoot();
    const abs = await resolveSafe(root, "src/a.ts", DEFAULT_DENYLIST);
    expect(abs.endsWith(path.join("src", "a.ts"))).toBe(true);
  });

  it("menolak traversal ../", async () => {
    const root = await tempRoot();
    await expect(resolveSafe(root, "../outside.txt", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
    await expect(resolveSafe(root, "src/../../outside.txt", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
  });

  it("menolak path absolut di luar root", async () => {
    const root = await tempRoot();
    await expect(resolveSafe(root, path.join(tmpdir(), "victim.txt"), DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
  });

  it("menolak NUL byte", async () => {
    const root = await tempRoot();
    await expect(resolveSafe(root, "src/a.ts\0.png", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
  });

  it("menolak file denylist (.env)", async () => {
    const root = await tempRoot();
    await expect(resolveSafe(root, ".env", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
  });

  it("menolak symlink yang keluar root (bila symlink bisa dibuat)", async () => {
    const root = await tempRoot();
    const outside = path.join(tmpdir(), `devbridge-outside-${Date.now()}.txt`);
    await writeFile(outside, "rahasia\n");
    try {
      await symlink(outside, path.join(root, "link.txt"), "file");
    } catch {
      return; // Windows tanpa privilege: lewati kasus ini
    }
    await expect(resolveSafe(root, "link.txt", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
  });

  it("menolak symlink DI DALAM root yang menunjuk ke file denylist (.env)", async () => {
    const root = await tempRoot();
    try {
      await symlink(".env", path.join(root, "link-env.txt"), "file");
    } catch {
      return; // Windows tanpa privilege: lewati kasus ini
    }
    await expect(resolveSafe(root, "link-env.txt", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
  });

  it("menolak segmen Windows bermasalah: titik/spasi akhir dan alternate data stream", async () => {
    if (process.platform !== "win32") return;
    const root = await tempRoot();
    await expect(resolveSafe(root, ".env ", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
    await expect(resolveSafe(root, ".env.", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
    await expect(resolveSafe(root, ".env::$DATA", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
  });

  it("alias 8.3 (ENV~1) ke .env ditolak bila aliasnya aktif", async () => {
    if (process.platform !== "win32") return;
    const root = await tempRoot();
    const shortExists = await stat(path.join(root, "ENV~1")).then(() => true, () => false);
    if (!shortExists) return; // 8.3 generation nonaktif di volume ini
    await expect(resolveSafe(root, "ENV~1", DEFAULT_DENYLIST)).rejects.toMatchObject({ code: "DENIED_PATH" });
  });
});
