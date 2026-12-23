import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { McpServerDefSchema, McpServerNameSchema, type McpServerDef } from "../config/schema.js";
import {
  computeTrustHash,
  normalizeExternalMcpEntry,
  resolveDefForCompare,
  sanitizeMcpDefForView,
  type McpScope,
} from "./mcpRegistry.js";
import { ToolError } from "./pathGuard.js";
import { assertVaultName, type VaultStore } from "./vault.js";

export const HOST_SOURCE_IDS = [
  "claude-code",
  "claude-desktop",
  "cursor",
  "gemini-config",
  "gemini-settings",
  "vscode",
  "codex",
  "project",
] as const;

export type HostSourceId = (typeof HOST_SOURCE_IDS)[number];

export interface HostMcpSourceDef {
  id: HostSourceId;
  label: string;
  format: "json" | "toml";
  resolvePath: (root: string) => string | null;
}

const SENSITIVE_KEY_RE = /token|secret|password|api[_-]?key|authorization/i;
const AUTH_SCHEME_RE = /^(Bearer|Basic|Token)\s+(.+)$/i;
const HAS_VAULT_REF_RE = /\bvault:[A-Za-z_][A-Za-z0-9_]*/;
const MAX_HOST_MCP_CONFIG_BYTES = 2 * 1024 * 1024;

const TRANSPORT_PRIORITY: Record<McpServerDef["transport"], number> = {
  http: 0,
  sse: 1,
  stdio: 2,
};

function appDataConfigPath(...segments: string[]): string | null {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, ...segments);
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", ...segments);
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdg, ...segments);
}

/** Allowlist lokasi config MCP host yang didukung. Tidak pernah menerima path bebas dari request. */
export const HOST_MCP_SOURCES: HostMcpSourceDef[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    format: "json",
    resolvePath: () => path.join(os.homedir(), ".claude.json"),
  },
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    format: "json",
    resolvePath: () => appDataConfigPath("Claude", "claude_desktop_config.json"),
  },
  {
    id: "cursor",
    label: "Cursor",
    format: "json",
    resolvePath: () => path.join(os.homedir(), ".cursor", "mcp.json"),
  },
  {
    id: "gemini-config",
    label: "Gemini Config",
    format: "json",
    resolvePath: () => path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
  },
  {
    id: "gemini-settings",
    label: "Gemini Settings",
    format: "json",
    resolvePath: () => path.join(os.homedir(), ".gemini", "settings.json"),
  },
  {
    id: "vscode",
    label: "VS Code",
    format: "json",
    resolvePath: () => appDataConfigPath("Code", "User", "mcp.json"),
  },
  {
    id: "codex",
    label: "Codex",
    format: "toml",
    resolvePath: () => path.join(os.homedir(), ".codex", "config.toml"),
  },
  {
    id: "project",
    label: ".mcp.json",
    format: "json",
    resolvePath: (root) => path.join(root, ".mcp.json"),
  },
];

export function isHostSourceId(value: string): value is HostSourceId {
  return (HOST_SOURCE_IDS as readonly string[]).includes(value);
}

