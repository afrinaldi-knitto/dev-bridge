import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EventBus } from "../util/eventBus.js";
import { redactSecrets } from "../util/redact.js";

export interface AgentIdentity {
  id: string;
  label: string;
  /** Petunjuk nama model dari initialize/DCR/token (untuk auto alias). */
  baseHint?: string;
  alias?: string;
  baseName?: string;
  projectId?: string;
  projectAccess?: "assigned" | "not_assigned" | "selection_required" | "legacy";
}

export interface AgentHistoryItem {
  at: string;
  tool: string;
  summary: string;
  ok: boolean;
}

export interface AgentRecord extends AgentIdentity {
  firstSeenAt: string;
  lastSeenAt: string;
  phase: string;
  statusLabel: string;
  currentActivity: string;
  currentWorkplanId?: string;
  history: AgentHistoryItem[];
  // Profil & akses (global, lintas project)
  baseName: string;
  autoAlias: string;
  customAlias?: string | null;
  credentialType: "oauth" | "token" | "static" | "unknown";
  projectIds: string[];
  activeProjectId?: string;
  /** Assignment pernah disimpan eksplisit pemilik; false = warisan implicit project default. */
  assignmentsExplicit?: boolean;
  revoked?: boolean;
  revokedAt?: string;
  tokenName?: string;
  tokenCreatedAt?: string;
  baseSource?: string;
}

const DEFAULT_AGENT: AgentIdentity = { id: "static:shared", label: "Shared static bearer" };
const MAX_HISTORY = 50;
const MAX_PROFILES = 1000;

