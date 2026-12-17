import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_DENYLIST, DEFAULT_LIMITS, DEFAULT_POLICY, defaultProjectConfig } from "./defaults.js";
import { ProjectConfigSchema, type ProjectConfig } from "./schema.js";

/**
 * Gabungan: defaults ← devbridge.config.json di root project.
 * Global token dibaca terpisah dari ~/.devbridge/config.json (auth/token.ts).
 */
export async function loadProjectConfig(root: string): Promise<ProjectConfig> {
  const base = defaultProjectConfig();
  const file = path.join(root, "devbridge.config.json");
  let raw: unknown = null;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return base;
  }
  const parsed = ProjectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    // Jangan gagal total: pakai defaults, tapi laporkan lewat console agar terlihat pengguna.
    console.warn(`[devbridge] devbridge.config.json tidak valid, memakai defaults: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
    return base;
  }
  const p = parsed.data;
  return {
    autoCheckpoint: p.autoCheckpoint ?? false,
    oauthEnabled: p.oauthEnabled ?? true,
    tasks: p.tasks ?? {},
    policy: { ...DEFAULT_POLICY, ...(p.policy ?? {}) },
    limits: { ...DEFAULT_LIMITS, ...(p.limits ?? {}) },
    denylist: [...DEFAULT_DENYLIST, ...(p.denylist ?? [])],
    tunnel: p.tunnel,
  };
}