/** Hapus komentar TOML di luar tanda kutip. */
function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function unescapeTomlBasic(s: string): string {
  return s.replace(/\\(["\\ntr])/g, (_m, c: string) => {
    if (c === "n") return "\n";
    if (c === "r") return "\r";
    if (c === "t") return "\t";
    return c;
  });
}

function parseTomlKeySegments(header: string): string[] {
  const segs: string[] = [];
  let i = 0;
  while (i < header.length) {
    while (i < header.length && /\s/.test(header[i]!)) i++;
    if (i >= header.length) break;
    const ch = header[i]!;
    if (ch === '"') {
      let val = "";
      i++;
      while (i < header.length && header[i] !== '"') {
        if (header[i] === "\\" && i + 1 < header.length) {
          val += unescapeTomlBasic(header[i]! + header[i + 1]!);
          i += 2;
        } else {
          val += header[i]!;
          i++;
        }
      }
      i++; // tutup "
      segs.push(val);
    } else if (ch === "'") {
      const end = header.indexOf("'", i + 1);
      if (end < 0) break;
      segs.push(header.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < header.length && header[i] !== "." && !/\s/.test(header[i]!)) i++;
      segs.push(header.slice(start, i));
    }
    while (i < header.length && /\s/.test(header[i]!)) i++;
    if (header[i] === ".") i++;
  }
  return segs;
}

function splitTopLevelCommas(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; cur += ch; }
    else if (ch === "'") { inSingle = true; cur += ch; }
    else if (ch === "[" || ch === "{") { depth++; cur += ch; }
    else if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); cur += ch; }
    else if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(raw: string): unknown {
  const v = raw.trim();
  if (!v) return undefined;
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    return unescapeTomlBasic(v.slice(1, -1));
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
    return v.slice(1, -1);
  }
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
  if (v.startsWith("[") && v.endsWith("]")) {
    return splitTopLevelCommas(v.slice(1, -1))
      .map((item) => parseTomlValue(item))
      .filter((x) => x !== undefined);
  }
  if (v.startsWith("{") && v.endsWith("}")) {
    const obj: Record<string, unknown> = {};
    for (const part of splitTopLevelCommas(v.slice(1, -1))) {
      const eq = findUnquotedEquals(part);
      if (eq <= 0) continue;
      const kSegs = parseTomlKeySegments(part.slice(0, eq));
      const key = kSegs[0];
      if (!key) continue;
      obj[key] = parseTomlValue(part.slice(eq + 1));
    }
    return obj;
  }
  return undefined;
}

function findUnquotedEquals(line: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

function bracketBalance(text: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let balance = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") balance++;
    else if (ch === "]" || ch === "}") balance--;
  }
  return balance;
}

/**
 * Parser TOML minimal khusus bagian `[mcp_servers.<nama>]`, `.env`, dan `.http_headers`
 * pada `~/.codex/config.toml` tanpa menambah dependensi baru.
 */
export function parseCodexMcpToml(text: string): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  const lines = text.split(/\r?\n/);
  let current: { name: string; sub: null | "env" | "http_headers" } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]!).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const inner = line.slice(1, -1).trim();
      if (inner.startsWith("[") || inner.endsWith("]")) {
        current = null;
        continue;
      }
      const segs = parseTomlKeySegments(inner);
      if (segs[0] === "mcp_servers" && segs[1]) {
        const name = segs[1];
        if (!servers[name]) servers[name] = {};
        if (segs.length === 2) {
          current = { name, sub: null };
        } else if (segs.length === 3 && (segs[2] === "env" || segs[2] === "http_headers")) {
          current = { name, sub: segs[2] };
          if (!servers[name]![segs[2]] || typeof servers[name]![segs[2]] !== "object") {
            servers[name]![segs[2]] = {};
          }
        } else {
          current = null;
        }
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    const eq = findUnquotedEquals(line);
    if (eq <= 0) continue;
    const keySegs = parseTomlKeySegments(line.slice(0, eq));
    const key = keySegs[0];
    if (!key) continue;
    let rawVal = line.slice(eq + 1).trim();
    // Gabungkan array/inline-table multi-baris.
    while (bracketBalance(rawVal) > 0 && i + 1 < lines.length) {
      i++;
      rawVal += " " + stripTomlComment(lines[i]!).trim();
    }
    const parsed = parseTomlValue(rawVal);
    if (parsed === undefined) continue;

    const target = servers[current.name]!;
    if (current.sub) {
      const bag = (target[current.sub] as Record<string, unknown>) ?? {};
      bag[key] = typeof parsed === "string" ? parsed : String(parsed);
      target[current.sub] = bag;
    } else if (keySegs.length === 2 && (keySegs[0] === "env" || keySegs[0] === "http_headers")) {
      const bag = (target[keySegs[0]] && typeof target[keySegs[0]] === "object"
        ? (target[keySegs[0]] as Record<string, unknown>)
        : {});
      bag[keySegs[1]!] = typeof parsed === "string" ? parsed : String(parsed);
      target[keySegs[0]] = bag;
    } else {
      target[key] = parsed;
    }
  }
  return servers;
}

function normalizeUrlForSelfCheck(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1" || u.hostname === "[::1]"
      ? "127.0.0.1"
      : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const pathname = u.pathname.replace(/\/+$/, "").toLowerCase();
    return `${u.protocol}//${host}:${port}${pathname}`;
  } catch {
    return null;
  }
}

