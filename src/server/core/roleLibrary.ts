import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ToolError } from "./pathGuard.js";
import { parseFrontMatter } from "./projectRules.js";
import { applyTarget, type Assignments } from "./skillLibrary.js";

/** Pustaka role milik pemilik mesin, dipasang seperti skill ("*" = semua project). */
export interface Role {
  name: string;
  description: string;
  skills: string[];
  instructions: string;
  access: "read" | "write";
  /** Allowlist MCP eksternal ("server" atau "server__tool"); null = tidak dibatasi. */
  mcp: string[] | null;
  /** True bila role dipaksa selalu aktif saat terpasang di project. */
  always: boolean;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MCP_ENTRY = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const rolesDir = () => process.env.DEVBRIDGE_ROLES_DIR ?? path.join(os.homedir(), ".devbridge", "roles");
const assignFile = () => path.join(rolesDir(), "assignments.json");
const roleFile = (name: string) => path.join(rolesDir(), name, "ROLE.md");

function assertName(name: string): void {
  if (!NAME.test(name)) throw new ToolError("INVALID_ROLE", `nama role tidak valid: ${JSON.stringify(name)}`);
}

function parseRole(name: string, raw: string): Role {
  const fm = parseFrontMatter(raw);
  const value = fm.skills ?? "";
  const skills = value.split(/[\s,\[\]"']+/).filter((s) => NAME.test(s));
  // Gagal tertutup: daftar yang salah tulis jangan diam-diam menjadi "tanpa skill wajib".
  if ("skills" in fm && !skills.length && value.replace(/\s/g, "") !== "[]") {
    throw new ToolError("INVALID_ROLE", `skills pada role ${name} tidak terbaca; tulis skills: [a, b]`);
  }
  const instructions = raw.replace(/^---\r?\n[\s\S]*?\r?\n---/, "").trim();
  if (!instructions) throw new ToolError("INVALID_ROLE", `instruksi role ${name} kosong`);
  const access = fm.access ?? "write";
  if (access !== "read" && access !== "write") {
    throw new ToolError("INVALID_ROLE", `access pada role ${name} harus read atau write`);
  }
  let mcp: string[] | null = null;
  if ("mcp" in fm) {
    mcp = fm.mcp!.split(/[\s,\[\]"']+/).filter(Boolean);
    if (mcp.some((e) => !MCP_ENTRY.test(e)) || (!mcp.length && fm.mcp!.replace(/\s/g, "") !== "[]")) {
      throw new ToolError("INVALID_ROLE", `mcp pada role ${name} tidak terbaca; tulis mcp: [server, server__tool]`);
    }
  }
  let always = false;
  if ("always" in fm) {
    const v = fm.always!.trim().toLowerCase();
    if (v !== "true" && v !== "false") {
      throw new ToolError("INVALID_ROLE", `always pada role ${name} harus true atau false`);
    }
    always = v === "true";
  }
  return { name, description: fm.description ?? "", skills, instructions, access, mcp, always };
}

export function readRoleAssignments(): Assignments {
  if (!existsSync(assignFile())) return {};
  try {
    return JSON.parse(readFileSync(assignFile(), "utf8")) as Assignments;
  } catch {
    throw new ToolError("INVALID_ROLE", `assignments.json rusak: ${assignFile()}`);
  }
}

export function assignedRoles(projectId: string): string[] {
  return Object.entries(readRoleAssignments())
    .filter(([n, s]) => NAME.test(n) && (s === "*" || s.includes(projectId)) && existsSync(roleFile(n)))
    .map(([n]) => n)
    .sort();
}

/** null bila role tidak terpasang di project ini. */
export function loadRole(projectId: string, name: string): Role | null {
  const real = assignedRoles(projectId).find((n) => n.toLowerCase() === name.toLowerCase());
  return real ? parseRole(real, readFileSync(roleFile(real), "utf8")) : null;
}

/** Role terpasang pertama yang memiliki always: true (dipaksa selalu aktif). */
export function alwaysRole(projectId: string): Role | null {
  for (const name of assignedRoles(projectId)) {
    try {
      const role = loadRole(projectId, name);
      if (role?.always) return role;
    } catch { /* ROLE.md rusak tidak boleh menggagalkan orientasi */ }
  }
  return null;
}

/** Katalog ringkas; satu ROLE.md rusak tidak boleh menggagalkan orientasi. */
export function roleCatalog(projectId: string): { name: string; description: string }[] {
  return assignedRoles(projectId).map((name) => {
    try {
      return { name, description: loadRole(projectId, name)!.description };
    } catch (e) {
      return { name, description: `ROLE.md tidak valid: ${(e as Error).message}` };
    }
  });
}

export async function addRole(source: string, force = false): Promise<string> {
  const from = path.resolve(source);
  const name = path.basename(from);
  assertName(name);
  const file = path.join(from, "ROLE.md");
  if (!existsSync(file)) throw new ToolError("INVALID_ROLE", "folder sumber tidak punya ROLE.md");
  const raw = readFileSync(file, "utf8");
  parseRole(name, raw);
  if (existsSync(roleFile(name)) && !force) throw new ToolError("INVALID_ROLE", `role ${name} sudah ada (pakai --force)`);
  await mkdir(path.dirname(roleFile(name)), { recursive: true });
  await writeFile(roleFile(name), raw);
  return name;
}

/** Semua role di pustaka (terpasang atau tidak); ROLE.md rusak tetap tampil agar bisa diperbaiki. */
export async function listRoles() {
  const assigned = readRoleAssignments();
  const entries = await readdir(rolesDir(), { withFileTypes: true }).catch(() => []);
  const out: { name: string; content: string; target: "*" | string[]; description: string; access: string | null; error: string | null }[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !NAME.test(e.name)) continue;
    const content = await readFile(roleFile(e.name), "utf8").catch(() => null);
    if (content === null) continue;
    const base = { name: e.name, content, target: assigned[e.name] ?? [] };
    try {
      const role = parseRole(e.name, content);
      out.push({ ...base, description: role.description, access: role.access, error: null });
    } catch (err) {
      out.push({ ...base, description: "", access: null, error: (err as Error).message });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Buat (create) atau timpa ROLE.md; isi divalidasi dulu, pemasangan tidak berubah. */
export async function saveRole(name: string, content: string, create: boolean): Promise<void> {
  assertName(name);
  parseRole(name, content);
  if (existsSync(roleFile(name)) === create) {
    throw new ToolError(create ? "INVALID_ROLE" : "NOT_FOUND", create ? `role ${name} sudah ada` : `role tidak ada di pustaka: ${name}`);
  }
  await mkdir(path.dirname(roleFile(name)), { recursive: true });
  await writeFile(roleFile(name), content);
}

/** Folder dipindah ke .trash agar penghapusan tanpa approval tetap bisa dipulihkan. */
export async function removeRole(name: string): Promise<string> {
  assertName(name);
  if (!existsSync(roleFile(name))) throw new ToolError("NOT_FOUND", `role tidak ada di pustaka: ${name}`);
  await setRoleTargets(name, []);
  const trash = path.join(rolesDir(), ".trash", `${name}-${Date.now()}`);
  await mkdir(path.dirname(trash), { recursive: true });
  await rename(path.join(rolesDir(), name), trash);
  return trash;
}

async function saveAssignments(a: Assignments): Promise<void> {
  await mkdir(rolesDir(), { recursive: true });
  await writeFile(assignFile(), JSON.stringify(a, null, 2));
}

/** Ganti seluruh pemasangan satu role; daftar kosong = dilepas. */
export async function setRoleTargets(name: string, target: "*" | string[]): Promise<void> {
  assertName(name);
  if (!existsSync(roleFile(name))) throw new ToolError("NOT_FOUND", `role tidak ada di pustaka: ${name}`);
  const a = readRoleAssignments();
  if (target.length) a[name] = target;
  else delete a[name];
  await saveAssignments(a);
}

export async function setRoleAssignment(name: string, target: string, attach: boolean): Promise<void> {
  assertName(name);
  if (attach && !existsSync(roleFile(name))) throw new ToolError("NOT_FOUND", `role tidak ada di pustaka: ${name}`);
  const a = readRoleAssignments();
  applyTarget(a, name, target, attach);
  await saveAssignments(a);
}
