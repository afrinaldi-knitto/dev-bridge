import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import path from "node:path";

/** Tulis atomik: file temp di direktori yang sama → fsync → rename. Menerima teks atau Buffer biner. */
export async function atomicWrite(absPath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(absPath);
  const tmp = path.join(dir, `.${path.basename(absPath)}.tmp-${randomUUID()}`);
  const fh = await open(tmp, "w");
  try {
    if (Buffer.isBuffer(content)) await fh.writeFile(content);
    else await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await rename(tmp, absPath);
  } catch (e) {
    try {
      await unlink(tmp);
    } catch {
      /* abaikan */
    }
    throw e;
  }
}
