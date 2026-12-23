import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { atomicWrite } from "../core/atomicWrite.js";
import type { PolicyValue } from "../config/schema.js";

export function globalConfigDir(): string {
  return path.join(homedir(), ".devbridge");
}

export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function loadOrCreateToken(): Promise<string> {
  const dir = globalConfigDir();
  const file = path.join(dir, "config.json");
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (typeof raw.token === "string" && raw.token.length >= 16) return raw.token;
  } catch {
    /* belum ada / rusak → buat baru */
  }
  const token = generateToken();
  await persistGlobal({ token });
  return token;
}

export async function persistGlobal(patch: Record<string, unknown>): Promise<void> {
  const dir = globalConfigDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
  const file = path.join(dir, "config.json");
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(await readFile(file, "utf8"));
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) throw new Error("global config bukan object");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("global config rusak; perubahan tidak disimpan agar token/config tidak hilang", { cause: error });
  }
  const next = { ...cur, ...patch };
  await atomicWrite(file, JSON.stringify(next, null, 2));
  try {
    await chmod(file, 0o600);
  } catch {
    /* Windows: chmod semantics terbatas — abaikan */
  }
}

/** Trusted owner policy is stored outside the project and cannot be loosened by project config. */
export function loadTrustedPolicy(): Record<string, PolicyValue> {
  try {
    const raw = JSON.parse(readFileSync(path.join(globalConfigDir(), "config.json"), "utf8"));
    const candidate = raw?.trustedPolicy;
    if (candidate === undefined) return {};
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error("trustedPolicy invalid");
    const entries = Object.entries(candidate);
    if (entries.some(([k, v]) => !/^[a-z][a-z0-9_]{0,63}$/.test(k) || (v !== "allow" && v !== "ask" && v !== "deny"))) throw new Error("trustedPolicy entry invalid");
    return Object.fromEntries(entries) as Record<string, PolicyValue>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // A malformed trusted store must not silently fall back to permissive project policy.
    return {
      write_file: "deny", str_replace: "deny", make_dir: "deny", move_path: "deny", delete_path: "deny", git_restore: "deny",
      write_binary_file: "deny", begin_binary_upload: "deny", append_binary_chunk: "deny", commit_binary_upload: "deny", abort_binary_upload: "deny",
      run_task: "deny", run_command: "deny", run_shell: "deny", register_task: "deny", unregister_task: "deny", verify_project: "deny",
      acquire_file_lock: "deny", release_file_lock: "deny", resolve_file_lock_conflict: "deny", handoff_workplan: "deny",
      begin_task: "deny", update_workplan: "deny", resume_task: "deny", end_task: "deny", set_agent_status: "deny",
    };
  }
}


export async function persistTrustedPolicy(tool: string, value: PolicyValue): Promise<Record<string, PolicyValue>> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool)) throw new Error("nama policy tidak valid");
  const dir = globalConfigDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(await readFile(file, "utf8"));
    if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error("global config bukan object");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("global config rusak; trusted policy tidak ditulis untuk menghindari kehilangan token/config", { cause: error });
  }
  if (current.trustedPolicy !== undefined && (!current.trustedPolicy || typeof current.trustedPolicy !== "object" || Array.isArray(current.trustedPolicy))) throw new Error("trustedPolicy rusak; perubahan tidak disimpan");
  const existingPolicy = (current.trustedPolicy ?? {}) as Record<string, unknown>;
  if (Object.entries(existingPolicy).some(([k, v]) => !/^[a-z][a-z0-9_]{0,63}$/.test(k) || (v !== "allow" && v !== "ask" && v !== "deny"))) throw new Error("trustedPolicy memiliki entry tidak valid; perubahan tidak disimpan");
  const trustedPolicy = { ...existingPolicy, [tool]: value };
  await atomicWrite(file, JSON.stringify({ ...current, trustedPolicy }, null, 2));
  try { await chmod(file, 0o600); } catch { /* Windows ACL berlaku */ }
  return Object.fromEntries(Object.entries(trustedPolicy).filter(([k, v]) => /^[a-z][a-z0-9_]{0,63}$/.test(k) && (v === "allow" || v === "ask" || v === "deny"))) as Record<string, PolicyValue>;
}

export async function rotateToken(): Promise<string> {
  const t = generateToken();
  await persistGlobal({ token: t });
  return t;
}

export function maskToken(t: string): string {
  if (t.length <= 8) return "********";
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}
