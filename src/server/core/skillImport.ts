import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { ToolError } from "./pathGuard.js";
import { addSkill, libraryDir } from "./skillLibrary.js";
import { parseFrontMatter } from "./projectRules.js";

// Urutan = prioritas bila nama sama.
const SOURCES: [string, string][] = [
  ["Claude Code", ".claude/skills"], ["Cursor", ".cursor/skills"], ["Cursor bawaan", ".cursor/skills-cursor"],
  ["Codex", ".codex/skills"], ["Agents", ".agents/skills"], ["Antigravity", ".gemini/antigravity/skills"],
  ["Gemini", ".gemini/skills"], ["OpenCode", ".config/opencode/skills"], ["OpenCode", ".opencode/skills"],
  ["Claude plugin", ".claude/plugins"],
];

export interface FoundSkill { name: string; agent: string; path: string; also: string[]; inLibrary: boolean }

export async function scanSkills(home = os.homedir()): Promise<FoundSkill[]> {
  const found = new Map<string, FoundSkill>();
  const walk = async (dir: string, agent: string, depth: number): Promise<void> => {
    if (depth > 0 && existsSync(path.join(dir, "SKILL.md"))) {
      const name = path.basename(dir);
      const prev = found.get(name.toLowerCase());
      if (prev) prev.also.push(agent);
      else found.set(name.toLowerCase(), { name, agent, path: dir, also: [], inLibrary: existsSync(path.join(libraryDir(), name)) });
      return;
    }
    if (depth >= 6) return;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      // Folder skill sering berupa symlink/junction.
      if ((e.isDirectory() || e.isSymbolicLink()) && e.name !== "node_modules") await walk(path.join(dir, e.name), agent, depth + 1);
    }
  };
  for (const [agent, rel] of SOURCES) await walk(path.join(home, rel), agent, 0);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const bad = (m: string) => new ToolError("INVALID_SKILL", m);

/** Pembaca ZIP minimal (stored/deflate, tanpa ZIP64/enkripsi). */
function unzip(buf: Buffer): { name: string; data: Buffer }[] {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw bad("bukan file ZIP/.skill yang valid");
  const count = buf.readUInt16LE(end + 10);
  if (count > 500) throw bad("terlalu banyak file (maks 500)");
  let p = buf.readUInt32LE(end + 16);
  let total = 0;
  const out: { name: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const mode = buf.readUInt32LE(p + 38) >>> 16;
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen).replace(/\\/g, "/");
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (name.endsWith("/") || name.startsWith("__MACOSX/")) continue;
    if (name.startsWith("/") || name.includes(":") || name.split("/").includes("..")) throw bad(`path berbahaya: ${name}`);
    if ((mode & 0xf000) === 0xa000) throw bad(`symlink ditolak: ${name}`);
    if (buf.readUInt16LE(local + 6) & 1 || (method !== 0 && method !== 8)) throw bad(`enkripsi/kompresi tidak didukung: ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    const data = method === 8 ? inflateRawSync(raw, { maxOutputLength: 10_000_000 }) : Buffer.from(raw);
    total += data.length;
    if (total > 30_000_000) throw bad("isi ZIP terlalu besar (maks 30 MB)");
    out.push({ name, data });
  }
  return out;
}

export async function addSkillArchive(buf: Buffer, fileName: string, force = false): Promise<string> {
  const files = unzip(buf);
  const main = files.filter((f) => /(^|\/)SKILL\.md$/.test(f.name)).sort((a, b) => a.name.length - b.name.length)[0];
  if (!main) throw bad("arsip tidak berisi SKILL.md");
  const prefix = main.name.slice(0, -"SKILL.md".length);
  const name = parseFrontMatter(main.data.toString("utf8")).name || prefix.split("/").filter(Boolean).pop() || fileName.replace(/\.(zip|skill)$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw bad(`nama skill tidak valid: ${name}`);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "skill-zip-"));
  try {
    for (const f of files.filter((x) => x.name.startsWith(prefix))) {
      const dest = path.join(tmp, name, f.name.slice(prefix.length));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, f.data);
    }
    return await addSkill(path.join(tmp, name), force);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
