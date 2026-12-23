import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { globalConfigDir } from "../auth/token.js";
import { McpServerDefSchema, McpServerNameSchema, type McpServerDef } from "../config/schema.js";
import { atomicWrite } from "./atomicWrite.js";
import { ToolError } from "./pathGuard.js";
import { assertVaultName, type VaultStore } from "./vault.js";

export type McpScope = "global" | "project";

export interface ResolvedMcpServer {
  name: string;
  scope: McpScope;
  /** True bila nama server project sama dengan nama server global (menimpa global setelah di-trust). */
  override: boolean;
  /** Server global selalu dianggap trusted oleh pemilik; server project wajib cocok trustHash. */
  trusted: boolean;
  enabled: boolean;
  trustHash: string;
  def: McpServerDef;
}

export interface TrustEntry {
  hash: string;
  approvedAt: string;
}

export interface ImportCandidate {
  name: string;
  def: McpServerDef;
  source: ".mcp.json";
  existsIn: McpScope | null;
}

export interface ImportScanResult {
  found: boolean;
  path: string;
  candidates: ImportCandidate[];
  skipped: { name: string; reason: string }[];
  error?: string;
}

/**
 * Serialisasi JSON deterministik (kunci terurut) agar trustHash stabil
 * walaupun urutan properti di JSON berubah.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * Hash kanonis dari definisi eksekusi/koneksi server MCP.
 * Perubahan satu byte saja pada command/args/cwd/url/headers/env/transport
 * otomatis mengubah hash dan menggugurkan trust project sebelumnya.
 */
export function computeTrustHash(def: McpServerDef): string {
  const material =
    def.transport === "stdio"
      ? {
          transport: def.transport,
          command: def.command,
          args: def.args ?? [],
          cwd: def.cwd ?? null,
          env: def.env ?? {},
        }
      : {
          transport: def.transport,
          url: def.url,
          headers: def.headers ?? {},
          fallbackSse: def.fallbackSse ?? false,
        };
  return createHash("sha256").update(stableStringify(material)).digest("hex");
}

/**
 * Resolve referensi `vault:NAMA` pada satu string (dipakai header HTTP/SSE dan env).
 * Mendukung nilai penuh `"vault:NAMA"` maupun pola seperti `"Bearer vault:NAMA"`.
 */
export function resolveVaultTemplate(value: string, vault: VaultStore, fieldLabel: string): string {
  return value.replace(/\bvault:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
    assertVaultName(name);
    const resolved = vault.get(name);
    if (resolved === undefined) {
      throw new ToolError("TASK_NOT_ALLOWED", `vault key tidak ditemukan untuk ${fieldLabel}: ${name}`, {
        hint: "Daftarkan dulu lewat UI DevBridge (panel Vault) atau POST /api/vault dari sesi lokal.",
      });
    }
    return resolved;
  });
}

export function resolveVaultRecord(
  spec: Record<string, string> | undefined,
  vault: VaultStore,
  kind: "env" | "header",
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec ?? {})) {
    if (v.startsWith("vault:")) {
      const name = v.slice("vault:".length);
      assertVaultName(name);
      const val = vault.get(name);
      if (val === undefined) {
        throw new ToolError("TASK_NOT_ALLOWED", `vault key tidak ditemukan untuk ${kind} ${k}: ${name}`, {
          hint: "Daftarkan dulu lewat UI DevBridge (panel Vault) atau POST /api/vault dari sesi lokal.",
        });
      }
      out[k] = val;
    } else if (kind === "header" && /\bvault:[A-Za-z_]/.test(v)) {
      out[k] = resolveVaultTemplate(v, vault, `${kind} ${k}`);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Validasi peta server MCP dari JSON mentah (gagal-aman: hanya entri valid yang diambil). */
export function parseMcpServerMap(raw: unknown): {
  servers: Record<string, McpServerDef>;
  skipped: { name: string; reason: string }[];
} {
  const servers: Record<string, McpServerDef> = {};
  const skipped: { name: string; reason: string }[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { servers, skipped };
  }
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const nameParsed = McpServerNameSchema.safeParse(name);
    if (!nameParsed.success) {
      skipped.push({ name, reason: nameParsed.error.issues[0]?.message ?? "nama tidak valid" });
      continue;
    }
    const normalized = normalizeExternalMcpEntry(entry);
    const parsed = McpServerDefSchema.safeParse(normalized);
    if (!parsed.success) {
      skipped.push({
        name,
        reason: parsed.error.issues.map((i) => `${i.path.join(".") || "def"}: ${i.message}`).join("; "),
      });
      continue;
    }
    servers[nameParsed.data] = parsed.data;
  }
  return { servers, skipped };
}

/** Normalisasi format umum config MCP eksternal (command tanpa field `transport`, type:"http"/"sse", `serverUrl`, `http_headers`). */
export function normalizeExternalMcpEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const obj = { ...(entry as Record<string, unknown>) };
  if (typeof obj.url !== "string" && typeof obj.serverUrl === "string") {
    obj.url = obj.serverUrl;
    delete obj.serverUrl;
  }
  if (!obj.headers && obj.http_headers && typeof obj.http_headers === "object" && !Array.isArray(obj.http_headers)) {
    obj.headers = obj.http_headers;
    delete obj.http_headers;
  }
  if (typeof obj.transport === "string") return obj;
  if (obj.type === "http" || obj.type === "streamable-http" || obj.type === "streamableHttp") {
    const { type: _t, ...rest } = obj;
    return { transport: "http", ...rest };
  }
  if (obj.type === "sse") {
    const { type: _t, ...rest } = obj;
    return { transport: "sse", ...rest };
  }
  if (obj.type === "stdio" || (!obj.type && typeof obj.command === "string")) {
    const { type: _t, ...rest } = obj;
    return { transport: "stdio", ...rest };
  }
  if (typeof obj.url === "string") {
    return { transport: "http", ...obj };
  }
  return obj;
}

