import type { AgentStatusSnapshot, EventBus } from "../util/eventBus.js";

/**
 * Status agent yang "hidup" untuk panel Tasks UI:
 * - context: label eksplisit agent ("Membuat fitur A", "Merender intro") yang
 *   TETAP tampil selama agent bekerja — di-set lewat tool set_agent_status.
 * - activity: aktivitas terakhir yang diturunkan OTOMATIS server dari setiap
 *   tool call ("Mengedit src/a.ts", "Menjalankan tugas typecheck", …).
 * - history: 50 entri terakhir untuk feed panel Tasks (bukan hanya activity log).
 */
export class AgentStatusService {
  private context: AgentStatusSnapshot["context"] = null;
  private activity: AgentStatusSnapshot["activity"] = null;
  private history: AgentStatusSnapshot["history"] = [];
  private updatedAt: string | null = null;

  constructor(private bus: EventBus) {}

  snapshot(): AgentStatusSnapshot {
    return {
      context: this.context,
      activity: this.activity,
      history: [...this.history],
      updatedAt: this.updatedAt,
    };
  }

  private push(label: string, kind: "context" | "activity", source: string) {
    const at = new Date().toISOString();
    this.updatedAt = at;
    const last = this.history[this.history.length - 1];
    // Deduplikasi baris berurutan yang sama (mis. watcher meniru edit agent).
    if (!(last && last.label === label && Date.now() - Date.parse(last.at) < 2000)) {
      this.history.push({ at, label, kind, source });
      if (this.history.length > 50) this.history.splice(0, this.history.length - 50);
    }
    this.bus.emitEvent({ type: "agent.status", status: this.snapshot() });
  }

  /** Konteks eksplisit dari agent (tool set_agent_status). label kosong = bersihkan konteks. */
  setContext(label: string, phase: string, source: string) {
    if (!label.trim()) {
      this.context = null;
      this.push(`Konteks selesai`, "activity", source);
      return this.snapshot();
    }
    this.context = { label: label.trim(), phase: phase || "working", source, at: new Date().toISOString() };
    this.push(`${phaseLabel(phase)}: ${label.trim()}`, "context", source);
    return this.snapshot();
  }

  setActivity(label: string, tool: string | undefined, source: string, opts: { history?: boolean } = {}) {
    this.activity = { label, tool, source, at: new Date().toISOString() };
    if (opts.history === false) {
      this.updatedAt = this.activity.at;
      this.bus.emitEvent({ type: "agent.status", status: this.snapshot() });
    } else {
      this.push(label, "activity", source);
    }
    return this.snapshot();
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
