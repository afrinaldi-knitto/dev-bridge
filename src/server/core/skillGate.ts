import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ToolError } from "./pathGuard.js";
import { assignedSkills, libraryDir } from "./skillLibrary.js";
import { alwaysRole, loadRole, type Role } from "./roleLibrary.js";
import type { Workplan } from "./workplan.js";

/** Skill pustaka yang terpasang wajib dimuat (get_skill) sebelum agent boleh mengubah/mengeksekusi. */

// shortcut: di memori dan per agent; chat baru dikenali lewat get_project_info atau kedaluwarsa. Ganti bila server punya session id.
const TTL_MS = 4 * 60 * 60 * 1000;
const reads = new Map<string, Map<string, { hash: string; at: number }>>();
const keyOf = (projectId: string, agentId: string) => `${projectId}\0${agentId}`;
// shortcut: role aktif hanya di memori; simpan di workplan saat langkah punya field role (tahap 2).
const roles = new Map<string, string>();

/** Role aktif saat ini; bila belum dipilih manual, gunakan role always: true yang terpasang. */
export function activeRole(projectId: string, agentId: string): Role | null {
  const forced = alwaysRole(projectId);
  if (forced) return forced;
  const name = roles.get(keyOf(projectId, agentId));
  return name ? loadRole(projectId, name) : null;
}

/** Ganti role = skill wajib dimuat ulang dari nol; name kosong = tanpa role. Role always: true tidak dapat dilepas/diganti. */
export function setActiveRole(projectId: string, agentId: string, name?: string): Role | null {
  const forced = alwaysRole(projectId);
  const role = name ? loadRole(projectId, name) : null;
  if (name && !role) throw new ToolError("NOT_FOUND", `role tidak terpasang di project ini: ${name}`);
  if (forced && (!role || role.name !== forced.name)) {
    throw new ToolError("ROLE_FORBIDDEN", `role ${forced.name} dipaksa selalu aktif (always: true) dan tidak dapat diganti atau dilepas`);
  }
  resetSkillReads(projectId, agentId);
  if (role) roles.set(keyOf(projectId, agentId), role.name);
  return role;
}

/** Role aktif menggantikan (bukan menambah) daftar skill project. */
const gatedSkills = (projectId: string, agentId: string) => activeRole(projectId, agentId)?.skills ?? assignedSkills(projectId);

function hashOf(name: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path.join(libraryDir(), name, "SKILL.md"))).digest("hex");
  } catch {
    return null; // folder skill sudah tidak ada: tidak bisa diwajibkan
  }
}

/**
 * Smart route: role aktif mengikuti langkah in_progress. Workplan tanpa field role tidak disentuh.
 * Mengembalikan paket ringkas hanya saat role berganti, agar riwayat panjang tidak perlu dibawa.
 */
export function applyStepRole(projectId: string, agentId: string, wp: Workplan) {
  if (!wp.steps.some((s) => s.role)) return null;
  if (alwaysRole(projectId)) return null; // role always: true tetap terkunci aktif
  if (wp.status === "completed" || wp.status === "aborted") {
    setActiveRole(projectId, agentId);
    return null;
  }
  const step = wp.steps.find((s) => s.status === "in_progress");
  if (!step) return null;
  const current = activeRole(projectId, agentId)?.name;
  if (step.role === current) return null;
  // Role yang sudah dilepas: kembali ke semua skill project (lebih ketat), dan beri tahu agent.
  const missing = step.role && !loadRole(projectId, step.role) ? step.role : null;
  const role = setActiveRole(projectId, agentId, missing ? undefined : step.role);
  return {
    role: role?.name ?? null,
    ...(missing ? { roleError: `role tidak terpasang di project ini: ${missing}` } : {}),
    instructions: role?.instructions ?? null,
    access: role?.access ?? null,
    mcp: role?.mcp ?? null,
    requiredSkills: pendingSkills(projectId, agentId),
    handoff: {
      goal: wp.goal,
      step: { id: step.id, title: step.title, note: step.note },
      done: wp.steps.filter((s) => s.status === "done").slice(-5)
        .map((s) => ({ id: s.id, role: s.role, title: s.title, note: s.note, files: s.touchedFiles.slice(0, 10) })),
      decisions: wp.decisions.slice(-10),
    },
    note: "Abaikan instruksi dan skill role sebelumnya; kerjakan hanya langkah ini.",
  };
}

export function pendingSkills(projectId: string, agentId: string): string[] {
  const seen = reads.get(keyOf(projectId, agentId));
  return gatedSkills(projectId, agentId).filter((name) => {
    const hash = hashOf(name);
    if (!hash) return false;
    const r = seen?.get(name.toLowerCase());
    return !r || r.hash !== hash || Date.now() - r.at > TTL_MS;
  });
}

export function markSkillRead(projectId: string, agentId: string, name: string): void {
  const real = gatedSkills(projectId, agentId).find((n) => n.toLowerCase() === name.toLowerCase());
  const hash = real && hashOf(real);
  if (!real || !hash) return;
  const key = keyOf(projectId, agentId);
  if (!reads.has(key)) reads.set(key, new Map());
  reads.get(key)!.set(real.toLowerCase(), { hash, at: Date.now() });
}

export function resetSkillReads(projectId: string, agentId: string): void {
  reads.delete(keyOf(projectId, agentId));
  roles.delete(keyOf(projectId, agentId));
}

/** Dipanggil untuk tool yang tidak readOnly. */
export function assertRoleCanWrite(projectId: string, agentId: string, tool: string): void {
  const role = activeRole(projectId, agentId);
  if (role?.access !== "read") return;
  throw new ToolError("ROLE_FORBIDDEN", `role ${role.name} hanya boleh membaca; ${tool} ditolak`);
}

export function assertRoleMcp(projectId: string, agentId: string, server: string, tool: string, readOnly: boolean): void {
  const role = activeRole(projectId, agentId);
  if (!role) return;
  if (role.mcp && !role.mcp.includes(server) && !role.mcp.includes(`${server}__${tool}`)) {
    throw new ToolError("ROLE_FORBIDDEN", `role ${role.name} tidak mengizinkan MCP ${server}__${tool}`);
  }
  if (!readOnly) assertRoleCanWrite(projectId, agentId, `MCP ${server}__${tool}`);
}

export function assertSkillsRead(projectId: string, agentId: string): void {
  const pending = pendingSkills(projectId, agentId);
  if (!pending.length) return;
  throw new ToolError("SKILL_REQUIRED", `skill terpasang belum dimuat: ${pending.join(", ")}`, {
    requiredSkills: pending,
    hint: `Panggil get_skill untuk: ${pending.join(", ")}; ikuti isinya, lalu ulangi aksi ini.`,
  });
}
