import chokidar, { type FSWatcher } from "chokidar";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import ignorePkg from "ignore";
import type { EventBus } from "../util/eventBus.js";
import { projectIdOf } from "./workplan.js";

// `ignore` memakai export gaya CJS; normalisasi agar aman di ESM/NodeNext.
const ignore: any = (ignorePkg as any)?.default ?? (ignorePkg as any);

/** File di atas ambang ini tidak di-hash (cukup event tanpa version) — hindari OOM dari MP4/log raksasa. */
export const MAX_WATCH_HASH_BYTES = 2 * 1024 * 1024;

const HARD_SKIP = new Set([".git", "node_modules", ".devbridge", "dist", ".venv", "venv", "__pycache__", ".next", ".cache", "coverage"]);

function loadGitignore(root: string): any | null {
  try {
    return ignore().add(readFileSync(path.join(root, ".gitignore"), "utf8"));
  } catch {
    return null;
  }
}

/** Apakah path ini harus diabaikan watcher? Dipakai sebagai callback `ignored` chokidar. */
export function isWatchIgnored(root: string, ig: any | null, p: string): boolean {
  const rel = path.relative(root, p);
  if (!rel) return false;
  const segs = rel.split(path.sep);
  if (segs.some((s) => HARD_SKIP.has(s))) return true;
  if (ig) {
    const relPosix = segs.join("/");
    try {
      if (ig.ignores(relPosix) || ig.ignores(`${relPosix}/`)) return true;
    } catch {
      /* pola tidak valid — abaikan */
    }
  }
  return false;
}

async function streamSha256(absPath: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(absPath);
    s.on("data", (d) => h.update(d as Buffer));
    s.on("error", reject);
    s.on("end", () => resolve());
  });
  return h.digest("hex");
}

/** Hash isi file hanya bila ukurannya wajar; file besar -> undefined (event tetap dikirim). */
export async function hashIfSmall(absPath: string, maxBytes = MAX_WATCH_HASH_BYTES): Promise<string | undefined> {
  try {
    if (statSync(absPath).size > maxBytes) return undefined;
    return await streamSha256(absPath);
  } catch {
    return undefined;
  }
}

export function startWatcher(root: string, bus: EventBus, opts: { usePolling?: boolean } = {}): FSWatcher {
  const ig = loadGitignore(root);
  const w = chokidar.watch(root, {
    ignored: (p: string) => isWatchIgnored(root, ig, p),
    ignoreInitial: true,
    persistent: true,
    usePolling: opts.usePolling ?? false,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
  });
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const recentInternal = new Map<string, { version?: string; expiresAt: number }>();
  const unsubscribe = bus.subscribe((event) => {
    if (event.type !== "file.changed" || event.source === "external") return;
    const now = Date.now();
    for (const [filePath, entry] of recentInternal) {
      if (entry.expiresAt < now) recentInternal.delete(filePath);
    }
    recentInternal.set(event.path, { version: event.version, expiresAt: now + 30_000 });
  });
  const emit = (abs: string) => {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith(".")) return;
    const prev = timers.get(rel);
    if (prev) clearTimeout(prev);
    timers.set(rel, setTimeout(async () => {
      timers.delete(rel);
      const internal = recentInternal.get(rel);
      // FileService dapat menulis binary lebih besar dari batas hash watcher. Bila ada
      // internal event dengan SHA-256, hash file ini secara streaming untuk membedakan
      // write internal dari perubahan eksternal yang terjadi segera sesudahnya.
      const version = await hashIfSmall(abs, internal?.version ? Number.MAX_SAFE_INTEGER : undefined);
      if (internal && internal.expiresAt >= Date.now() && internal.version === version) return;
      if (internal) recentInternal.delete(rel);
      bus.emitEvent({ type: "file.changed", path: rel, version, source: "external", projectId: projectIdOf(root) });
    }, 150));
  };
  w.on("change", emit);
  w.on("add", emit);
  w.on("unlink", emit);
  const closeWatcher = w.close.bind(w);
  w.close = async () => {
    unsubscribe();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    recentInternal.clear();
    return closeWatcher();
  };
  w.on("error", () => { /* watcher tidak boleh menjatuhkan server */ });
  return w;
}