function isSelfDevBridgeUrl(candidateUrl: string, selfUrls: string[]): boolean {
  const norm = normalizeUrlForSelfCheck(candidateUrl);
  if (!norm) return false;
  for (const selfRaw of selfUrls) {
    const selfNorm = normalizeUrlForSelfCheck(selfRaw);
    if (!selfNorm) continue;
    // Cocok persis (/mcp) atau secret-path (/mcp/<token>).
    if (norm === selfNorm || norm.startsWith(`${selfNorm}/`)) return true;
  }
  return false;
}

function countSecretFields(def: McpServerDef): number {
  const rec = def.transport === "stdio" ? def.env : def.headers;
  let count = 0;
  for (const [k, v] of Object.entries(rec ?? {})) {
    if (SENSITIVE_KEY_RE.test(k) && v && !HAS_VAULT_REF_RE.test(v)) count++;
  }
  return count;
}

function sanitizeVaultSegment(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56) || "VAL";
}

function buildVaultKeyName(serverName: string, fieldKey: string, value: string, vault: VaultStore): string {
  const base = `MCP_${sanitizeVaultSegment(serverName)}_${sanitizeVaultSegment(fieldKey)}`.slice(0, 128);
  assertVaultName(base);
  const existing = vault.get(base);
  if (existing === undefined || existing === value) return base;

  // Nama server seperti "foo-bar" dan "foo_bar" berbagi normalisasi yang sama.
  // Tambahkan suffix stabil dari nama asli agar migrasi kedua tidak menimpa secret pertama.
  const digest = createHash("sha256").update(`${serverName}\0${fieldKey}`).digest("hex").slice(0, 10);
  let suffix = digest;
  let candidate = `${base.slice(0, 117)}_${suffix}`;
  let collision = 2;
  while (vault.get(candidate) !== undefined && vault.get(candidate) !== value) {
    suffix = `${digest}_${collision++}`;
    candidate = `${base.slice(0, 128 - suffix.length - 1)}_${suffix}`;
  }
  assertVaultName(candidate);
  return candidate;
}

/**
 * Pindahkan nilai sensitif dari `env` / `headers` ke `VaultStore` dan kembalikan
 * definisi yang hanya menyimpan referensi `vault:NAMA`.
 */
export function migrateSecretsToVault(
  serverName: string,
  def: McpServerDef,
  vault: VaultStore,
): { def: McpServerDef; migratedKeys: string[] } {
  const migratedKeys: string[] = [];
  if (def.transport === "stdio") {
    if (!def.env) return { def, migratedKeys };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(def.env)) {
      if (SENSITIVE_KEY_RE.test(k) && v && !HAS_VAULT_REF_RE.test(v)) {
        const vaultName = buildVaultKeyName(serverName, k, v, vault);
        vault.set(vaultName, v);
        env[k] = `vault:${vaultName}`;
        migratedKeys.push(vaultName);
      } else {
        env[k] = v;
      }
    }
    return { def: { ...def, env }, migratedKeys };
  }

  if (!def.headers) return { def, migratedKeys };
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.headers)) {
    if (SENSITIVE_KEY_RE.test(k) && v && !HAS_VAULT_REF_RE.test(v)) {
      const authMatch = AUTH_SCHEME_RE.exec(v.trim());
      const secretValue = authMatch?.[2]?.trim() || v;
      const vaultName = buildVaultKeyName(serverName, k, secretValue, vault);
      if (authMatch && authMatch[2]?.trim()) {
        vault.set(vaultName, authMatch[2].trim());
        headers[k] = `${authMatch[1]} vault:${vaultName}`;
      } else {
        vault.set(vaultName, v);
        headers[k] = `vault:${vaultName}`;
      }
      migratedKeys.push(vaultName);
    } else {
      headers[k] = v;
    }
  }
  return { def: { ...def, headers }, migratedKeys };
}

interface RawParsedEntry {
  sourceId: HostSourceId;
  sourceLabel: string;
  name: string;
  def: McpServerDef;
}

