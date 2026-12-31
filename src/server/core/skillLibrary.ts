import { existsSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ToolError } from "./pathGuard.js";

/** Pustaka skill milik pemilik mesin. Skill hanya aktif bila dipasang ("*" = semua project). */
export type Assignments = Record<string, "*" | string[]>;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRET = /(^|\/)(\.env(\..*)?|.*\.(pem|key)|id_rsa.*|id_ed25519.*)$/i;
const PAGE = 40_000;

export const libraryDir = () => process.env.DEVBRIDGE_SKILLS_DIR ?? path.join(os.homedir(), ".devbridge", "skills");
const assignFile = () => path.join(libraryDir(), "assignments.json");

export function readAssignments(): Assignments {
  if (!existsSync(assignFile())) return {};
  try {
    return JSON.parse(readFileSync(assignFile(), "utf8")) as Assignments;
  } catch {
    throw new ToolError("INVALID_SKILL", `assignments.json rusak: ${assignFile()}`);
  }
}

async function save(a: Assignments): Promise<void> {
  await mkdir(libraryDir(), { recursive: true });
  await writeFile(assignFile(), JSON.stringify(a, null, 2));
}

/** Nama folder skill pustaka yang terpasang untuk project ini. */
export function assignedSkills(projectId: string): string[] {
  return Object.entries(readAssignments())
    .filter(([n, s]) => NAME.test(n) && (s === "*" || s.includes(projectId)))
    .map(([n]) => n)
    .sort();
}

function assertName(name: string): void {
  if (!NAME.test(name)) throw new ToolError("INVALID_SKILL", `nama skill tidak valid: ${JSON.stringify(name)}`);
}

export async function addSkill(source: string, force = false): Promise<string> {
  const from = path.resolve(source);
  const name = path.basename(from);
  assertName(name);
  if (!existsSync(path.join(from, "SKILL.md"))) throw new ToolError("INVALID_SKILL", "folder sumber tidak punya SKILL.md");
  const to = path.join(libraryDir(), name);
  if (existsSync(to) && !force) throw new ToolError("INVALID_SKILL", `skill ${name} sudah ada (pakai --force)`);
  // Periksa dulu seluruh isi, agar kegagalan tidak meninggalkan salinan setengah jadi.
  const real = await realpath(from);
  for (const rel of await readdir(real, { recursive: true })) {
    if ((await lstat(path.join(real, rel))).isSymbolicLink()) throw new ToolError("INVALID_SKILL", `symlink ditolak: ${rel}`);
  }
  // Salin ke staging dulu: bila gagal, versi lama tetap utuh. Titik di awal nama = tidak terbaca sebagai skill.
  const staging = path.join(libraryDir(), `.staging-${name}`);
  await rm(staging, { recursive: true, force: true });
  try {
    await cp(real, staging, { recursive: true });
    await rm(to, { recursive: true, force: true });
    await rename(staging, to);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return name;
}

/** Timpa SKILL.md; pemasangan project tidak berubah. */
export async function saveSkillContent(name: string, content: string): Promise<void> {
  assertName(name);
  const file = path.join(libraryDir(), name, "SKILL.md");
  if (!existsSync(file)) throw new ToolError("NOT_FOUND", `skill tidak ada di pustaka: ${name}`);
  if (!content.trim()) throw new ToolError("INVALID_SKILL", "isi SKILL.md tidak boleh kosong");
  await writeFile(file, content);
}

/** target "*" = global. Melepas tidak menghapus file skill. */
export async function setAssignment(name: string, target: string, attach: boolean): Promise<void> {
  assertName(name);
  if (attach && !existsSync(path.join(libraryDir(), name, "SKILL.md"))) throw new ToolError("NOT_FOUND", `skill tidak ada di pustaka: ${name}`);
  const a = readAssignments();
  applyTarget(a, name, target, attach);
  await save(a);
}

/** Aturan pasang/lepas yang sama untuk skill dan role. */
export function applyTarget(a: Assignments, name: string, target: string, attach: boolean): void {
  const cur = a[name];
  if (target === "*") {
    if (attach) a[name] = "*";
    else delete a[name];
  } else {
    if (cur === "*") {
      if (attach) return;
      throw new ToolError("INVALID_ARGS", `${name} terpasang global; lepas dengan --global lalu pasang per project`);
    }
    const set = new Set(cur ?? []);
    if (attach) set.add(target);
    else set.delete(target);
    if (set.size) a[name] = [...set];
    else delete a[name];
  }
}

export async function listSkillFiles(dir: string): Promise<string[]> {
  const all = await readdir(dir, { recursive: true, withFileTypes: true });
  return all
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((f) => !SECRET.test(f))
    .sort()
    .slice(0, 200);
}

export async function readFileInSkill(dir: string, file: string, offset = 0) {
  const base = await realpath(dir);
  const abs = await realpath(path.resolve(base, file)).catch(() => {
    throw new ToolError("NOT_FOUND", `file skill tidak ditemukan: ${file}`);
  });
  const rel = path.relative(base, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel) || SECRET.test(rel.split(path.sep).join("/"))) {
    throw new ToolError("INVALID_ARGS", "file di luar folder skill atau termasuk file rahasia");
  }
  const raw = await readFile(abs, "utf8");
  const next = offset + PAGE;
  return { file, absolute_path: abs, content: raw.slice(offset, next), next_offset: next < raw.length ? next : null };
}

export async function listLibrary() {
  const assigned = readAssignments();
  const entries = await readdir(libraryDir(), { withFileTypes: true }).catch(() => []);
  const out: { name: string; content: string; target: "*" | string[] }[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !NAME.test(e.name)) continue;
    const content = await readFile(path.join(libraryDir(), e.name, "SKILL.md"), "utf8").catch(() => null);
    if (content !== null) out.push({ name: e.name, content: content.slice(0, 3000), target: assigned[e.name] ?? [] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Ganti seluruh pemasangan satu skill; daftar kosong = dilepas. */
export async function setTargets(name: string, target: "*" | string[]): Promise<void> {
  assertName(name);
  if (!existsSync(path.join(libraryDir(), name, "SKILL.md"))) throw new ToolError("NOT_FOUND", `skill tidak ada di pustaka: ${name}`);
  const a = readAssignments();
  if (target.length) a[name] = target;
  else delete a[name];
  await save(a);
}

export async function createSkill(name: string, description: string, body: string): Promise<void> {
  assertName(name);
  const dir = path.join(libraryDir(), name);
  if (existsSync(dir)) throw new ToolError("INVALID_SKILL", `skill ${name} sudah ada`);
  if (!description.trim() || !body.trim()) throw new ToolError("INVALID_SKILL", "deskripsi dan instruksi wajib diisi");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description.replace(/\s+/g, " ").trim()}\n---\n\n${body}\n`);
}

export async function removeSkill(name: string): Promise<void> {
  await setTargets(name, []);
  await rm(path.join(libraryDir(), name), { recursive: true, force: true });
}
