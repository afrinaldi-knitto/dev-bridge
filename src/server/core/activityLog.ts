import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../util/redact.js";
import type { EventBus } from "../util/eventBus.js";

export interface ActivityEntry {
  ts: string;
  source: "mcp" | "ui" | "system";
  /** Principal agent pemilik aktivitas (isolasi per agent); system/ui boleh kosong. */
  agentId?: string;
  agentLabel?: string;
  projectId?: string;
  tool: string;
  argsSummary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  /** Status aktual proses/job/verifikasi; berbeda dari keberhasilan pemanggilan tool. */
  executionStatus?: string;
  exitCode?: number | null;
  jobId?: string;
  command?: string;
  evidenceSummary?: string;
}

/** Exit code nol saja belum cukup: proses harus benar-benar selesai dengan status done. */
export function executionSucceeded(status: unknown, exitCode: unknown): boolean {
  return status === "done" && exitCode === 0;
}

const MAX = 1000;
/** Ukuran maksimum satu file activity.jsonl sebelum dirotasi ke activity.jsonl.1 (satu generasi). */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export class ActivityLog {
  private entries: ActivityEntry[] = [];
  private fileBytes = 0;
  private rotating = false;
  constructor(
    private root: string,
    private bus?: EventBus,
  ) {
    // Ukuran awal best-effort agar rotasi bekerja lintas restart server.
    stat(this.filePath())
      .then((s) => { this.fileBytes = s.size; })
      .catch(() => {});
  }

  private filePath() {
    return path.join(this.root, ".devbridge", "activity.jsonl");
  }

  private async rotateIfNeeded(nextBytes: number) {
    if (this.rotating || this.fileBytes + nextBytes <= MAX_FILE_BYTES) return;
    this.rotating = true;
    try {
      const file = this.filePath();
      await rename(file, `${file}.1`).catch(() => {});
      this.fileBytes = 0;
    } finally {
      this.rotating = false;
    }
  }

  record(e: Omit<ActivityEntry, "ts">) {
    const entry: ActivityEntry = {
      ...e,
      ts: new Date().toISOString(),
      argsSummary: redactSecrets(e.argsSummary).slice(0, 200),
      ...(e.command !== undefined ? { command: redactSecrets(e.command).slice(0, 500) } : {}),
      ...(e.evidenceSummary !== undefined ? { evidenceSummary: redactSecrets(e.evidenceSummary).slice(0, 1000) } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
    this.bus?.emitEvent({ type: "activity", entry });
    // Tulis JSONL (best-effort, tidak memblokir jalur utama) dengan rotasi ukuran.
    const line = JSON.stringify(entry) + "\n";
    const bytes = Buffer.byteLength(line, "utf8");
    const file = this.filePath();
    void (async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await this.rotateIfNeeded(bytes);
      await appendFile(file, line, "utf8");
      this.fileBytes += bytes;
    })().catch(() => {});
    return entry;
  }

  list(limit = 100, opts: { agentId?: string } = {}): ActivityEntry[] {
    const cap = Math.max(1, Math.min(limit, MAX));
    const all = opts.agentId ? this.entries.filter((e) => e.agentId === opts.agentId) : this.entries;
    return all.slice(-cap).map((e) => ({ ...e }));
  }
}
