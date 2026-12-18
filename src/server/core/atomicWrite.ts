import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import path from "node:path";

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tulis atomik: file temp di direktori yang sama → fsync → rename.
 * Di Windows rename bisa gagal sesaat (EPERM/EBUSY) saat file dibuka editor/antivirus —
 * coba ulang beberapa kali dengan backoff singkat sebelum menyerah.
 */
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
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rename(tmp, absPath);
      return;
    } catch (e: any) {
      lastErr = e;
      if (!RETRYABLE.has(e?.code) || attempt === 5) break;
      await sleep(100 * (attempt + 1));
    }
  }
  try {
    await unlink(tmp);
  } catch {
    /* abaikan */
  }
  throw lastErr;
}
