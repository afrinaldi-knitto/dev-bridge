import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Utilitas lingkungan perintah Windows yang "segar":
 *
 * Proses server mewarisi PATH dari terminal yang menjalankannya. Bila tool
 * (ripgrep, ffmpeg, python, ...) di-install SETELAH server jalan, PATH proses
 * lama tidak berubah — semua spawn dari server itu akan gagal ENOENT.
 * getFreshPath() membaca ulang PATH Machine+User dari registry (di-cache 60 dtk)
 * agar spawn selalu melihat instalasi terbaru.
 */

let cache: { value: string; at: number } | null = null;
const CACHE_TTL_MS = 60_000;

function expandEnvVars(s: string, env: NodeJS.ProcessEnv): string {
  const lookup = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) if (v !== undefined) lookup.set(k.toLowerCase(), v);
  if (!lookup.has("systemroot")) lookup.set("systemroot", "C:\\Windows");
  if (!lookup.has("userprofile")) lookup.set("userprofile", os.homedir());
  return s.replace(/%([^%]+)%/g, (m, name: string) => lookup.get(name.toLowerCase()) ?? m);
}

function registryPathValue(hiveKey: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("reg", ["query", hiveKey, "/v", "Path"], { encoding: "utf8", timeout: 5_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const m = String(stdout).match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m);
      resolve(m ? m[1]!.trim() : null);
    });
  });
}

let refreshing: Promise<string> | null = null;

/**
 * Baca ulang PATH registry secara ASINKRON (tidak memblokir event loop).
 * Dipanaskan saat startup (createContext) dan saat doctor; hasil di-cache 60 dtk.
 */
export function refreshFreshPath(): Promise<string> {
  if (process.platform !== "win32") return Promise.resolve(process.env.PATH ?? "");
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [machine, user] = await Promise.all([
        registryPathValue("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
        registryPathValue("HKCU\\Environment"),
      ]);
      const joined = [machine, user]
        .filter(Boolean)
        .map((p) => expandEnvVars(p!, process.env))
        .join(";");
      const value = joined || process.env.PATH || process.env.Path || "";
      cache = { value, at: Date.now() };
      return value;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/**
 * PATH registry dari cache (Windows) — digabung Machine lalu User.
 * Tidak pernah memblokir: bila cache kosong/kedaluwarsa, refresh async
 * dijalankan di background dan nilai terakhir (atau PATH proses) dikembalikan.
 */
export function getFreshPath(): string {
  if (process.platform !== "win32") return process.env.PATH ?? "";
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  void refreshFreshPath();
  return cache?.value || process.env.PATH || process.env.Path || "";
}

/** Salinan env dengan PATH diganti PATH registry terbaru (Windows). */
export function freshEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return { ...base };
  const out: NodeJS.ProcessEnv = { ...base };
  const fresh = getFreshPath();
  if (fresh) {
    out.PATH = fresh;
    delete out.Path; // hindari entri ganda yang membingungkan CreateProcess
  }
  return out;
}

const DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve nama perintah seperti `where` Windows: cari di direktori PATH dengan
 * sufiks PATHEXT. Mengembalikan path absolut, atau null bila tidak ketemu.
 * Perintah yang sudah mengandung pemisah path dikembalikan apa adanya.
 */
export function resolveCommand(cmd: string, pathValue: string = getFreshPath(), pathext: string = process.env.PATHEXT ?? ""): string | null {
  if (!cmd || cmd.includes("\0")) return null;
  if (/[\\/]/.test(cmd)) return cmd; // path eksplisit: spawn yang menangani
  // Di Windows HANYA PATHEXT yang dicoba (tanpa ekstensi kosong lebih dulu —
  // direktori nodejs punya file shim tanpa ekstensi "npm" yang bukan executable
  // Windows dan akan gagal spawn). Di POSIX, nama polos dicoba apa adanya.
  const exts = process.platform === "win32"
    ? [...new Set((pathext || DEFAULT_PATHEXT.join(";")).split(";").filter(Boolean).map((e) => e.toUpperCase()))]
    : ["" ];
  if (/\.[a-z0-9]+$/i.test(cmd)) {
    // Sudah bersufiks (mis. npm.cmd / rg.exe): cari persis nama itu.
    for (const dir of pathValue.split(";")) {
      if (!dir) continue;
      const p = path.join(expandEnvVars(dir, process.env), cmd);
      if (isFile(p)) return p;
    }
    return null;
  }
  for (const dir of pathValue.split(";")) {
    if (!dir) continue;
    const base = path.join(expandEnvVars(dir, process.env), cmd);
    for (const ext of exts) {
      const p = base + ext;
      if (isFile(p)) return p;
    }
  }
  return null;
}

/**
 * Quote satu argumen untuk baris perintah cmd.exe.
 * - Aturan argv Windows standar (kutip di-escape \", backslash di akhir digandakan).
 * - % di-escape menjadi "^%" agar ekspansi variabel cmd tidak terjadi di dalam argumen.
 *   Trik klasik: `"abc"^%"def"` — cmd membaca tiga segmen dan menggabungkannya literal.
 * - Metakarakter shell (& | < > ^) aman karena berada di dalam tanda kutip.
 */
export function quoteWinArg(a: string): string {
  if (a !== "" && !/[\s"&|<>^%]/.test(a)) return a;
  let inner = a.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1");
  inner = inner.replace(/%/g, '"^%"');
  return `"${inner}"`;
}

/** Bangun satu baris perintah untuk `cmd.exe /d /s /c <line>`. */
export function buildWindowsCmdLine(cmd: string, args: string[]): string {
  return [cmd, ...args].map(quoteWinArg).join(" ");
}
