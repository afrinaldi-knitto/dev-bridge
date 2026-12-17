import { mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { FileService } from "../src/server/core/fileService.js";
import { sha256 } from "../src/server/core/versioning.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { DEFAULT_LIMITS } from "../src/server/config/defaults.js";

async function setup(limits: Partial<typeof DEFAULT_LIMITS> = {}) {
  const root = path.join(tmpdir(), `devbridge-bin-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(path.join(root, "assets"), { recursive: true });
  const files = new FileService(root, {
    limits: { ...DEFAULT_LIMITS, ...limits },
    denylist: [".env", ".env.*"],
    checkpoints: new CheckpointStore(root),
    bus: new EventBus(),
  });
  return { root, files };
}

const b64 = (b: Buffer) => b.toString("base64");
// "JPEG" palsu: SOI + payload + EOI — cukup untuk membuktikan byte-nya persis.
const jpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("isi-gambar-palsu"), Buffer.from([0xff, 0xd9])]);

describe("writeBinary (satu panggilan)", () => {
  it("roundtrip byte persis + sha256 benar", async () => {
    const { root, files } = await setup();
    const r = await files.writeBinary("assets/foto.jpg", b64(jpgBytes));
    expect(r.bytes).toBe(jpgBytes.length);
    expect(r.sha256).toBe(sha256(jpgBytes));
    expect(r.checkpointId).toBeNull(); // autoCheckpoint mati secara default
    const onDisk = await readFile(path.join(root, "assets", "foto.jpg"));
    expect(onDisk.equals(jpgBytes)).toBe(true);
  });

  it("menerima base64url tanpa padding", async () => {
    const { root, files } = await setup();
    const urlB64 = b64(Buffer.from([251, 255, 254])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await files.writeBinary("assets/u.bin", urlB64);
    const onDisk = await readFile(path.join(root, "assets", "u.bin"));
    expect([...onDisk]).toEqual([251, 255, 254]);
  });

  it("expected_sha256 mismatch -> VERSION_CONFLICT; create_only menolak yang ada", async () => {
    const { files } = await setup();
    await files.writeBinary("assets/a.jpg", b64(jpgBytes));
    await expect(files.writeBinary("assets/a.jpg", b64(jpgBytes), { expectedSha256: "0".repeat(64) }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(files.writeBinary("assets/a.jpg", b64(jpgBytes), { createOnly: true }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const ok = await files.writeBinary("assets/a.jpg", b64(jpgBytes), { expectedSha256: sha256(jpgBytes) });
    expect(ok.bytes).toBe(jpgBytes.length);
  });

  it("menolak traversal dan tulis ke node_modules", async () => {
    const { files } = await setup();
    await expect(files.writeBinary("../jahat.jpg", b64(jpgBytes))).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
    await expect(files.writeBinary("node_modules/x.jpg", b64(jpgBytes))).rejects.toMatchObject({ code: "DENIED_PATH" });
  });

  it("base64 invalid ditolak", async () => {
    const { files } = await setup();
    await expect(files.writeBinary("assets/a.jpg", "bukan!!base64##")).rejects.toMatchObject({ code: "TOO_LARGE" });
  });
});

describe("upload bertahap (begin/append/commit)", () => {
  it("3 chunk urut -> commit, isi persis, sha cocok", async () => {
    const { root, files } = await setup();
    const full = Buffer.alloc(5000, 0xab);
    const begin = await files.beginBinaryUpload("assets/video.mp4", { totalBytes: full.length, sha256: sha256(full) });
    const c1 = full.subarray(0, 2000), c2 = full.subarray(2000, 4000), c3 = full.subarray(4000);
    expect((await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from(c1)), 0)).next_index).toBe(1);
    expect((await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from(c2)), 1)).received_bytes).toBe(4000);
    await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from(c3)), 2);
    const committed = await files.commitBinaryUpload(begin.upload_id, {});
    expect(committed.bytes).toBe(5000);
    expect(committed.sha256).toBe(sha256(full));
    const onDisk = await readFile(path.join(root, "assets", "video.mp4"));
    expect(onDisk.equals(full)).toBe(true);
    await expect(files.getBinaryUploadStatus(begin.upload_id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("chunk loncat -> CHUNK_OUT_OF_ORDER dengan expectedIndex", async () => {
    const { files } = await setup();
    const begin = await files.beginBinaryUpload("assets/a.wav", {});
    await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from("data")), 0);
    const err: any = await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from("data")), 5).catch((e) => e);
    expect(err.code).toBe("CHUNK_OUT_OF_ORDER");
    expect(err.extra.expectedIndex).toBe(1);
    await files.abortBinaryUpload(begin.upload_id);
  });

  it("hash commit meleset -> VERSION_CONFLICT, file sasaran tidak disentuh, abort membersihkan", async () => {
    const { root, files } = await setup();
    const begin = await files.beginBinaryUpload("assets/a.wav", { sha256: "f".repeat(64) });
    await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from("audio-data")), 0);
    await expect(files.commitBinaryUpload(begin.upload_id, {})).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(stat(path.join(root, "assets", "a.wav"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await files.abortBinaryUpload(begin.upload_id)).aborted).toBe(true);
  });

  it("chunk melebihi maxChunkBytes -> TOO_LARGE; totalBytes melebihi batas -> TOO_LARGE saat begin", async () => {
    const { files } = await setup({ maxChunkBytes: 8, maxBinaryBytes: 100 });
    await expect(files.beginBinaryUpload("assets/besar.mp4", { totalBytes: 101 })).rejects.toMatchObject({ code: "TOO_LARGE" });
    const begin = await files.beginBinaryUpload("assets/kecil.bin", {});
    await expect(files.appendBinaryChunk(begin.upload_id, b64(Buffer.from("123456789")), 0)).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("commit sebelum total_bytes terpenuhi -> error dengan receivedBytes", async () => {
    const { files } = await setup();
    const begin = await files.beginBinaryUpload("assets/a.mp4", { totalBytes: 10 });
    await files.appendBinaryChunk(begin.upload_id, b64(Buffer.from("12345")), 0);
    const err: any = await files.commitBinaryUpload(begin.upload_id, {}).catch((e) => e);
    expect(err.code).toBe("TOO_LARGE");
    expect(err.extra.receivedBytes).toBe(5);
  });
});

describe("readBinary + getFileInfo", () => {
  it("jendela baca berurutan menyusun ulang file utuh", async () => {
    const { files } = await setup();
    const data = Buffer.alloc(1000, 0x07);
    await files.writeBinary("assets/data.bin", b64(data));
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const w = await files.readBinary("assets/data.bin", offset, 300);
      parts.push(Buffer.from(w.content_base64, "base64"));
      offset = w.next_offset;
      if (!w.truncated) break;
    }
    expect(Buffer.concat(parts).equals(data)).toBe(true);
    const one = await files.readBinary("assets/data.bin", 0, 10);
    expect(one.total_bytes).toBe(1000);
    expect(one.truncated).toBe(true);
    expect(one.mime).toBe("application/octet-stream");
  });

  it("getFileInfo: bytes/sha/mime/is_text_like; direktori ditolak", async () => {
    const { files } = await setup();
    await files.writeBinary("assets/foto.jpg", b64(jpgBytes));
    const info = await files.getFileInfo("assets/foto.jpg");
    expect(info.bytes).toBe(jpgBytes.length);
    expect(info.sha256).toBe(sha256(jpgBytes));
    expect(info.mime).toBe("image/jpeg");
    expect(info.is_text_like).toBe(false);
    await expect(files.getFileInfo("assets")).rejects.toMatchObject({ code: "DENIED_PATH" });
    await expect(files.readBinary("assets/tidak-ada.jpg")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
