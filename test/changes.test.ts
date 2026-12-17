import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChangeService, diffStats, unifiedDiff } from "../src/server/core/changes.js";

const git = (cwd: string, args: string[]) =>
  new Promise<void>((resolve, reject) => execFile("git", args, { cwd }, (e) => (e ? reject(e) : resolve())));

async function tempDir(tag: string) {
  const dir = path.join(tmpdir(), `devbridge-chg-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

describe("unifiedDiff", () => {
  it("menghasilkan diff 1 baris berubah dengan konteks + statistik benar", () => {
    const old = "satu\ndua\ntiga\nempat\nlima\n";
    const neu = "satu\nDUA\ntiga\nempat\nlima\n";
    const d = unifiedDiff(old, neu, "a.txt");
    expect(d).toContain("diff --git a/a.txt b/a.txt");
    expect(d).toContain("@@");
    expect(d).toContain("-dua");
    expect(d).toContain("+DUA");
    expect(d).toContain(" tiga");
    expect(diffStats(d)).toEqual({ additions: 1, deletions: 1 });
  });

  it("file baru: semua baris +; file terhapus: semua baris -", () => {
    const created = unifiedDiff("", "x\ny\n", "baru.txt");
    expect(created).toContain("--- /dev/null");
    expect(diffStats(created)).toEqual({ additions: 2, deletions: 0 });
    const deleted = unifiedDiff("x\ny\n", "", "lama.txt");
    expect(deleted).toContain("+++ /dev/null");
    expect(diffStats(deleted)).toEqual({ additions: 0, deletions: 2 });
  });
});

describe("ChangeService mode sesi (tanpa git)", () => {
  it("membedakan dibuat/diubah/dihapus sejak baseline", async () => {
    const root = await tempDir("session");
    await mkdir(path.join(root, "sub"), { recursive: true });
    await writeFile(path.join(root, "a.txt"), "isi a\n");
    await writeFile(path.join(root, "sub", "b.txt"), "isi b\n");

    const svc = new ChangeService(root, [".env", ".env.*"]);
    await svc.captureBaseline();

    await writeFile(path.join(root, "a.txt"), "isi a BERUBAH lebih panjang\n");
    await writeFile(path.join(root, "c.txt"), "file baru\n");
    await mkdir(path.join(root, "folder-baru"), { recursive: true });
    await rm(path.join(root, "sub", "b.txt"));

    const res = await svc.listChanges();
    expect(res.source).toBe("session");
    expect(res.created.map((e) => e.path)).toContain("c.txt");
    expect(res.created.map((e) => e.path)).toContain("folder-baru");
    expect(res.modified.map((e) => e.path)).toContain("a.txt");
    expect(res.deleted.map((e) => e.path)).toContain("sub/b.txt");
    expect(res.created.find((e) => e.path === "c.txt")!.additions).toBe(1);

    // Diff file baru utuh; diff terhapus tanpa backup -> unavailable jujur.
    const dNew = await svc.getDiff("c.txt");
    expect(dNew.kind).toBe("created");
    expect(dNew.diff).toContain("+file baru");
    const dDel = await svc.getDiff("sub/b.txt");
    expect(dDel.kind).toBe("deleted");
    expect(dDel.unavailable).toBeTruthy();

    // Modified dengan backup checkpoint tersedia -> diff nyata.
    const cpDir = path.join(root, ".devbridge", "backups", "2026-01-01T00-00-00", "files");
    await mkdir(cpDir, { recursive: true });
    await writeFile(path.join(cpDir, "a.txt"), "isi a\n");
    const dMod = await svc.getDiff("a.txt");
    expect(dMod.diff).toContain("-isi a");
    expect(dMod.diff).toContain("+isi a BERUBAH lebih panjang");

    // Reset baseline mengosongkan daftar.
    await svc.resetBaseline();
    // Checkpoint di .devbridge ikut ter-reset baseline-nya tidak masalah; daftar harus kosong dari file kerja.
    const after = await svc.listChanges();
    expect(after.total).toBe(0);
  });
});

describe("ChangeService mode git", () => {
  it("membaca status git: modified/created/deleted + statistik numstat + diff HEAD", async () => {
    const root = await tempDir("git");
    await git(root, ["init", "-q"]);
    await git(root, ["config", "user.email", "t@t.t"]);
    await git(root, ["config", "user.name", "t"]);
    await writeFile(path.join(root, "a.txt"), "satu\ndua\ntiga\n");
    await writeFile(path.join(root, "gone.txt"), "akan dihapus\n");
    await writeFile(path.join(root, "bin.dat"), Buffer.from([1, 0, 2, 0, 3]));
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-qm", "awal"]);

    await writeFile(path.join(root, "a.txt"), "satu\nDUA BERUBAH\ntiga\nempat\n");
    await writeFile(path.join(root, "baru.txt"), "halo baru\n");
    await rm(path.join(root, "gone.txt"));
    await writeFile(path.join(root, "bin.dat"), Buffer.from([9, 0, 8, 0, 7, 6]));

    const svc = new ChangeService(root, []);
    const res = await svc.listChanges();
    expect(res.source).toBe("git");
    expect(res.modified.map((e) => e.path)).toContain("a.txt");
    expect(res.created.map((e) => e.path)).toContain("baru.txt");
    expect(res.deleted.map((e) => e.path)).toContain("gone.txt");
    const mod = res.modified.find((e) => e.path === "a.txt")!;
    expect(mod.additions).toBeGreaterThanOrEqual(2);
    expect(mod.deletions).toBeGreaterThanOrEqual(1);

    const dMod = await svc.getDiff("a.txt");
    expect(dMod.diff).toContain("-dua");
    expect(dMod.diff).toContain("+DUA BERUBAH");
    const dNew = await svc.getDiff("baru.txt");
    expect(dNew.kind).toBe("created");
    expect(dNew.diff).toContain("+halo baru");
    const dDel = await svc.getDiff("gone.txt");
    expect(dDel.kind).toBe("deleted");
    expect(dDel.diff).toContain("-akan dihapus");
    const dBin = await svc.getDiff("bin.dat");
    expect(dBin.binary).toBe(true);
  }, 60_000);
});
