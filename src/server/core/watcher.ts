import chokidar, { type FSWatcher } from "chokidar";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { EventBus } from "../util/eventBus.js";
import { sha256 } from "./versioning.js";

export function startWatcher(root: string, bus: EventBus): FSWatcher {
  const w = chokidar.watch(root, {
    ignored: (p: string) => {
      const rel = path.relative(root, p).split(path.sep);
      return rel.some((seg) => [".git", "node_modules", ".devbridge"].includes(seg));
    },
    ignoreInitial: true,
    persistent: true,
  });
  const emit = async (abs: string) => {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith(".")) return;
    let version: string | undefined;
    try {
      version = sha256(await readFile(abs, "utf8"));
    } catch { /* file terhapus */ }
    bus.emitEvent({ type: "file.changed", path: rel, version, source: "external" });
  };
  w.on("change", emit);
  w.on("add", emit);
  w.on("unlink", emit);
  return w;
}
