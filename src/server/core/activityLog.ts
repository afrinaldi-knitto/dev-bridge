import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../util/redact.js";
import type { EventBus } from "../util/eventBus.js";

export interface ActivityEntry {
  ts: string;
  source: "mcp" | "ui" | "system";
  tool: string;
  argsSummary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

const MAX = 1000;

export class ActivityLog {
  private entries: ActivityEntry[] = [];
  constructor(
    private root: string,
    private bus?: EventBus,
  ) {}

  record(e: Omit<ActivityEntry, "ts">) {
    const entry: ActivityEntry = { ...e, ts: new Date().toISOString(), argsSummary: redactSecrets(e.argsSummary).slice(0, 200) };
    this.entries.push(entry);
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
    this.bus?.emitEvent({ type: "activity", entry });
    // Tulis JSONL (best-effort, tidak memblokir jalur utama)
    const file = path.join(this.root, ".devbridge", "activity.jsonl");
    mkdir(path.dirname(file), { recursive: true })
      .then(() => appendFile(file, JSON.stringify(entry) + "\n", "utf8"))
      .catch(() => {});
    return entry;
  }

  list(limit = 100): ActivityEntry[] {
    return this.entries.slice(-Math.max(1, Math.min(limit, MAX)));
  }
}
