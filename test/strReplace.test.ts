import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { FileService } from "../src/server/core/fileService.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { DEFAULT_LIMITS } from "../src/server/config/defaults.js";

async function setup(content: string, name = "a.ts", opts: { autoCheckpoint?: boolean } = {}) {
  const root = path.join(tmpdir(), `devbridge-fs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", name), content, "utf8");
  const checkpoints = new CheckpointStore(root);
  const files = new FileService(root, { limits: { ...DEFAULT_LIMITS }, denylist: [".env", ".env.*"], checkpoints, bus: new EventBus(), autoCheckpoint: opts.autoCheckpoint ?? false });
  return { root, files, checkpoints, file: `src/${name}` };
}

describe("FileService.strReplace", () => {
  it("mengganti kemunculan unik dan mengembalikan version baru", async () => {
    const { files, file, root } = await setup("const x = 1;\nconst y = 2;\n");
    const r1 = await files.read(file);
    const r = await files.strReplace(file, "const x = 1;", "const x = 42;", r1.version);
    expect(r.version).not.toBe(r1.version);
    expect(await readFile(path.join(root, "src", "a.ts"), "utf8")).toContain("const x = 42;");
  });

  it("NO_MATCH bila old_str tidak ditemukan", async () => {
    const { files, file } = await setup("hello\n");
    await expect(files.strReplace(file, "tidak ada", "x")).rejects.toMatchObject({ code: "NO_MATCH" });
  });

  it("AMBIGUOUS_MATCH bila old_str muncul >1 kali, lengkap dengan nomor baris", async () => {
    const { files, file } = await setup("dup\nmid\ndup\n");
    const err: any = await files.strReplace(file, "dup", "x").catch((e) => e);
    expect(err.code).toBe("AMBIGUOUS_MATCH");
    expect(err.extra.matches).toEqual([{ line: 1 }, { line: 3 }]);
  });

  it("VERSION_CONFLICT bila expected_version sudah usang", async () => {
    const { files, file } = await setup("v1\n");
    await files.strReplace(file, "v1", "v2");
    await expect(files.strReplace(file, "v2", "v3", "versi-usang")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("mempertahankan CRLF setelah edit", async () => {
    const { files, file, root } = await setup("satu\r\ndua\r\n");
    await files.strReplace(file, "satu", "SATU");
    const raw = await readFile(path.join(root, "src", "a.ts"), "utf8");
    expect(raw).toBe("SATU\r\ndua\r\n");
  });

  it("new_str dengan pola $ tidak ditafsirkan sebagai backreference", async () => {
    const { files, file, root } = await setup("harga = 1;\n");
    await files.strReplace(file, "harga = 1;", "harga = $& $1 $$;");
    expect(await readFile(path.join(root, "src", "a.ts"), "utf8")).toContain("harga = $& $1 $$;");
  });
});

describe("edit langsung (autoCheckpoint mati, default)", () => {
  it("str_replace langsung ke file sasaran tanpa membuat folder backup", async () => {
    const { files, file, root } = await setup("asli\n");
    const r = await files.strReplace(file, "asli", "baru");
    expect(r.checkpointId).toBeNull();
    expect(await readFile(path.join(root, "src", "a.ts"), "utf8")).toContain("baru");
    await expect(readFile(path.join(root, ".devbridge", "backups", "x"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(path.join(root, ".devbridge")).catch(() => [] as string[]);
    expect(entries).not.toContain("backups");
  });

  it("delete permanent menghapus langsung dari disk tanpa trash", async () => {
    const { files, file, root } = await setup("lenyap\n");
    const r = await files.deletePath(file, false, "agent", true);
    expect((r as any).deleted).toBe(true);
    await expect(readFile(path.join(root, "src", "a.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("FileService write/delete + checkpoint", () => {
  it("agent TIDAK boleh menulis devbridge.config.json langsung (F1); UI boleh", async () => {
    const { files, root } = await setup("x\n");
    await expect(files.write("devbridge.config.json", "{ \"tasks\": {} }\n")).rejects.toMatchObject({ code: "DENIED_PATH" });
    const r = await files.write("devbridge.config.json", "{ \"tasks\": {} }\n", undefined, false, "ui");
    expect(r.path).toBe("devbridge.config.json");
    expect(await readFile(path.join(root, "devbridge.config.json"), "utf8")).toContain("tasks");
  });

  it("write_file create_only menolak file yang sudah ada", async () => {
    const { files, file } = await setup("isi\n");
    await expect(files.write(file, "baru", undefined, true)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("delete memindah ke trash dan restore memulihkannya", async () => {
    const { files, file, root, checkpoints } = await setup("jangan hilang\n", "a.ts", { autoCheckpoint: true });
    const del = await files.deletePath(file);
    expect(del.trashedTo).toContain(".devbridge/trash/");
    await expect(readFile(path.join(root, "src", "a.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const cps = await checkpoints.list();
    expect(cps.length).toBeGreaterThan(0);
    await checkpoints.restore(cps[0]!.id);
    expect(await readFile(path.join(root, "src", "a.ts"), "utf8")).toBe("jangan hilang\n");
  });

  it("restore menghapus file yang dibuat setelah checkpoint", async () => {
    const { files, root, checkpoints } = await setup("awal\n", "a.ts", { autoCheckpoint: true });
    await files.write("src/baru.ts", "baru\n");
    const cps = await checkpoints.list();
    await checkpoints.restore(cps[cps.length - 1]!.id);
    await expect(readFile(path.join(root, "src", "baru.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("snapshotAll (git_checkpoint manual) memulihkan seluruh project", async () => {
    const { files, file, root, checkpoints } = await setup("versi-1\n");
    const snap = await checkpoints.snapshotAll();
    expect(snap.files).toBeGreaterThanOrEqual(1);
    await files.strReplace(file, "versi-1", "versi-2");
    await files.write("src/file-baru.ts", "baru\n");
    await checkpoints.restore(snap.id);
    expect(await readFile(path.join(root, "src", "a.ts"), "utf8")).toContain("versi-1");
  });
});
