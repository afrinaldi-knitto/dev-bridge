import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_DENYLIST, DEFAULT_LIMITS, DEFAULT_POLICY, defaultProjectConfig } from "./defaults.js";
import { ProjectConfigSchema, type ProjectConfig } from "./schema.js";

/**
 * Gabungan: defaults ← devbridge.config.json di root project.
 * Global token dibaca terpisah dari ~/.devbridge/config.json (auth/token.ts).
 *
 * FAIL-CLOSED saat startup: file config yang ADA tetapi rusak/tidak valid
 * melempar error jelas — kebijakan keamanan pemilik (mis. run_shell: deny)
 * tidak boleh diam-diam longgar kembali ke default hanya karena typo JSON.
 * Live-reload di tengah jalan tidak memakai jalur ini (mempertahankan
 * config terakhir yang valid — lihat refreshProjectTasks di context.ts).
 */
export async function loadProjectConfig(root: string): Promise<ProjectConfig> {
  const base = defaultProjectConfig();
  const file = path.join(root, "devbridge.config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return base; // tidak ada file (atau tidak terbaca) -> defaults
  }
  if (!text.trim()) return base;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`[devbridge] devbridge.config.json tidak valid (JSON rusak): ${(e as Error).message}. Perbaiki file atau hapus untuk memakai defaults — server menolak start (fail-closed) agar policy keamanan Anda tidak diam-diam longgar.`);
  }
  const parsed = ProjectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`[devbridge] devbridge.config.json tidak valid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Perbaiki file atau hapus untuk memakai defaults — server menolak start (fail-closed).`);
  }
  const p = parsed.data;
  return {
    autoCheckpoint: p.autoCheckpoint ?? false,
    autoVerify: p.autoVerify ?? true,
    mcpToolMode: p.mcpToolMode ?? "balanced",
    workplan: p.workplan,
    securityProfile: p.securityProfile ?? "safe",
    verify: p.verify,
    oauthEnabled: p.oauthEnabled ?? true,
    allowSecretPath: p.allowSecretPath ?? true,
    tasks: p.tasks ?? {},
    mcpServers: p.mcpServers ?? {},
    policy: { ...DEFAULT_POLICY, ...(p.policy ?? {}) },
    limits: { ...DEFAULT_LIMITS, ...(p.limits ?? {}) },
    denylist: [...DEFAULT_DENYLIST, ...(p.denylist ?? [])],
    tunnel: p.tunnel,
  };
}
