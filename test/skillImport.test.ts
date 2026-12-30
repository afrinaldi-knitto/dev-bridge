import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addSkillArchive } from "../src/server/core/skillImport.js";

// ZIP "stored" minimal berisi satu file.
function zip(name: string, text: string): Buffer {
  const n = Buffer.from(name), d = Buffer.from(text);
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(n.length, 26);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(d.length, 20); central.writeUInt16LE(n.length, 28);
  const offset = 30 + n.length + d.length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(offset, 16);
  return Buffer.concat([local, n, d, central, n, end]);
}

describe("impor arsip skill", () => {
  it("menerima arsip valid dan menolak path traversal", async () => {
    process.env.DEVBRIDGE_SKILLS_DIR = await mkdtemp(path.join(tmpdir(), "skill-lib-"));
    expect(await addSkillArchive(zip("demo/SKILL.md", "isi"), "demo.skill")).toBe("demo");
    await expect(addSkillArchive(zip("../SKILL.md", "isi"), "x.zip")).rejects.toThrow("berbahaya");
    delete process.env.DEVBRIDGE_SKILLS_DIR;
  });
});
