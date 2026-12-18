import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { globalConfigDir } from "../auth/token.js";
import { ToolError } from "./pathGuard.js";

/**
 * Vault secret lokal: nilai disimpan HANYA di ~/.devbridge/vault.json (0600,
 * di luar project, tidak pernah masuk repo/chat). Model chat hanya bisa
 * MERUJUK nama (`vault:NAMA`) — nilai disuntikkan server ke env proses anak.
 * UI/API lokal hanya bisa mendaftar nama + menyetel nilai, tidak pernah membaca balik.
 */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_VALUE_CHARS = 16384;

export function assertVaultName(name: string): void {
  if (!NAME_RE.test(name ?? "") || name.length > 128) {
    throw new ToolError("INVALID_VAULT", `nama vault tidak valid: ${JSON.stringify(name)} (huruf/angka/_ , maks 128)`);
  }
}

export class VaultStore {
  private entries = new Map<string, string>();
  constructor(private file: string = path.join(globalConfigDir(), "vault.json")) {
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        for (const [k, v] of Object.entries(raw?.entries ?? {})) {
          if (typeof v === "string") this.entries.set(k, v);
        }
      }
    } catch {
      /* vault belum ada/rusak — mulai kosong */
    }
  }

  names(): string[] {
    return [...this.entries.keys()].sort();
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  get(name: string): string | undefined {
    return this.entries.get(name);
  }

  set(name: string, value: string): void {
    assertVaultName(name);
    if (typeof value !== "string" || value.length > MAX_VALUE_CHARS || value.includes("\0")) {
      throw new ToolError("INVALID_VAULT", "nilai vault kosong/melebihi batas");
    }
    this.entries.set(name, value);
    this.persist();
  }

  delete(name: string): boolean {
    const had = this.entries.delete(name);
    if (had) this.persist();
    return had;
  }

  /** Resolve referensi "vault:NAMA" (atau nilai polos) menjadi env untuk proses anak. */
  resolveEnv(spec: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec ?? {})) {
      if (v.startsWith("vault:")) {
        const name = v.slice("vault:".length);
        assertVaultName(name);
        const val = this.get(name);
        if (val === undefined) {
          throw new ToolError("TASK_NOT_ALLOWED", `vault key tidak ditemukan untuk env ${k}: ${name}`, {
            hint: "Daftarkan dulu lewat UI DevBridge (panel Vault) atau POST /api/vault dari sesi lokal.",
          });
        }
        out[k] = val;
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  private persist() {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2), { encoding: "utf8", mode: 0o600 });
      try { chmodSync(this.file, 0o600); } catch { /* Windows: ACL profil yang berlaku */ }
    } catch {
      /* best-effort */
    }
  }
}