async function readSourceEntries(
  source: HostMcpSourceDef,
  root: string,
  selfUrls: string[],
): Promise<{
  entries: RawParsedEntry[];
  skipped: { sourceId: HostSourceId; name: string; reason: string }[];
}> {
  const entries: RawParsedEntry[] = [];
  const skipped: { sourceId: HostSourceId; name: string; reason: string }[] = [];
  const filePath = source.resolvePath(root);
  if (!filePath) return { entries, skipped };

  let rawText: string;
  try {
    const info = await stat(filePath);
    if (info.size > MAX_HOST_MCP_CONFIG_BYTES) {
      skipped.push({ sourceId: source.id, name: source.id, reason: `file config melebihi batas ${MAX_HOST_MCP_CONFIG_BYTES} byte` });
      return { entries, skipped };
    }
    rawText = await readFile(filePath, "utf8");
  } catch {
    return { entries, skipped };
  }

  let map: unknown = {};
  try {
    if (source.format === "toml") {
      map = parseCodexMcpToml(rawText);
    } else {
      const json = JSON.parse(rawText);
      map = json?.mcpServers ?? json?.servers ?? {};
    }
  } catch {
    skipped.push({ sourceId: source.id, name: source.id, reason: `format ${source.format.toUpperCase()} tidak valid` });
    return { entries, skipped };
  }

  if (!map || typeof map !== "object" || Array.isArray(map)) return { entries, skipped };
  for (const [rawName, rawDef] of Object.entries(map as Record<string, unknown>)) {
    const nameParsed = McpServerNameSchema.safeParse(rawName);
    if (!nameParsed.success) {
      skipped.push({
        sourceId: source.id,
        name: rawName,
        reason: nameParsed.error.issues[0]?.message ?? "nama tidak valid",
      });
      continue;
    }
    const normalized = normalizeExternalMcpEntry(rawDef);
    const defParsed = McpServerDefSchema.safeParse(normalized);
    if (!defParsed.success) {
      skipped.push({
        sourceId: source.id,
        name: rawName,
        reason: defParsed.error.issues.map((i) => `${i.path.join(".") || "def"}: ${i.message}`).join("; "),
      });
      continue;
    }
    const def = defParsed.data;
    if (def.transport !== "stdio" && isSelfDevBridgeUrl(def.url, selfUrls)) {
      skipped.push({
        sourceId: source.id,
        name: nameParsed.data,
        reason: "menunjuk ke server DevBridge sendiri (dilewati agar tidak terjadi loop)",
      });
      continue;
    }
    entries.push({
      sourceId: source.id,
      sourceLabel: source.label,
      name: nameParsed.data,
      def,
    });
  }
  return { entries, skipped };
}

export interface DiscoveredVariantView {
  sourceId: HostSourceId;
  sources: HostSourceId[];
  sourceLabels: string[];
  transport: McpServerDef["transport"];
  target: string;
  secretFieldCount: number;
  def: McpServerDef;
}

export interface DiscoveredMcpCandidate {
  name: string;
  status: "new" | "installed" | "changed";
  installedIn: McpScope | null;
  defaultScope: McpScope;
  defaultVariantIndex: number;
  matchedVariantIndex: number | null;
  variants: DiscoveredVariantView[];
}

export interface HostMcpDiscoveryResult {
  scannedSources: { id: HostSourceId; label: string; found: number }[];
  candidates: DiscoveredMcpCandidate[];
  skipped: { sourceId: HostSourceId; name: string; reason: string }[];
}

/**
 * Memindai config MCP yang terpasang di perangkat + `.mcp.json` project secara READ-ONLY.
 * - Tidak pernah mengembalikan nilai secret polos (`def` selalu disanitasi).
 * - Tidak pernah auto-spawn atau auto-enable server.
 * - Mengelompokkan & mendeduplikasi berdasarkan nama server, dengan prioritas `http > sse > stdio`.
 */
