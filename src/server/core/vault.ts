import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
    if (!existsSync(file)) return;
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) {
      throw new Error("vault.json rusak: struktur entries tidak valid; vault tidak dimuat.");
    }
    for (const [k, v] of Object.entries(raw.entries)) {
      assertVaultName(k);
      if (typeof v !== "string" || v.length > MAX_VALUE_CHARS) throw new Error(`vault.json rusak: nilai tidak valid untuk ${k}`);
      this.entries.set(k, v);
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
    const previous = this.entries.get(name);
    this.entries.set(name, value);
    try { this.persist(); } catch (error) {
      if (previous === undefined) this.entries.delete(name);
      else this.entries.set(name, previous);
      throw error;
    }
  }

  delete(name: string): boolean {
    const previous = this.entries.get(name);
    const had = this.entries.delete(name);
    if (had) {
      try { this.persist(); } catch (error) {
        this.entries.set(name, previous!);
        throw error;
      }
    }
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
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
    const tmp = path.join(dir, `.${path.basename(this.file)}.tmp-${randomUUID()}`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2), "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, this.file);
      try { chmodSync(this.file, 0o600); } catch { /* Windows: ACL profil yang berlaku */ }
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* abaikan cleanup */ }
      throw error;
    }
  }
}