function cleanText(value: unknown, max: number): string {
  return redactSecrets(String(value ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function stripAliasNumber(name: string): string {
  return name.replace(/\s+#\d+\s*$/, "").trim();
}

function baseKeyOf(base: string): string {
  return cleanText(base, 80).toLowerCase().replace(/\s+/g, " ");
}

function credentialTypeOf(id: string): AgentRecord["credentialType"] {
  if (id.startsWith("oauth:")) return "oauth";
  if (id.startsWith("token:")) return "token";
  if (id === "static:shared") return "static";
  return "unknown";
}

function deriveBase(identity: AgentIdentity): { base: string; source: AgentRecord["credentialType"] | "hint" | "label" | "fallback" | "token-name" } {
  const hint = cleanText((identity as any).baseHint ?? "", 80);
  if (hint) return { base: stripAliasNumber(hint), source: "hint" };
  const label = cleanText(identity.label ?? "", 120);
  if (label && label !== identity.id && !label.startsWith("OAuth client") && label !== "Shared static bearer") {
    return { base: stripAliasNumber(label), source: "label" };
  }
  if (identity.id === "static:shared") return { base: "Shared bearer", source: "fallback" };
  if (identity.id.startsWith("oauth:")) return { base: "OAuth agent", source: "fallback" };
  if (identity.id.startsWith("token:")) return { base: "Named agent", source: "fallback" };
  return { base: "Agent", source: "fallback" };
}

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

/**
 * Registry agent GLOBAL (satu store untuk semua project): profil, auto alias
 * ("Kimi #1", "Kimi #2", …), assignment project, named token, dan status.
 * Konstruktor lama `new AgentRegistry(dir, bus)` tetap berarti file legacy
 * `<dir>/.devbridge/agents.json`; produksi memakai file global eksplisit.
 */
export class AgentRegistry {
  private readonly scope = new AsyncLocalStorage<AgentIdentity>();
  private readonly records = new Map<string, AgentRecord & { tokenHash?: string }>();
  private counters = new Map<string, number>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly file: string;

  constructor(
    readonly root: string,
    private readonly bus?: EventBus,
    opts: { file?: string } = {},
  ) {
    this.file = opts.file ?? (root.endsWith(".json") ? root : path.join(root, ".devbridge", "agents.json"));
    this.loadSync();
  }

  private loadSync() {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw?.agents)) return;
      const countersRaw = raw.counters && typeof raw.counters === "object" ? raw.counters : {};
      for (const [k, v] of Object.entries(countersRaw)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) this.counters.set(String(k), Math.floor(v));
      }
      const now = new Date().toISOString();
      for (const item of raw.agents) {
        if (!item || typeof item.id !== "string" || !item.id) continue;
        const id = cleanText(item.id, 100);
        const label = cleanText(item.label || item.id, 120);
        const baseName = cleanText(item.baseName || stripAliasNumber(label) || "Agent", 80);
        const rec: AgentRecord & { tokenHash?: string } = {
          id,
          label,
          firstSeenAt: typeof item.firstSeenAt === "string" ? item.firstSeenAt : now,
          lastSeenAt: typeof item.lastSeenAt === "string" ? item.lastSeenAt : now,
          phase: typeof item.phase === "string" ? item.phase : "idle",
          statusLabel: cleanText(item.statusLabel || "Idle", 200),
          currentActivity: cleanText(item.currentActivity || "", 200),
          currentWorkplanId: typeof item.currentWorkplanId === "string" ? item.currentWorkplanId : undefined,
          history: Array.isArray(item.history) ? item.history.slice(-MAX_HISTORY) : [],
          baseName,
          autoAlias: cleanText(item.autoAlias || label, 120) || `${baseName} #1`,
          customAlias: typeof item.customAlias === "string" && item.customAlias.trim() ? cleanText(item.customAlias, 40) : null,
          credentialType: (item.credentialType as any) || credentialTypeOf(id),
          projectIds: Array.isArray(item.projectIds) ? item.projectIds.filter((x: any) => typeof x === "string").slice(0, 200) : [],
          activeProjectId: typeof item.activeProjectId === "string" ? item.activeProjectId : undefined,
          assignmentsExplicit: item.assignmentsExplicit === true,
          revoked: item.revoked === true,
          revokedAt: typeof item.revokedAt === "string" ? item.revokedAt : undefined,
          tokenName: typeof item.tokenName === "string" ? cleanText(item.tokenName, 80) : undefined,
          tokenCreatedAt: typeof item.tokenCreatedAt === "string" ? item.tokenCreatedAt : undefined,
          baseSource: typeof item.baseSource === "string" ? item.baseSource : undefined,
          ...(typeof item.tokenHash === "string" && item.tokenHash ? { tokenHash: item.tokenHash } : {}),
        };
        rec.label = rec.customAlias || rec.autoAlias;
        this.records.set(id, rec);
        // Pulihkan counter dari alias bernomor agar nomor tidak dipakai ulang.
        const m = rec.autoAlias.match(/\s+#(\d+)\s*$/);
        const key = baseKeyOf(baseName);
        if (m) this.counters.set(key, Math.max(this.counters.get(key) ?? 0, Number(m[1])));
        else this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
      }
    } catch {
      // State rusak tidak boleh menggagalkan startup; status baru dimulai kosong.
    }
  }

  private displayOf(rec: AgentRecord): string {
    return cleanText(rec.customAlias || rec.autoAlias || rec.label || rec.id, 120) || rec.id;
  }

  private allocateAlias(base: string): string {
    const key = baseKeyOf(base);
    const seq = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, seq);
    return `${base} #${seq}`;
  }

  private ensureRecord(identity: AgentIdentity): AgentRecord & { tokenHash?: string } {
    const id = cleanText(identity.id, 100) || DEFAULT_AGENT.id;
    const existing = this.records.get(id);
    const derived = deriveBase({ ...identity, id });
    if (existing) {
      // Upgrade nama dasar sekali bila profil awal hanya fallback ("OAuth agent").
      const existingSource = existing.baseSource as string | undefined;
      if (existingSource === "fallback" && derived.source !== "fallback" && baseKeyOf(derived.base) !== baseKeyOf(existing.baseName)) {
        existing.baseName = derived.base;
        existing.autoAlias = this.allocateAlias(derived.base);
        existing.baseSource = derived.source;
        existing.label = this.displayOf(existing);
        this.scheduleFlush();
      }
      return existing;
    }
    const autoAlias = this.allocateAlias(derived.base);
    const rec: AgentRecord & { tokenHash?: string } = {
      id,
      label: autoAlias,
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      phase: "working",
      statusLabel: "Connected",
      currentActivity: "Terhubung ke DevBridge",
      history: [],
      baseName: derived.base,
      autoAlias,
      customAlias: null,
      credentialType: credentialTypeOf(id),
      projectIds: [],
      assignmentsExplicit: false,
    };
    rec.baseSource = derived.source;
    this.records.set(id, rec);
    while (this.records.size > MAX_PROFILES) {
      const oldest = [...this.records.values()]
        .filter((r) => r.id !== "static:shared")
        .sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt))[0];
      if (!oldest) break;
      this.records.delete(oldest.id);
    }
    this.scheduleFlush();
    return rec;
  }

  /** Pastikan profil ada (dipakai UI/host sebelum request pertama agent). */
  ensureProfile(identity: AgentIdentity): AgentRecord {
    return this.publicClone(this.ensureRecord(identity));
  }

  current(): AgentIdentity {
    return this.scope.getStore() ?? DEFAULT_AGENT;
  }

  private emitUpdated() {
    this.bus?.emitEvent({ type: "agents.updated", agents: this.list() });
  }

  async withAgent<T>(identity: AgentIdentity, fn: () => Promise<T> | T): Promise<T> {
    const id = cleanText(identity.id, 100) || DEFAULT_AGENT.id;
    const rec = this.touch({ ...identity, id });
    const scoped: AgentIdentity = {
      id: rec.id,
      label: this.displayOf(rec),
      alias: this.displayOf(rec),
      baseName: rec.baseName,
      ...(identity.projectId ? { projectId: identity.projectId } : {}),
      ...(identity.projectAccess ? { projectAccess: identity.projectAccess } : {}),
    };
    return this.scope.run(scoped, fn);
  }

  touch(identity = this.current()): AgentRecord {
    const rec = this.ensureRecord(identity);
    rec.lastSeenAt = new Date().toISOString();
    rec.label = this.displayOf(rec);
    this.scheduleFlush();
    return this.publicClone(rec);
  }

  /** Clone publik tanpa tokenHash (tidak pernah bocor ke model/UI list). */
  private publicClone(rec: AgentRecord & { tokenHash?: string }): AgentRecord {
    const { tokenHash: _omit, ...rest } = rec as any;
    const clone = structuredClone(rest) as AgentRecord;
    clone.label = this.displayOf(clone);
    clone.projectIds = [...(clone.projectIds ?? [])];
    return clone;
  }

  getProfile(id: string): AgentRecord | null {
    const rec = this.records.get(cleanText(id, 100));
    return rec ? this.publicClone(rec) : null;
  }

  isRevoked(id: string): boolean {
    return this.records.get(cleanText(id, 100))?.revoked === true;
  }

  setStatus(label: string, phase: string) {
    const identity = this.current();
    this.touch(identity);
    const record = this.records.get(identity.id)!;
    record.phase = cleanText(phase || "working", 32);
    record.statusLabel = cleanText(label || "Idle", 200);
    record.currentActivity = record.statusLabel;
    record.lastSeenAt = new Date().toISOString();
    this.push(record, "set_agent_status", record.statusLabel, true);
    this.emitUpdated();
    return this.publicClone(record);
  }

  recordTool(tool: string, summary: string, ok: boolean) {
    const identity = this.current();
    this.touch(identity);
    const record = this.records.get(identity.id)!;
    record.currentActivity = cleanText(summary || tool, 200);
    record.lastSeenAt = new Date().toISOString();
    if (record.phase === "idle" || record.phase === "done" || record.phase === "blocked") record.phase = "working";
    record.statusLabel = record.currentActivity;
    this.push(record, tool, record.currentActivity, ok);
    this.emitUpdated();
  }

  setWorkplan(taskId: string | undefined) {
    this.setWorkplanFor(this.current().id, taskId);
  }

  setWorkplanFor(agentId: string, taskId: string | undefined, label = agentId) {
    const identity = { id: cleanText(agentId, 100), label: cleanText(label, 120) || agentId };
    const rec = this.ensureRecord(identity);
    rec.currentWorkplanId = taskId;
    rec.lastSeenAt = new Date().toISOString();
    this.scheduleFlush();
  }

  private push(record: AgentRecord, tool: string, summary: string, ok: boolean) {
    record.history.push({ at: new Date().toISOString(), tool: cleanText(tool, 80), summary: cleanText(summary, 200), ok });
    if (record.history.length > MAX_HISTORY) record.history.splice(0, record.history.length - MAX_HISTORY);
    this.scheduleFlush();
  }

  list(opts: { includeRevoked?: boolean } = {}): AgentRecord[] {
    return [...this.records.values()]
      .filter((r) => opts.includeRevoked || !r.revoked)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((r) => this.publicClone(r));
  }

  // ---------- alias / assignment / token / revoke (jalur UI pemilik) ----------

  setCustomAlias(id: string, alias: string | null): boolean {
    const rec = this.records.get(cleanText(id, 100));
    if (!rec) return false;
    const clean = alias ? cleanText(alias, 40) : "";
    rec.customAlias = clean || null;
    rec.label = this.displayOf(rec);
    this.flushSync();
    this.emitUpdated();
    return true;
  }

  assignProjects(id: string, projectIds: string[], activeProjectId?: string): boolean {
    const rec = this.ensureRecord({ id: cleanText(id, 100), label: cleanText(id, 100) });
    rec.projectIds = [...new Set(projectIds.map((x) => cleanText(x, 64)).filter(Boolean))].slice(0, 200);
    rec.assignmentsExplicit = true;
    rec.activeProjectId = rec.projectIds.includes(activeProjectId ?? "")
      ? activeProjectId
      : rec.projectIds.find((p) => p === rec.activeProjectId) ?? rec.projectIds[0];
    this.flushSync();
    this.emitUpdated();
    return true;
  }

  setActiveProject(id: string, projectId: string): boolean {
    const rec = this.records.get(cleanText(id, 100));
    if (!rec || !rec.projectIds.includes(projectId)) return false;
    rec.activeProjectId = projectId;
    this.flushSync();
    this.emitUpdated();
    return true;
  }

  removeProjectFromAssignments(projectId: string): void {
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.projectIds.includes(projectId)) {
        rec.projectIds = rec.projectIds.filter((p) => p !== projectId);
        if (rec.activeProjectId === projectId) rec.activeProjectId = rec.projectIds[0];
        changed = true;
      }
    }
    if (changed) {
      this.flushSync();
      this.emitUpdated();
    }
  }

  issueNamedToken(name: string): { principalId: string; alias: string; token: string } {
    const base = cleanText(name || "Agent", 80) || "Agent";
    const principalId = `token:${randomUUID().slice(0, 12)}`;
    const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
    const autoAlias = this.allocateAlias(base);
    const now = new Date().toISOString();
    const rec: AgentRecord & { tokenHash?: string } = {
      id: principalId,
      label: autoAlias,
      firstSeenAt: now,
      lastSeenAt: now,
      phase: "idle",
      statusLabel: "Token diterbitkan",
      currentActivity: "",
      history: [],
      baseName: base,
      autoAlias,
      customAlias: null,
      credentialType: "token",
      projectIds: [],
      assignmentsExplicit: false,
      tokenName: base,
      tokenCreatedAt: now,
      tokenHash: hashToken(token),
    };
    rec.baseSource = "token-name";
    this.records.set(principalId, rec);
    this.flushSync();
    this.emitUpdated();
    return { principalId, alias: autoAlias, token };
  }

  findByToken(plaintext: string): AgentRecord | null {
    if (!plaintext) return null;
    const wanted = Buffer.from(hashToken(plaintext));
    for (const rec of this.records.values()) {
      if (!rec.tokenHash || rec.revoked) continue;
      const have = Buffer.from(rec.tokenHash);
      if (have.length === wanted.length && timingSafeEqual(have, wanted)) return this.publicClone(rec);
    }
    return null;
  }

  /** Cabut akses: profil ditombstone (tersembunyi dari list default), token/assignment dibersihkan. */
  revoke(id: string): boolean {
    const key = cleanText(id, 100);
    if (key === "static:shared") return false;
    const rec = this.records.get(key);
    if (!rec) return false;
    rec.revoked = true;
    rec.revokedAt = new Date().toISOString();
    rec.tokenHash = undefined;
    rec.projectIds = [];
    rec.activeProjectId = undefined;
    rec.phase = "idle";
    rec.statusLabel = "Access revoked";
    rec.currentWorkplanId = undefined;
    this.flushSync();
    this.emitUpdated();
    return true;
  }

  /** Hapus profil sepenuhnya (pembersihan stale oleh pemilik). */
  removeProfile(id: string): boolean {
    const key = cleanText(id, 100);
    if (key === "static:shared") return false;
    if (!this.records.delete(key)) return false;
    this.flushSync();
    this.emitUpdated();
    return true;
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try { this.flushSync(); } catch { /* best-effort */ }
    }, 250);
    this.flushTimer.unref?.();
  }

  private flushSync() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const snapshot = [...this.records.values()].map((r) => {
      return structuredClone(r);
    });
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, counters: Object.fromEntries(this.counters), agents: snapshot }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* cleanup best-effort */ }
      throw error;
    }
  }

  async flush(): Promise<void> {
    this.flushSync();
  }

  dispose() {
    try { this.flushSync(); } catch { /* abaikan */ }
  }
}