/**
 * Resolve referensi `vault:NAMA` pada definisi server khusus untuk perbandingan
 * hash (`installed` vs `changed`). Mengembalikan `null` bila ada kunci vault hilang.
 */
export function resolveDefForCompare(def: McpServerDef, vault: VaultStore): McpServerDef | null {
  try {
    if (def.transport === "stdio") {
      return { ...def, env: resolveVaultRecord(def.env, vault, "env") };
    }
    return { ...def, headers: resolveVaultRecord(def.headers, vault, "header") };
  } catch {
    return null;
  }
}

/**
 * Scanner `.mcp.json` project bersifat READ-ONLY / opt-in.
 * Tidak pernah mengaktifkan server secara otomatis — hanya mengembalikan
 * kandidat untuk ditinjau & disetujui pemilik lewat UI.
 */
export async function scanProjectMcpJson(
  root: string,
  existingGlobal: Record<string, McpServerDef>,
  existingProject: Record<string, McpServerDef>,
): Promise<ImportScanResult> {
  const file = path.join(root, ".mcp.json");
  let rawText: string;
  try {
    rawText = await readFile(file, "utf8");
  } catch {
    return { found: false, path: ".mcp.json", candidates: [], skipped: [] };
  }
  let parsedJson: any;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (e: any) {
    return {
      found: true,
      path: ".mcp.json",
      candidates: [],
      skipped: [],
      error: `JSON tidak valid: ${String(e?.message ?? e)}`,
    };
  }
  const map = parsedJson?.mcpServers ?? parsedJson?.servers ?? {};
  const { servers, skipped } = parseMcpServerMap(map);
  const candidates: ImportCandidate[] = Object.entries(servers).map(([name, def]) => ({
    name,
    def,
    source: ".mcp.json",
    existsIn: name in existingProject ? "project" : name in existingGlobal ? "global" : null,
  }));
  return { found: true, path: ".mcp.json", candidates, skipped };
}

/** Masking nilai sensitif saat mengembalikan definisi server ke UI (jangan pernah bocorkan nilai polos). */
export function sanitizeMcpDefForView(def: McpServerDef): McpServerDef {
  const maskRecord = (rec: Record<string, string> | undefined) => {
    if (!rec) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (v.startsWith("vault:") || /\bvault:[A-Za-z_][A-Za-z0-9_]*/.test(v)) out[k] = v;
      else if (/token|secret|key|auth|pass/i.test(k)) out[k] = "••••••••";
      else out[k] = v;
    }
    return out;
  };
  const sanitizeArgs = (args: string[] | undefined) => {
    if (!args) return undefined;
    const out = [...args];
    for (let i = 0; i < out.length; i++) {
      const arg = out[i]!;
      const inline = arg.match(/^(--?[^=]*(?:token|secret|api[_-]?key|auth|pass)[^=]*)=(.*)$/i);
      if (inline) {
        out[i] = inline[1] + "=••••••••";
        continue;
      }
      // Header auth sering diteruskan lewat argumen -H/--header, bukan flag --token.
      const embedded = arg.match(/(\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\b\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?)([^\s,;]+)/i);
      if (embedded) {
        out[i] = arg.slice(0, embedded.index) + embedded[1] + "••••••••" + arg.slice(embedded.index! + embedded[0].length);
        continue;
      }
      if (/^--?[^=]*(?:token|secret|api[_-]?key|auth|pass)[^=]*$/i.test(arg) && out[i + 1] !== undefined) {
        out[i + 1] = "••••••••";
      }
    }
    return out;
  };
  const sanitizeUrl = (value: string) => {
    try {
      const url = new URL(value);
      if (url.username) url.username = "••••••••";
      if (url.password) url.password = "••••••••";
      for (const key of [...url.searchParams.keys()]) {
        if (/token|secret|api[_-]?key|auth|pass/i.test(key)) url.searchParams.set(key, "••••••••");
      }
      if (url.hash) url.hash = "••••••••";
      url.pathname = url.pathname.split("/").map((segment) => {
        let decoded = segment;
        try { decoded = decodeURIComponent(segment); } catch { /* pertahankan segmen mentah */ }
        return /token|secret|api[_-]?key|auth|pass/i.test(decoded) ? "••••••••" : segment;
      }).join("/");
      return url.toString();
    } catch {
      return "[URL disembunyikan]";
    }
  };
  if (def.transport === "stdio") {
    return { ...def, args: sanitizeArgs(def.args), env: maskRecord(def.env) };
  }
  return { ...def, url: sanitizeUrl(def.url), headers: maskRecord(def.headers) };
}

