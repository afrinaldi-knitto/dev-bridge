import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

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
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(await readFile(file, "utf8"));
  } catch {
    /* abaikan */
  }
  const next = { ...cur, ...patch };
  await writeFile(file, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(file, 0o600);
  } catch {
    /* Windows: chmod semantics terbatas — abaikan */
  }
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