export async function discoverHostMcpServers(opts: {
  root: string;
  existingGlobal: Record<string, McpServerDef>;
  existingProject: Record<string, McpServerDef>;
  vault: VaultStore;
  selfUrls?: string[];
  sources?: HostMcpSourceDef[];
}): Promise<HostMcpDiscoveryResult> {
  const sources = opts.sources ?? HOST_MCP_SOURCES;
  const selfUrls = opts.selfUrls ?? [];
  const scannedSources: { id: HostSourceId; label: string; found: number }[] = [];
  const skipped: { sourceId: HostSourceId; name: string; reason: string }[] = [];

  type VariantBucket = {
    sourceId: HostSourceId;
    sources: HostSourceId[];
    sourceLabels: string[];
    def: McpServerDef;
    hash: string;
    compareHash: string | null;
  };
  const groups = new Map<string, Map<string, VariantBucket>>();

  const results = await Promise.all(sources.map(async (src) => ({ src, res: await readSourceEntries(src, opts.root, selfUrls) })));
  for (const { src, res } of results) {
    scannedSources.push({ id: src.id, label: src.label, found: res.entries.length });
    skipped.push(...res.skipped);
    for (const entry of res.entries) {
      let byHash = groups.get(entry.name);
      if (!byHash) {
        byHash = new Map();
        groups.set(entry.name, byHash);
      }
      const hash = computeTrustHash(entry.def);
      const existing = byHash.get(hash);
      if (existing) {
        if (!existing.sources.includes(entry.sourceId)) {
          existing.sources.push(entry.sourceId);
          existing.sourceLabels.push(entry.sourceLabel);
        }
      } else {
        const resolved = resolveDefForCompare(entry.def, opts.vault);
        byHash.set(hash, {
          sourceId: entry.sourceId,
          sources: [entry.sourceId],
          sourceLabels: [entry.sourceLabel],
          def: entry.def,
          hash,
          compareHash: resolved ? computeTrustHash(resolved) : null,
        });
      }
    }
  }

  const candidates: DiscoveredMcpCandidate[] = [];
  for (const [name, byHash] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...byHash.values()].sort((a, b) => {
      const pa = TRANSPORT_PRIORITY[a.def.transport];
      const pb = TRANSPORT_PRIORITY[b.def.transport];
      if (pa !== pb) return pa - pb;
      return 0;
    });

    const installedIn: McpScope | null =
      name in opts.existingProject ? "project" : name in opts.existingGlobal ? "global" : null;
    const installedDef = installedIn === "project"
      ? opts.existingProject[name]
      : installedIn === "global"
        ? opts.existingGlobal[name]
        : undefined;
    const installedResolved = installedDef ? resolveDefForCompare(installedDef, opts.vault) : null;
    const installedCompareHash = installedResolved ? computeTrustHash(installedResolved) : null;

    let matchedVariantIndex: number | null = null;
    if (installedCompareHash) {
      const idx = sorted.findIndex((v) => v.compareHash !== null && v.compareHash === installedCompareHash);
      if (idx >= 0) matchedVariantIndex = idx;
    }

    const status: DiscoveredMcpCandidate["status"] =
      !installedIn ? "new" : matchedVariantIndex !== null ? "installed" : "changed";

    const primary = sorted[0]!;
    const defaultScope: McpScope = primary.sources.every((s) => s === "project") ? "project" : "global";

    candidates.push({
      name,
      status,
      installedIn,
      defaultScope,
      defaultVariantIndex: 0,
      matchedVariantIndex,
      variants: sorted.map((v) => {
        const safeDef = sanitizeMcpDefForView(v.def);
        return {
          sourceId: v.sourceId,
          sources: v.sources,
          sourceLabels: v.sourceLabels,
          transport: v.def.transport,
          target: safeDef.transport === "stdio" ? safeDef.command : safeDef.url,
          secretFieldCount: countSecretFields(v.def),
          def: safeDef,
        };
      }),
    });
  }

  return { scannedSources, candidates, skipped };
}

/**
 * Baca ulang satu entri spesifik dari allowlist `sourceId` di disk untuk proses import.
 * Tidak pernah menerima definisi atau secret dari body request UI.
 */
export async function readHostMcpEntryBySource(opts: {
  root: string;
  sourceId: HostSourceId;
  name: string;
  selfUrls?: string[];
  sources?: HostMcpSourceDef[];
}): Promise<McpServerDef> {
  const sources = opts.sources ?? HOST_MCP_SOURCES;
  const src = sources.find((s) => s.id === opts.sourceId);
  if (!src) {
    throw new ToolError("INVALID_ARGS", `sourceId tidak didukung: ${opts.sourceId}`);
  }
  const { entries, skipped } = await readSourceEntries(src, opts.root, opts.selfUrls ?? []);
  const match = entries.find((e) => e.name === opts.name);
  if (!match) {
    const reason = skipped.find((s) => s.name === opts.name)?.reason;
    throw new ToolError(
      "NOT_FOUND",
      reason
        ? `entri MCP '${opts.name}' dari '${opts.sourceId}' tidak dapat diimpor: ${reason}`
        : `entri MCP '${opts.name}' tidak ditemukan di sumber '${opts.sourceId}'`,
    );
  }
  return match.def;
}