export class McpRegistryStore {
  private globalServers: Record<string, McpServerDef> = {};
  private trustMap: Record<string, Record<string, TrustEntry>> = {};
  private readonly globalFile: string;
  private readonly trustFile: string;

  constructor(opts: { globalFile?: string; trustFile?: string } = {}) {
    this.globalFile = opts.globalFile ?? path.join(globalConfigDir(), "mcp.json");
    this.trustFile = opts.trustFile ?? path.join(globalConfigDir(), "mcp-trust.json");
    this.loadSync();
  }

  private loadSync(): void {
    try {
      if (existsSync(this.globalFile)) {
        const raw = JSON.parse(readFileSync(this.globalFile, "utf8"));
        this.globalServers = parseMcpServerMap(raw?.mcpServers ?? raw).servers;
      }
    } catch {
      this.globalServers = {};
    }
    try {
      if (existsSync(this.trustFile)) {
        const raw = JSON.parse(readFileSync(this.trustFile, "utf8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          this.trustMap = raw as Record<string, Record<string, TrustEntry>>;
        }
      }
    } catch {
      this.trustMap = {};
    }
  }

  private async writeSecretFile(file: string, data: unknown): Promise<void> {
    mkdirSync(path.dirname(file), { recursive: true });
    await atomicWrite(file, JSON.stringify(data, null, 2));
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows: ACL profil pengguna yang berlaku */
    }
  }

  getGlobalServers(): Record<string, McpServerDef> {
    return { ...this.globalServers };
  }

  async setGlobalServer(name: string, def: McpServerDef): Promise<void> {
    const validName = McpServerNameSchema.parse(name);
    const validDef = McpServerDefSchema.parse(def);
    this.globalServers[validName] = validDef;
    await this.writeSecretFile(this.globalFile, { version: 1, mcpServers: this.globalServers });
  }

  async removeGlobalServer(name: string): Promise<boolean> {
    if (!(name in this.globalServers)) return false;
    delete this.globalServers[name];
    await this.writeSecretFile(this.globalFile, { version: 1, mcpServers: this.globalServers });
    return true;
  }

  isTrusted(projectId: string, name: string, def: McpServerDef): boolean {
    const entry = this.trustMap[projectId]?.[name];
    if (!entry) return false;
    return entry.hash === computeTrustHash(def);
  }

  async approveTrust(projectId: string, name: string, def: McpServerDef): Promise<TrustEntry> {
    const entry: TrustEntry = { hash: computeTrustHash(def), approvedAt: new Date().toISOString() };
    this.trustMap[projectId] = { ...(this.trustMap[projectId] ?? {}), [name]: entry };
    await this.writeSecretFile(this.trustFile, this.trustMap);
    return entry;
  }

  async revokeTrust(projectId: string, name: string): Promise<boolean> {
    if (!this.trustMap[projectId]?.[name]) return false;
    delete this.trustMap[projectId]![name];
    if (Object.keys(this.trustMap[projectId]!).length === 0) delete this.trustMap[projectId];
    await this.writeSecretFile(this.trustFile, this.trustMap);
    return true;
  }

  mergeServers(projectId: string, projectServers: Record<string, McpServerDef>): ResolvedMcpServer[] {
    const out = new Map<string, ResolvedMcpServer>();
    for (const [name, def] of Object.entries(this.globalServers)) {
      out.set(name, {
        name,
        scope: "global",
        override: false,
        trusted: true,
        enabled: def.enabled !== false,
        trustHash: computeTrustHash(def),
        def,
      });
    }
    for (const [name, def] of Object.entries(projectServers ?? {})) {
      const override = out.has(name);
      const trusted = this.isTrusted(projectId, name, def);
      // Bila project menimpa global namun BELUM di-trust, tetap tampilkan entri project sebagai
      // untrusted (tidak diam-diam memakai global agar pemilik sadar ada konflik nama).
      out.set(name, {
        name,
        scope: "project",
        override,
        trusted,
        enabled: def.enabled !== false,
        trustHash: computeTrustHash(def),
        def,
      });
    }
    return [...out.values()].sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "global" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }
}
