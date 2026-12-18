import { realpath } from "node:fs/promises";
import path from "node:path";

export class GuardError extends Error {
  constructor(
    public code: string,
    msg: string,
    public extra?: Record<string, unknown>,
  ) {
    super(msg);
    this.name = "GuardError";
  }
}

/** Error terstruktur yang ramah-agent (dipakai juga lintas modul). */
export class ToolError extends Error {
  constructor(
    public code: string,
    msg: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(msg);
    this.name = "ToolError";
  }
  toJSON() {
    return { error: this.code, message: this.message, ...this.extra };
  }
}

const isInside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Pola denylist minimal: cocokkan basename atau path relatif POSIX. Mendukung `*`. */
export function isDenied(relPosix: string, denylist: string[]): boolean {
  const base = relPosix.split("/").pop() ?? relPosix;
  for (const pat of denylist) {
    if (matchGlob(pat, relPosix) || matchGlob(pat, base)) return true;
  }
  // Direktori terlarang-tulis selalu dicek terpisah di FileService (WRITE_DENYLIST).
  return false;
}

export function matchGlob(pat: string, s: string): boolean {
  // NTFS di Windows case-insensitive: ".ENV" HARUS cocok pola ".env".
  const norm = (v: string) => (process.platform === "win32" ? v.toLowerCase() : v);
  const re = new RegExp("^" + norm(pat).split("*").map(escapeRe).join(".*") + "$");
  return re.test(norm(s));
}
function escapeRe(s: string) {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Prefix path yang tidak boleh DITULIS sama sekali (selain root itu sendiri). */
export const WRITE_DENY_PREFIXES = [".git/", ".devbridge/"];

export function isWriteDenied(relPosix: string): boolean {
  // Windows NTFS case-insensitive: ".GIT/hooks" sama dengan ".git/hooks".
  const rel = process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
  if (WRITE_DENY_PREFIXES.some((p) => rel === p.slice(0, -1) || rel.startsWith(p))) return true;
  // CATATAN: devbridge.config.json SENGAJA boleh ditulis agent (keputusan pemilik:
  // agent mengelola task-nya sendiri lewat register_task / edit config langsung,
  // langsung berlaku via live-reload). Risiko sadar-sadar diterima — pemilik bisa
  // memasang policy "ask" pada register_task/write_file, atau kill switch, kapan pun.
  // node_modules: tulis ditolak (melindungi pohon dependensi), baca masih boleh kecuali file besar.
  if (rel === "node_modules" || rel.startsWith("node_modules/")) return true;
  return false;
}

/**
 * Resolve path relatif pengguna secara aman di dalam root.
 * - Tolak NUL byte, path absolut, `..`, dan symlink escape (realpath pada ancestor terdekat).
 */
export async function resolveSafe(root: string, userPath: string, denylist: string[] = []): Promise<string> {
  return (await resolveSafeDetailed(root, userPath, denylist)).abs;
}

/**
 * Seperti resolveSafe, tetapi juga mengembalikan realRoot persis (bentuk panjang
 * hasil realpath async). Ini penting di Windows: root bisa berform 8.3 pendek
 * (FRONTE~1) sementara path turunan berform panjang — membandingkan keduanya
 * secara string menghasilkan relative-path "../../.." yang salah.
 */
export async function resolveSafeDetailed(root: string, userPath: string, denylist: string[] = []): Promise<{ abs: string; realRoot: string }> {
  if (userPath.includes("\0")) throw new GuardError("OUTSIDE_ROOT", "NUL byte tidak diizinkan");
  const realRoot = await realpath(root);
  const abs = path.resolve(realRoot, userPath);
  if (!isInside(realRoot, abs)) throw new GuardError("OUTSIDE_ROOT", `path di luar root: ${userPath}`);

  // Path ASLI: realpath ancestor terdekat + sisa path. Semua cek deny/write-deny
  // sesudah ini bekerja pada nama asli — symlink ke .env dan alias 8.3 (GIT~1)
  // menjadi nama panjangnya dan tertangkap denylist.
  let finalPath = abs;
  let probe = abs;
  for (;;) {
    try {
      const real = await realpath(probe);
      finalPath = path.join(real, path.relative(probe, abs));
      if (!isInside(realRoot, finalPath)) throw new GuardError("OUTSIDE_ROOT", "symlink keluar root");
      break;
    } catch (e: any) {
      if (e instanceof GuardError) throw e;
      if (e?.code !== "ENOENT") throw e;
      const parent = path.dirname(probe);
      if (parent === probe) throw e;
      probe = parent;
    }
  }

  const rel = path.relative(realRoot, finalPath).split(path.sep).join("/");
  // Windows: segmen berakhiran titik/spasi dan alternate data stream (":") adalah
  // alias OS untuk nama yang sama (".env.", ".env ", ".env::$DATA") — tolak pada path asli.
  if (process.platform === "win32" && rel) {
    for (const seg of rel.split("/")) {
      if (seg.endsWith(".") || seg.endsWith(" ") || seg.includes(":")) {
        throw new GuardError("DENIED_PATH", `segmen path tidak valid di Windows: ${JSON.stringify(seg)}`);
      }
    }
  }
  if (rel && isDenied(rel, denylist)) throw new GuardError("DENIED_PATH", `akses ke ${rel} dilarang (rahasia)`);

  return { abs: finalPath, realRoot };
}

export function relPosix(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}
