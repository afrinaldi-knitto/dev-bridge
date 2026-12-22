import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EventBus } from "../util/eventBus.js";
import { redactSecrets } from "../util/redact.js";

export interface AgentIdentity {
  id: string;
  label: string;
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
}

const DEFAULT_AGENT: AgentIdentity = { id: "static:shared", label: "Shared static bearer" };
const MAX_AGENTS = 50;
const MAX_HISTORY = 50;

function cleanText(value: unknown, max: number): string {
  return redactSecrets(String(value ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

/**
 * Principal MCP per-request. OAuth client ID menjadi identitas stabil; static bearer
 * bersama sengaja dipetakan ke satu principal karena token itu tidak membedakan klien.
 */
export class AgentRegistry {
  private readonly scope = new AsyncLocalStorage<AgentIdentity>();
  private readonly records = new Map<string, AgentRecord>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly file: string;

  constructor(readonly root: string, private readonly bus?: EventBus) {
    this.file = path.join(root, ".devbridge", "agents.json");
    this.loadSync();
  }

  private loadSync() {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw?.agents)) return;
      for (const item of raw.agents.slice(-MAX_AGENTS)) {
        if (!item || typeof item.id !== "string" || !item.id) continue;
        const now = new Date().toISOString();
        this.records.set(item.id, {
          id: cleanText(item.id, 100),
          label: cleanText(item.label || item.id, 120),
          firstSeenAt: typeof item.firstSeenAt === "string" ? item.firstSeenAt : now,
          lastSeenAt: typeof item.lastSeenAt === "string" ? item.lastSeenAt : now,
          phase: "idle",
          statusLabel: "Idle",
          currentActivity: "",
          currentWorkplanId: typeof item.currentWorkplanId === "string" ? item.currentWorkplanId : undefined,
          history: Array.isArray(item.history) ? item.history.slice(-MAX_HISTORY) : [],
        });
      }
    } catch {
      // State rusak tidak boleh menggagalkan startup; status baru dimulai kosong.
    }
  }

  current(): AgentIdentity {
    return this.scope.getStore() ?? DEFAULT_AGENT;
  }

  private emitUpdated() {
    this.bus?.emitEvent({ type: "agents.updated", agents: this.list() });
  }

  async withAgent<T>(identity: AgentIdentity, fn: () => Promise<T> | T): Promise<T> {
    const id = cleanText(identity.id, 100) || DEFAULT_AGENT.id;
    const normalized = { id, label: cleanText(identity.label || id, 120) || id };
    this.touch(normalized);
    return this.scope.run(normalized, fn);
  }

  touch(identity = this.current()) {
    const now = new Date().toISOString();
    const existing = this.records.get(identity.id);
    if (existing) {
      existing.label = identity.label || existing.label;
      existing.lastSeenAt = now;
    } else {
      this.records.set(identity.id, {
        ...identity,
        firstSeenAt: now,
        lastSeenAt: now,
        phase: "working",
        statusLabel: "Connected",
        currentActivity: "Terhubung ke DevBridge",
        history: [],
      });
      while (this.records.size > MAX_AGENTS) {
        const oldest = [...this.records.values()].sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt))[0];
        if (!oldest) break;
        this.records.delete(oldest.id);
      }
    }
    this.scheduleFlush();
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
    return structuredClone(record);
  }

  recordTool(tool: string, summary: string, ok: boolean) {
    const identity = this.current();
    this.touch(identity);
    const record = this.records.get(identity.id)!;
    record.currentActivity = cleanText(summary || tool, 200);
    record.lastSeenAt = new Date().toISOString();
    if (record.phase === "idle" || record.phase === "done" || record.phase === "blocked") record.phase = "working";
    this.push(record, tool, record.currentActivity, ok);
    this.emitUpdated();
  }

  setWorkplan(taskId: string | undefined) {
    this.setWorkplanFor(this.current().id, taskId);
  }

  setWorkplanFor(agentId: string, taskId: string | undefined, label = agentId) {
    const identity = { id: cleanText(agentId, 100), label: cleanText(label, 120) || agentId };
    this.touch(identity);
    const record = this.records.get(identity.id)!;
    record.currentWorkplanId = taskId;
    record.lastSeenAt = new Date().toISOString();
    this.scheduleFlush();
    this.emitUpdated();
  }

  private push(record: AgentRecord, tool: string, summary: string, ok: boolean) {
    record.history.push({ at: new Date().toISOString(), tool: cleanText(tool, 80), summary: cleanText(summary, 200), ok });
    if (record.history.length > MAX_HISTORY) record.history.splice(0, record.history.length - MAX_HISTORY);
    this.scheduleFlush();
  }

  list() {
    return [...this.records.values()]
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((record) => structuredClone(record));
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch(() => {});
    }, 250);
    this.flushTimer.unref?.();
  }

  private flushSync() {
    const snapshot = this.list();
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, agents: snapshot }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* cleanup best-effort */ }
      throw error;
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushSync();
  }

  dispose() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.flushSync();
  }
}
