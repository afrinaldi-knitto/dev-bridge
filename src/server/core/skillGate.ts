import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ToolError } from "./pathGuard.js";
import { assignedSkills, libraryDir } from "./skillLibrary.js";

/** Skill pustaka yang terpasang wajib dimuat (get_skill) sebelum agent boleh mengubah/mengeksekusi. */

// shortcut: di memori dan per agent; chat baru dikenali lewat get_project_info atau kedaluwarsa. Ganti bila server punya session id.
const TTL_MS = 4 * 60 * 60 * 1000;
const reads = new Map<string, Map<string, { hash: string; at: number }>>();
const keyOf = (projectId: string, agentId: string) => `${projectId}\0${agentId}`;

function hashOf(name: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path.join(libraryDir(), name, "SKILL.md"))).digest("hex");
  } catch {
    return null; // folder skill sudah tidak ada: tidak bisa diwajibkan
  }
}

export function pendingSkills(projectId: string, agentId: string): string[] {
  const seen = reads.get(keyOf(projectId, agentId));
  return assignedSkills(projectId).filter((name) => {
    const hash = hashOf(name);
    if (!hash) return false;
    const r = seen?.get(name.toLowerCase());
    return !r || r.hash !== hash || Date.now() - r.at > TTL_MS;
  });
}

export function markSkillRead(projectId: string, agentId: string, name: string): void {
  const real = assignedSkills(projectId).find((n) => n.toLowerCase() === name.toLowerCase());
  const hash = real && hashOf(real);
  if (!real || !hash) return;
  const key = keyOf(projectId, agentId);
  if (!reads.has(key)) reads.set(key, new Map());
  reads.get(key)!.set(real.toLowerCase(), { hash, at: Date.now() });
}

export function resetSkillReads(projectId: string, agentId: string): void {
  reads.delete(keyOf(projectId, agentId));
}

export function assertSkillsRead(projectId: string, agentId: string): void {
  const pending = pendingSkills(projectId, agentId);
  if (!pending.length) return;
  throw new ToolError("SKILL_REQUIRED", `skill terpasang belum dimuat: ${pending.join(", ")}`, {
    requiredSkills: pending,
    hint: `Panggil get_skill untuk: ${pending.join(", ")}; ikuti isinya, lalu ulangi aksi ini.`,
  });
}
