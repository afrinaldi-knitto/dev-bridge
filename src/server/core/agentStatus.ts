import type { AgentStatusSnapshot, EventBus } from "../util/eventBus.js";

interface AgentStatusState {
  context: AgentStatusSnapshot["context"];
  activity: AgentStatusSnapshot["activity"];
  history: AgentStatusSnapshot["history"];
  updatedAt: string | null;
}

const LEGACY_KEY = "static:shared";

function emptyState(): AgentStatusState {
  return { context: null, activity: null, history: [], updatedAt: null };
}

/**
 * Status "hidup" TERISOLASI per agent: context, activity terakhir, dan history
 * masing-masing agent disimpan terpisah. Snapshot tanpa agentId tetap
 * mengembalikan agent yang paling baru beraktivitas (perilaku lama untuk UI).
 */
export class AgentStatusService {
  private states = new Map<string, AgentStatusState>();

  constructor(private bus: EventBus) {}

  private stateFor(agentId?: string): AgentStatusState {
    const key = agentId && agentId.trim() ? agentId : LEGACY_KEY;
    let s = this.states.get(key);
    if (!s) {
      s = emptyState();
      this.states.set(key, s);
    }
    return s;
  }

  private clone(s: AgentStatusState): AgentStatusSnapshot {
    return {
      context: s.context ? { ...s.context } : null,
      activity: s.activity ? { ...s.activity } : null,
      history: s.history.map((h) => ({ ...h })),
      updatedAt: s.updatedAt,
    };
  }

  /** Snapshot satu agent; tanpa agentId = yang paling baru aktif (legacy). */
  snapshot(agentId?: string): AgentStatusSnapshot {
    if (agentId) return this.clone(this.stateFor(agentId));
    let latest: AgentStatusState | null = null;
    for (const s of this.states.values()) {
      if (!latest || (s.updatedAt ?? "") > (latest.updatedAt ?? "")) latest = s;
    }
    return this.clone(latest ?? emptyState());
  }

  snapshotFor(agentId: string): AgentStatusSnapshot {
    return this.snapshot(agentId);
  }

  snapshotsAll(): Record<string, AgentStatusSnapshot> {
    const out: Record<string, AgentStatusSnapshot> = {};
    for (const [k, s] of this.states) out[k] = this.clone(s);
    return out;
  }

  private push(agentId: string, label: string, kind: "context" | "activity", source: string) {
    const s = this.stateFor(agentId);
    const at = new Date().toISOString();
    s.updatedAt = at;
    const last = s.history[s.history.length - 1];
    if (!(last && last.label === label && Date.now() - Date.parse(last.at) < 2000)) {
      s.history.push({ at, label, kind, source });
      if (s.history.length > 50) s.history.splice(0, s.history.length - 50);
    }
    this.bus.emitEvent({ type: "agent.status", status: this.clone(s), agentId });
  }

  /** Konteks eksplisit dari agent (tool set_agent_status). label kosong = bersihkan konteks agent itu. */
  setContext(label: string, phase: string, source: string, agentId?: string) {
    const key = agentId && agentId.trim() ? agentId : LEGACY_KEY;
    const s = this.stateFor(key);
    if (!label.trim()) {
      s.context = null;
      this.push(key, "Konteks selesai", "activity", source);
      return this.clone(s);
    }
    s.context = { label: label.trim(), phase: phase || "working", source, at: new Date().toISOString() };
    this.push(key, `${phaseLabel(phase)}: ${label.trim()}`, "context", source);
    return this.clone(s);
  }

  setActivity(label: string, tool: string | undefined, source: string, opts: { history?: boolean; agentId?: string } = {}) {
    const key = opts.agentId && opts.agentId.trim() ? opts.agentId : LEGACY_KEY;
    const s = this.stateFor(key);
    s.activity = { label, tool, source, at: new Date().toISOString() };
    if (opts.history === false) {
      s.updatedAt = s.activity.at;
      this.bus.emitEvent({ type: "agent.status", status: this.clone(s), agentId: key });
    } else {
      this.push(key, label, "activity", source);
    }
    return this.clone(s);
  }
}

export function phaseLabel(phase: string): string {
  switch (phase) {
    case "editing": return "Mengedit";
    case "creating": return "Membuat";
    case "rendering": return "Merender";
    case "testing": return "Menguji";
    case "reading": return "Mempelajari";
    case "uploading": return "Mengunggah aset";
    case "done": return "Selesai";
    case "blocked": return "Terhambat";
    default: return "Mengerjakan";
  }
}
