import { appendFile, mkdir, open, readdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import type { Ctx } from "../context.js";
import type { ProjectHost } from "./projectHost.js";
import type { Workplan } from "./workplan.js";
import { redactSecrets } from "../util/redact.js";
import { executionSucceeded } from "./activityLog.js";

export type AiMetricKind =
  | "tool"
  | "verify"
  | "approval"
  | "killswitch"
  | "checkpoint_restore"
  | "file_lock_conflict"
  | "job";

export type AnalyticsScope = "project" | "all";
export type AnalyticsRange = "session" | "24h" | "7d" | "30d" | "all";

export interface AiMetricEvent {
  ts: string;
  kind: AiMetricKind;
  projectId: string;
  projectName: string;
  agentId?: string;
  agentLabel?: string;
  tool?: string;
  externalServer?: string;
  ok?: boolean;
  durationMs?: number;
  inputBytes?: number;
  outputBytes?: number;
  error?: string;
  verifyLevel?: string;
  decision?: string;
  killSwitchOn?: boolean;
  detail?: string;
  executionStatus?: string;
  exitCode?: number | null;
  jobId?: string;
}

/** Tool yang hasilnya ditentukan proses, bukan sekadar pemanggilan tool tanpa error. */
const PROCESS_TOOLS = new Set(["run_command", "run_shell", "run_skill_script", "run_task", "verify_project"]);

export function extractProcessResult(tool: string, result: unknown): Pick<AiMetricEvent, "executionStatus" | "exitCode" | "jobId"> {
  if (!PROCESS_TOOLS.has(tool)) return {};
  try {
    const body = JSON.parse((result as any).content[0].text);
    if (tool === "verify_project") return { executionStatus: body.ok ? "done" : "failed", exitCode: body.ok ? 0 : 1 };
    return {
      ...(typeof body.status === "string" ? { executionStatus: body.status } : {}),
      ...(typeof body.exitCode === "number" ? { exitCode: body.exitCode } : {}),
      ...(typeof body.job_id === "string" ? { jobId: body.job_id } : {}),
    };
  } catch {
    return {};
  }
}

function outcomeOf(e: AiMetricEvent, jobExits: Map<string, number | null>): "ok" | "fail" | "unknown" {
  if (e.ok === false) return "fail";
  if (!PROCESS_TOOLS.has(e.tool ?? "")) return "ok";
  const key = `${e.projectId}:${e.jobId}`;
  if (e.jobId && jobExits.has(key)) return jobExits.get(key) === 0 ? "ok" : "fail";
  if (!e.executionStatus || e.executionStatus === "running") return "unknown";
  return executionSucceeded(e.executionStatus, e.exitCode) ? "ok" : "fail";
}

export interface AnalyticsQuery {
  scope?: AnalyticsScope;
  range?: AnalyticsRange;
  agentId?: string;
}

export interface AnalyticsTimelinePoint {
  bucket: string;
  label: string;
  calls: number;
  errors: number;
  outputBytes: number;
}

export interface AnalyticsAgentRow {
  agentId: string;
  alias: string;
  baseName: string;
  credentialType: string;
  revoked: boolean;
  calls: number;
  errors: number;
  successRate: number | null;
  avgDurationMs: number;
  inputBytes: number;
  outputBytes: number;
  estContextTokens: number;
  filesTouched: number;
  workplansTotal: number;
  workplansCompleted: number;
  workplansInterrupted: number;
  handoffCount: number;
  approvalsApproved: number;
  approvalsDenied: number;
  approvalsTimeout: number;
  projects: string[];
  lastSeenAt: string | null;
}

export interface AnalyticsToolRow {
  tool: string;
  isExternal: boolean;
  serverName?: string;
  calls: number;
  errors: number;
  errorRate: number | null;
  avgDurationMs: number;
  maxDurationMs: number;
  inputBytes: number;
  outputBytes: number;
  maxOutputBytes: number;
  avgOutputBytes: number;
  /** Perkiraan: dipanggil lagi oleh agent yang sama tepat setelah gagal (argumen tidak dibandingkan). */
  retriesAfterError: number;
  estContextTokens: number;
}

export interface AnalyticsPeriod {
  totalCalls: number;
  errorCalls: number;
  successRate: number | null;
  avgDurationMs: number;
  estContextTokens: number;
  verifyPassRate: number | null;
  truncated: boolean;
}

export interface AnalyticsReport {
  meta: {
    generatedAt: string;
    sessionStartedAt: string;
    scope: AnalyticsScope;
    range: AnalyticsRange;
    agentId: string | null;
    projectCount: number;
    projects: { id: string; name: string }[];
    readOnly: true;
    disclaimer: string;
    coverage: {
      eventCount: number;
      firstEventAt: string | null;
      lastEventAt: string | null;
      truncatedProjects: string[];
      unknownOutcome: number;
      timelinePoints: number;
    };
  };
  overview: {
    totalCalls: number;
    successCalls: number;
    errorCalls: number;
    successRate: number | null;
    avgDurationMs: number;
    p95DurationMs: number;
    totalInputBytes: number;
    totalOutputBytes: number;
    estContextTokens: number;
    activeAgents: number;
    totalAgentsSeen: number;
    workplansActive: number;
    workplansCompleted: number;
    workplansInterrupted: number;
    approvalsPending: number;
    approvalsApproved: number;
    approvalsDenied: number;
    approvalsTimeout: number;
    verifyTotal: number;
    verifyPassRate: number | null;
    timeline: AnalyticsTimelinePoint[];
    /** null untuk rentang tanpa pembanding (sesi/semua) atau bila periode sebelumnya kosong. */
    previous: AnalyticsPeriod | null;
  };
  agents: AnalyticsAgentRow[];
  tools: {
    summary: {
      distinctTools: number;
      internalCalls: number;
      externalCalls: number;
      mcpToolMode: string;
      totalInputBytes: number;
      totalOutputBytes: number;
      estContextTokens: number;
    };
    byTool: AnalyticsToolRow[];
    topErrors: { code: string; count: number; topTools: string[] }[];
  };
  workplans: {
    summary: {
      activeCount: number;
      completedCount: number;
      interruptedCount: number;
      pausedCount: number;
      abortedCount: number;
      completionRate: number | null;
      totalHandoffs: number;
      avgHandoffs: number;
      checkpointCount: number;
      checkpointRestores: number;
    };
    freezeReasons: { reason: string; count: number }[];
    blockedSteps: { projectName: string; workplanLabel: string; stepTitle: string; note?: string; agent: string }[];
    recent: {
      id: string;
      projectId: string;
      projectName: string;
      label: string;
      status: string;
      doneSteps: number;
      totalSteps: number;
      handoffCount: number;
      freezeReason?: string;
      touchedFiles: number;
      verifyOk: boolean | null;
      agent: string;
      updatedAt: string;
    }[];
  };
  quality: {
    verify: {
      total: number;
      passed: number;
      failed: number;
      passRate: number | null;
      byLevel: { level: string; total: number; passed: number; failed: number }[];
    };
    fileMutations: {
      write_file: number;
      str_replace: number;
      delete_path: number;
      move_path: number;
      write_binary_file: number;
      totalMutations: number;
      uniqueFilesTouched: number;
    };
    fileLocks: {
      activeCount: number;
      conflictEvents: number;
      activeLocks: { path: string; agentId: string; hasConflict: boolean; projectName: string }[];
    };
    recentDiagnostics: { projectName: string; file: string; line: number; message: string }[];
  };
  security: {
    approvals: {
      requested: number;
      approved: number;
      denied: number;
      timeout: number;
      pendingNow: number;
    };
    riskBlocks: {
      approvalDeniedCalls: number;
      deniedPathCalls: number;
      outsideRootCalls: number;
      killSwitchActivations: number;
      killSwitchActive: boolean;
    };
    shellUsage: {
      run_shell: number;
      run_command: number;
      run_task: number;
    };
    externalMcp: {
      serversConfigured: number;
      serversConnected: number;
      externalCalls: number;
      externalErrors: number;
      byServer: { server: string; calls: number; errors: number; outputBytes: number }[];
    };
    recentEvents: {
      ts: string;
      kind: string;
      projectName: string;
      agent: string;
      tool: string;
      outcome: string;
      detail?: string;
    }[];
  };
}

const MAX_MEM_EVENTS = 2000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TAIL_READ_BYTES = 2 * 1024 * 1024;
const MAX_PARSED_LINES = 12_000;
const PROCESS_STARTED_AT = new Date().toISOString();
const PROCESS_STARTED_MS = Date.now();

const EST_TOKEN_DIVISOR = 4;
const DISCLAIMER = "Estimasi konteks MCP dihitung dari ukuran payload wire (inputBytes + outputBytes ÷ 4), bukan billing token asli provider LLM.";

function clipDetail(s: unknown, max = 180): string | undefined {
  if (s === undefined || s === null) return undefined;
  const text = redactSecrets(String(s)).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) + "…" : text;
}

/** null = belum ada data; UI menampilkannya sebagai "–". */
function roundPct(num: number, den: number): number | null {
  if (!den) return null;
  return Math.round((num / den) * 1000) / 10;
}

function estimateTokens(bytes: number): number {
  return bytes > 0 ? Math.round(bytes / EST_TOKEN_DIVISOR) : 0;
}

function percentile95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Math.round(sorted[idx]!);
}

/** Baca tail file JSONL secara aman (dibatasi byte agar memori tidak meledak pada log lama). */
async function readJsonlTail(filePath: string, onCut: () => void, maxBytes = MAX_TAIL_READ_BYTES): Promise<any[]> {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size === 0) return [];
    let text: string;
    if (st.size <= maxBytes) {
      text = await readFile(filePath, "utf8");
    } else {
      onCut();
      const fh = await open(filePath, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        await fh.read(buf, 0, maxBytes, st.size - maxBytes);
        text = buf.toString("utf8");
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      } finally {
        await fh.close();
      }
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > MAX_PARSED_LINES + 1) onCut();
    const slice = lines.length > MAX_PARSED_LINES ? lines.slice(-MAX_PARSED_LINES) : lines;
    const out: any[] = [];
    for (const line of slice) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { out.push(JSON.parse(trimmed)); } catch { /* lewati baris korup */ }
    }
    return out;
  } catch {
    return [];
  }
}

function mapLegacyActivityToMetric(entry: any, projectId: string, projectName: string): AiMetricEvent | null {
  if (!entry || typeof entry.ts !== "string" || typeof entry.tool !== "string") return null;
  if (entry.tool === "verify.auto") {
    return {
      ts: entry.ts,
      kind: "verify",
      projectId: entry.projectId || projectId,
      projectName,
      agentId: entry.agentId,
      agentLabel: entry.agentLabel,
      tool: "verify.auto",
      verifyLevel: "auto",
      ok: Boolean(entry.ok),
      durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
      detail: clipDetail(entry.argsSummary),
    };
  }
  if (entry.tool === "file_lock_conflict") {
    return {
      ts: entry.ts,
      kind: "file_lock_conflict",
      projectId: entry.projectId || projectId,
      projectName,
      tool: entry.tool,
      ok: false,
      detail: clipDetail(entry.argsSummary),
    };
  }
  if (entry.source !== "mcp") return null;
  const approxInput = typeof entry.argsSummary === "string" ? Buffer.byteLength(entry.argsSummary, "utf8") : 0;
  return {
    ts: entry.ts,
    kind: "tool",
    projectId: entry.projectId || projectId,
    projectName,
    agentId: entry.agentId,
    agentLabel: entry.agentLabel,
    tool: entry.tool,
    // Bila ada status proses, ok di sini hanya berarti tool-nya tidak error; hasil proses dinilai outcomeOf.
    ok: entry.executionStatus ? !entry.error : Boolean(entry.ok),
    executionStatus: entry.executionStatus,
    exitCode: entry.exitCode,
    jobId: entry.jobId,
    durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
    inputBytes: approxInput,
    outputBytes: 0,
    error: typeof entry.error === "string" ? entry.error : undefined,
    detail: clipDetail(entry.command ?? entry.argsSummary),
  };
}

function dedupeKey(e: AiMetricEvent): string {
  return `${e.ts}|${e.kind}|${e.tool ?? ""}|${e.agentId ?? ""}|${e.decision ?? ""}|${e.durationMs ?? 0}`;
}

/**
 * Penyimpanan telemetri AI ringan per-project (<root>/.devbridge/ai-metrics.jsonl).
 * Tulis bersifat append-only best-effort dengan rotasi 5MB; baca bersifat read-only.
 */
export class AiMetricsStore {
  private entries: AiMetricEvent[] = [];
  private fileBytes = 0;
  private rotating = false;

  constructor(
    readonly root: string,
    readonly projectId: string,
    readonly projectName: string,
  ) {
    stat(this.filePath()).then((s) => { this.fileBytes = s.size; }).catch(() => {});
  }

  private filePath() {
    return path.join(this.root, ".devbridge", "ai-metrics.jsonl");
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

  private writeChain: Promise<void> = Promise.resolve();

  record(input: Omit<AiMetricEvent, "ts" | "projectId" | "projectName"> & { ts?: string }): AiMetricEvent {
    const event: AiMetricEvent = {
      ...input,
      ts: input.ts ?? new Date().toISOString(),
      projectId: this.projectId,
      projectName: this.projectName,
      ...(input.detail !== undefined ? { detail: clipDetail(input.detail) } : {}),
    };
    this.entries.push(event);
    if (this.entries.length > MAX_MEM_EVENTS) this.entries.splice(0, this.entries.length - MAX_MEM_EVENTS);

    const line = JSON.stringify(event) + "\n";
    const bytes = Buffer.byteLength(line, "utf8");
    const file = this.filePath();
    // Ditulis berurutan: urutan di disk menentukan urutan event bertimestamp sama.
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await this.rotateIfNeeded(bytes);
      await appendFile(file, line, "utf8");
      this.fileBytes += bytes;
    }).catch(() => {});
    return event;
  }

  async readEvents(sinceMs: number | null, coverage?: { truncated: boolean }): Promise<AiMetricEvent[]> {
    const fromDisk = await readProjectEventsFromDisk(this.root, this.projectId, this.projectName, sinceMs, coverage);
    const seen = new Set(fromDisk.map(dedupeKey));
    const merged = [...fromDisk];
    for (const e of this.entries) {
      if (sinceMs !== null && Date.parse(e.ts) < sinceMs) continue;
      const k = dedupeKey(e);
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(e);
      }
    }
    return merged.sort((a, b) => a.ts.localeCompare(b.ts));
  }
}

export async function readProjectEventsFromDisk(
  root: string,
  projectId: string,
  projectName: string,
  sinceMs: number | null,
  coverage?: { truncated: boolean },
): Promise<AiMetricEvent[]> {
  // Terpotong = ada data lama yang tidak dibaca DAN rentang yang diminta menjangkau ke sana.
  const readLog = async (file: string) => {
    let cut = await stat(`${file}.1`).then(() => true, () => false);
    const rows = await readJsonlTail(file, () => { cut = true; });
    if (coverage && cut && (sinceMs === null || !(Date.parse(rows[0]?.ts) <= sinceMs))) coverage.truncated = true;
    return rows;
  };
  const metricsPath = path.join(root, ".devbridge", "ai-metrics.jsonl");
  const rawMetrics = await readLog(metricsPath);
  const events: AiMetricEvent[] = [];
  for (const item of rawMetrics) {
    if (!item || typeof item.ts !== "string" || typeof item.kind !== "string") continue;
    const ms = Date.parse(item.ts);
    if (Number.isNaN(ms)) continue;
    if (sinceMs !== null && ms < sinceMs) continue;
    events.push({
      ...item,
      projectId: item.projectId || projectId,
      projectName: item.projectName || projectName,
    });
  }
  // Backfill dari activity.jsonl bila project lama belum punya ai-metrics.jsonl
  if (!events.some((e) => e.kind === "tool")) {
    const actPath = path.join(root, ".devbridge", "activity.jsonl");
    const rawAct = await readLog(actPath);
    for (const item of rawAct) {
      const mapped = mapLegacyActivityToMetric(item, projectId, projectName);
      if (!mapped) continue;
      const ms = Date.parse(mapped.ts);
      if (Number.isNaN(ms)) continue;
      if (sinceMs !== null && ms < sinceMs) continue;
      events.push(mapped);
    }
  }
  return events.sort((a, b) => a.ts.localeCompare(b.ts));
}

async function readWorkplansFromDisk(root: string): Promise<{ actives: Workplan[]; history: Workplan[] }> {
  const dir = path.join(root, ".devbridge", "workplan");
  const actives: Workplan[] = [];
  let history: Workplan[] = [];
  try {
    const rawActive = JSON.parse(await readFile(path.join(dir, "active.json"), "utf8"));
    if (rawActive && typeof rawActive === "object") {
      if (Array.isArray(rawActive.actives)) actives.push(...rawActive.actives);
      else if (rawActive.actives && typeof rawActive.actives === "object") actives.push(...(Object.values(rawActive.actives) as Workplan[]));
      else if (typeof rawActive.id === "string") actives.push(rawActive as Workplan);
    }
  } catch { /* belum ada */ }
  try {
    const rawHist = JSON.parse(await readFile(path.join(dir, "history.json"), "utf8"));
    if (Array.isArray(rawHist?.entries)) history = rawHist.entries;
  } catch { /* belum ada */ }
  return { actives, history };
}

async function countCheckpointsOnDisk(root: string): Promise<number> {
  try {
    const names = await readdir(path.join(root, ".devbridge", "backups"));
    return names.filter((n) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(n)).length;
  } catch {
    return 0;
  }
}

function rangeCutoff(range: AnalyticsRange): number | null {
  const now = Date.now();
  switch (range) {
    case "session": return PROCESS_STARTED_MS;
    case "24h": return now - 24 * 3600_000;
    case "7d": return now - 7 * 24 * 3600_000;
    case "30d": return now - 30 * 24 * 3600_000;
    case "all": return null;
  }
}

function bucketFor(ts: string, hourly: boolean): { key: string; label: string } {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return { key: "unknown", label: "?" };
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hourly) {
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
    return { key, label: `${pad(d.getHours())}:00` };
  }
  const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { key, label: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}` };
}

export async function buildAnalyticsReport(
  ctx: Ctx,
  host: ProjectHost | undefined,
  query: AnalyticsQuery = {},
): Promise<AnalyticsReport> {
  const scope: AnalyticsScope = query.scope === "all" && host ? "all" : "project";
  const range: AnalyticsRange = ["session", "24h", "7d", "30d", "all"].includes(String(query.range))
    ? (query.range as AnalyticsRange)
    : "7d";
  const agentFilter = query.agentId && query.agentId.trim() ? query.agentId.trim() : null;
  const sinceMs = rangeCutoff(range);

  // Kumpulkan daftar project target (tanpa memaksa memuat runtime untuk project pasif).
  const targets: { id: string; name: string; root: string; runtime: Ctx | null }[] =
    scope === "all" && host
      ? host.runtimeEntries().map(({ entry, runtime }) => ({
          id: entry.id,
          name: runtime?.projectName ?? entry.name,
          root: runtime?.root ?? entry.root,
          runtime,
        }))
      : [{ id: ctx.projectId, name: ctx.projectName, root: ctx.root, runtime: ctx }];

  // Ambil events, workplans, checkpoints, locks, pending approvals per project secara paralel.
  const allEvents: AiMetricEvent[] = [];
  const allActiveWorkplans: Workplan[] = [];
  const allHistoryWorkplans: Workplan[] = [];
  let checkpointCount = 0;
  let approvalsPending = 0;
  let killSwitchActive = false;
  let mcpServersConfigured = 0;
  let mcpServersConnected = 0;
  const activeLocks: { path: string; agentId: string; hasConflict: boolean; projectName: string }[] = [];
  const recentDiagnostics: { projectName: string; file: string; line: number; message: string }[] = [];

  const truncatedProjects: string[] = [];
  const prevSinceMs = sinceMs !== null && range !== "session" ? sinceMs - (Date.now() - sinceMs) : null;
  const wideEvents: AiMetricEvent[] = [];
  const prevCoverage = { truncated: false };
  await Promise.all(targets.map(async (t) => {
    const cov = { truncated: false };
    const events = t.runtime
      ? await t.runtime.analytics.readEvents(sinceMs, cov)
      : await readProjectEventsFromDisk(t.root, t.id, t.name, sinceMs, cov);
    allEvents.push(...events);
    if (cov.truncated) truncatedProjects.push(t.name);
    if (prevSinceMs !== null) {
      wideEvents.push(...(t.runtime
        ? await t.runtime.analytics.readEvents(prevSinceMs, prevCoverage)
        : await readProjectEventsFromDisk(t.root, t.id, t.name, prevSinceMs, prevCoverage)));
    }

    if (t.runtime) {
      const wpSnap = t.runtime.workplans.snapshot();
      allActiveWorkplans.push(...wpSnap.actives);
      allHistoryWorkplans.push(...wpSnap.history);
      checkpointCount += (await t.runtime.checkpoints.list().catch(() => [])).length;
      const pending = t.runtime.policy.listPending();
      approvalsPending += agentFilter
        ? pending.filter((p) => p.requesterPrincipal === agentFilter).length
        : pending.length;
      if (t.runtime.policy.killSwitch) killSwitchActive = true;
      const mcpSnaps = t.runtime.mcpBridge.listSnapshots();
      mcpServersConfigured += mcpSnaps.length;
      mcpServersConnected += mcpSnaps.filter((s) => s.status === "connected").length;
      for (const lock of t.runtime.fileLocks.list()) {
        if (agentFilter && lock.agentId !== agentFilter) continue;
        activeLocks.push({
          path: lock.path,
          agentId: lock.agentId,
          hasConflict: !!lock.externalConflict,
          projectName: t.name,
        });
      }
      for (const diag of t.runtime.tasks.lastDiagnostics.slice(0, 10)) {
        recentDiagnostics.push({ projectName: t.name, file: diag.file, line: diag.line, message: diag.message });
      }
    } else {
      const wpDisk = await readWorkplansFromDisk(t.root);
      allActiveWorkplans.push(...wpDisk.actives);
      allHistoryWorkplans.push(...wpDisk.history);
      checkpointCount += await countCheckpointsOnDisk(t.root);
    }
  }));

  // Filter berdasarkan agentId jika diminta
  const events = agentFilter
    ? allEvents.filter((e) => e.agentId === agentFilter)
    : allEvents;

  const wpMatchesAgent = (w: Workplan) =>
    !agentFilter || w.assignedAgent === agentFilter || w.lastAgent === agentFilter || w.createdByAgent === agentFilter;
  const wpInRange = (w: Workplan) =>
    sinceMs === null || Date.parse(w.updatedAt || w.createdAt) >= sinceMs;

  const activeWorkplans = allActiveWorkplans.filter(wpMatchesAgent);
  const historyWorkplans = allHistoryWorkplans.filter((w) => wpMatchesAgent(w) && wpInRange(w));
  const combinedWorkplans = [...activeWorkplans, ...historyWorkplans];

  // Profil agent global untuk alias & metadata
  const agentProfiles = new Map(ctx.agents.list({ includeRevoked: true }).map((a) => [a.id, a]));
  const aliasOf = (id?: string, fallback?: string) => {
    if (!id) return fallback || "unknown";
    const p = agentProfiles.get(id);
    return p?.customAlias || p?.autoAlias || p?.label || fallback || id;
  };

  // --- Agregasi tool, overview, agent, error, verify, security ---
  const toolEvents = events.filter((e) => e.kind === "tool");
  const verifyEvents = events.filter((e) => e.kind === "verify");
  const approvalEvents = events.filter((e) => e.kind === "approval");
  const killEvents = events.filter((e) => e.kind === "killswitch");
  const restoreEvents = events.filter((e) => e.kind === "checkpoint_restore");
  const lockConflictEvents = events.filter((e) => e.kind === "file_lock_conflict");

  const jobExits = new Map([...wideEvents, ...allEvents].filter((e) => e.kind === "job").map((e) => [`${e.projectId}:${e.jobId}`, e.exitCode ?? null]));
  let successCalls = 0;
  let errorCalls = 0;
  let unknownCalls = 0;
  let totalDuration = 0;
  const durations: number[] = [];
  let totalInputBytes = 0;
  let totalOutputBytes = 0;
  let internalCalls = 0;
  let externalCalls = 0;
  let externalErrors = 0;

  const hourly = range === "session" || range === "24h";
  const timelineMap = new Map<string, AnalyticsTimelinePoint>();

  type ToolAgg = {
    tool: string; isExternal: boolean; serverName?: string;
    calls: number; errors: number; unknown: number; totalDur: number; maxDur: number;
    inputBytes: number; outputBytes: number; maxOutputBytes: number;
  };
  const toolMap = new Map<string, ToolAgg>();
  const extServerMap = new Map<string, { server: string; calls: number; errors: number; outputBytes: number }>();
  const errorCodeMap = new Map<string, { count: number; tools: Map<string, number> }>();

  type AgentAgg = {
    calls: number; errors: number; unknown: number; totalDur: number;
    inputBytes: number; outputBytes: number;
    approvalsApproved: number; approvalsDenied: number; approvalsTimeout: number;
    projects: Set<string>; filesTouched: Set<string>;
    workplansTotal: number; workplansCompleted: number; workplansInterrupted: number; handoffCount: number;
    lastSeenAt: string | null;
  };
  const agentMap = new Map<string, AgentAgg>();
  const ensureAgent = (id: string): AgentAgg => {
    let a = agentMap.get(id);
    if (!a) {
      a = {
        calls: 0, errors: 0, unknown: 0, totalDur: 0, inputBytes: 0, outputBytes: 0,
        approvalsApproved: 0, approvalsDenied: 0, approvalsTimeout: 0,
        projects: new Set(), filesTouched: new Set(),
        workplansTotal: 0, workplansCompleted: 0, workplansInterrupted: 0, handoffCount: 0,
        lastSeenAt: agentProfiles.get(id)?.lastSeenAt ?? null,
      };
      agentMap.set(id, a);
    }
    return a;
  };

  // Pastikan profil agent terdaftar ikut tampil (kecuali bila difilter ke agent lain)
  for (const p of agentProfiles.values()) {
    if (agentFilter && p.id !== agentFilter) continue;
    ensureAgent(p.id);
  }

  const fileMutations = { write_file: 0, str_replace: 0, delete_path: 0, move_path: 0, write_binary_file: 0 };
  const shellUsage = { run_shell: 0, run_command: 0, run_task: 0 };
  let approvalDeniedCalls = 0;
  let deniedPathCalls = 0;
  let outsideRootCalls = 0;

  for (const e of toolEvents) {
    const tool = e.tool || "unknown";
    const outcome = outcomeOf(e, jobExits);
    const ok = outcome !== "fail";
    const dur = Math.max(0, Number(e.durationMs ?? 0));
    const inB = Math.max(0, Number(e.inputBytes ?? 0));
    const outB = Math.max(0, Number(e.outputBytes ?? 0));

    if (outcome === "ok") successCalls++; else if (outcome === "fail") errorCalls++; else unknownCalls++;
    totalDuration += dur;
    durations.push(dur);
    totalInputBytes += inB;
    totalOutputBytes += outB;

    const isExternal = Boolean(e.externalServer) || tool.startsWith("ext__");
    const serverName = e.externalServer || (tool.startsWith("ext__") ? tool.split("__")[1] : undefined);
    if (isExternal) {
      externalCalls++;
      if (!ok) externalErrors++;
      if (serverName) {
        const sv = extServerMap.get(serverName) ?? { server: serverName, calls: 0, errors: 0, outputBytes: 0 };
        sv.calls++;
        if (!ok) sv.errors++;
        sv.outputBytes += outB;
        extServerMap.set(serverName, sv);
      }
    } else {
      internalCalls++;
    }

    const bk = bucketFor(e.ts, hourly);
    const tp = timelineMap.get(bk.key) ?? { bucket: bk.key, label: bk.label, calls: 0, errors: 0, outputBytes: 0 };
    tp.calls++;
    if (!ok) tp.errors++;
    tp.outputBytes += outB;
    timelineMap.set(bk.key, tp);

    const ta = toolMap.get(tool) ?? {
      tool, isExternal, serverName,
      calls: 0, errors: 0, unknown: 0, totalDur: 0, maxDur: 0, inputBytes: 0, outputBytes: 0, maxOutputBytes: 0,
    };
    ta.calls++;
    if (!ok) ta.errors++;
    if (outcome === "unknown") ta.unknown++;
    ta.totalDur += dur;
    ta.maxDur = Math.max(ta.maxDur, dur);
    ta.inputBytes += inB;
    ta.outputBytes += outB;
    ta.maxOutputBytes = Math.max(ta.maxOutputBytes, outB);
    toolMap.set(tool, ta);

    const aid = e.agentId || "static:shared";
    const aa = ensureAgent(aid);
    aa.calls++;
    if (!ok) aa.errors++;
    if (outcome === "unknown") aa.unknown++;
    aa.totalDur += dur;
    aa.inputBytes += inB;
    aa.outputBytes += outB;
    if (e.projectName) aa.projects.add(e.projectName);
    if (!aa.lastSeenAt || e.ts > aa.lastSeenAt) aa.lastSeenAt = e.ts;

    if (!ok) {
      const code = e.error || (PROCESS_TOOLS.has(tool) ? "PROCESS_FAILED" : "UNKNOWN_ERROR");
      const ec = errorCodeMap.get(code) ?? { count: 0, tools: new Map() };
      ec.count++;
      ec.tools.set(tool, (ec.tools.get(tool) ?? 0) + 1);
      errorCodeMap.set(code, ec);
      if (code === "APPROVAL_DENIED") approvalDeniedCalls++;
      if (code === "DENIED_PATH") deniedPathCalls++;
      if (code === "OUTSIDE_ROOT") outsideRootCalls++;
    }

    if (tool in fileMutations) fileMutations[tool as keyof typeof fileMutations]++;
    if (tool in shellUsage) shellUsage[tool as keyof typeof shellUsage]++;
  }

  // Periode sebelumnya dengan panjang yang sama, dinilai dengan aturan yang sama.
  const before = wideEvents.filter((e) => Date.parse(e.ts) < sinceMs! && (!agentFilter || e.agentId === agentFilter));
  const beforeTools = before.filter((e) => e.kind === "tool");
  const beforeVerify = before.filter((e) => e.kind === "verify");
  const beforeOutcomes = beforeTools.map((e) => outcomeOf(e, jobExits));
  const beforeFail = beforeOutcomes.filter((o) => o === "fail").length;
  const beforeOk = beforeOutcomes.filter((o) => o === "ok").length;
  const sum = (pick: (e: AiMetricEvent) => unknown) => beforeTools.reduce((n, e) => n + Math.max(0, Number(pick(e) ?? 0)), 0);
  const previous: AnalyticsPeriod | null = before.some((e) => e.kind === "tool" || e.kind === "verify")
    ? {
        totalCalls: beforeTools.length,
        errorCalls: beforeFail,
        successRate: roundPct(beforeOk, beforeOk + beforeFail),
        avgDurationMs: beforeTools.length ? Math.round(sum((e) => e.durationMs) / beforeTools.length) : 0,
        estContextTokens: estimateTokens(sum((e) => e.inputBytes) + sum((e) => e.outputBytes)),
        verifyPassRate: roundPct(beforeVerify.filter((e) => e.ok).length, beforeVerify.length),
        truncated: prevCoverage.truncated,
      }
    : null;

  // Pengulangan setelah gagal, per agent per project. Polling get_task_output tidak memutus urutan.
  const retries = new Map<string, number>();
  const lastFailed = new Map<string, string | null>();
  for (const e of [...toolEvents].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const tool = e.tool || "unknown";
    if (tool === "get_task_output") continue;
    const key = `${e.projectId}:${e.agentId || "static:shared"}`;
    if (lastFailed.get(key) === tool) retries.set(tool, (retries.get(tool) ?? 0) + 1);
    lastFailed.set(key, outcomeOf(e, jobExits) === "fail" ? tool : null);
  }

  // Approvals aggregation
  let approvalsApproved = 0;
  let approvalsDenied = 0;
  let approvalsTimeout = 0;
  for (const e of approvalEvents) {
    const dec = String(e.decision ?? "");
    const aid = e.agentId || "static:shared";
    const aa = ensureAgent(aid);
    if (dec === "approve" || dec === "approved") { approvalsApproved++; aa.approvalsApproved++; }
    else if (dec === "deny" || dec === "denied") { approvalsDenied++; aa.approvalsDenied++; }
    else if (dec === "timeout") { approvalsTimeout++; aa.approvalsTimeout++; }
  }

  // Verify aggregation
  let verifyPassed = 0;
  let verifyFailed = 0;
  const verifyLevelMap = new Map<string, { level: string; total: number; passed: number; failed: number }>();
  for (const e of verifyEvents) {
    const lvl = e.verifyLevel || "quick";
    const ok = Boolean(e.ok);
    if (ok) verifyPassed++; else verifyFailed++;
    const rec = verifyLevelMap.get(lvl) ?? { level: lvl, total: 0, passed: 0, failed: 0 };
    rec.total++;
    if (ok) rec.passed++; else rec.failed++;
    verifyLevelMap.set(lvl, rec);
  }

  // Workplan aggregation
  let wpCompleted = 0;
  let wpInterrupted = 0;
  let wpPaused = 0;
  let wpAborted = 0;
  let totalHandoffs = 0;
  const freezeReasonMap = new Map<string, number>();
  const blockedSteps: AnalyticsReport["workplans"]["blockedSteps"] = [];
  const allUniqueTouched = new Set<string>();

  for (const w of combinedWorkplans) {
    if (w.status === "completed") wpCompleted++;
    else if (w.status === "interrupted") wpInterrupted++;
    else if (w.status === "paused") wpPaused++;
    else if (w.status === "aborted") wpAborted++;
    totalHandoffs += Number(w.handoffCount ?? 0);
    if (w.freezeReason) freezeReasonMap.set(w.freezeReason, (freezeReasonMap.get(w.freezeReason) ?? 0) + 1);
    const owner = w.assignedAgent || w.lastAgent || w.createdByAgent || "static:shared";
    const aa = ensureAgent(owner);
    aa.workplansTotal++;
    if (w.status === "completed") aa.workplansCompleted++;
    if (w.status === "interrupted") aa.workplansInterrupted++;
    aa.handoffCount += Number(w.handoffCount ?? 0);
    if (w.projectName) aa.projects.add(w.projectName);
    for (const f of w.touchedFiles ?? []) {
      allUniqueTouched.add(`${w.projectId}:${f}`);
      aa.filesTouched.add(`${w.projectId}:${f}`);
    }
    for (const s of w.steps ?? []) {
      if (s.status === "blocked") {
        blockedSteps.push({
          projectName: w.projectName,
          workplanLabel: w.label,
          stepTitle: s.title,
          note: s.note,
          agent: aliasOf(owner),
        });
      }
    }
  }

  // Build sorted agent rows
  const nowMs = Date.now();
  let activeAgents = 0;
  const agentRows: AnalyticsAgentRow[] = [...agentMap.entries()]
    .map(([id, a]) => {
      const p = agentProfiles.get(id);
      const isActive = Boolean(!p?.revoked && a.lastSeenAt && nowMs - Date.parse(a.lastSeenAt) < 5 * 60_000);
      if (isActive) activeAgents++;
      return {
        agentId: id,
        alias: aliasOf(id),
        baseName: p?.baseName ?? "Agent",
        credentialType: p?.credentialType ?? (id === "static:shared" ? "static" : id.startsWith("oauth:") ? "oauth" : "unknown"),
        revoked: Boolean(p?.revoked),
        calls: a.calls,
        errors: a.errors,
        successRate: roundPct(a.calls - a.errors - a.unknown, a.calls - a.unknown),
        avgDurationMs: a.calls ? Math.round(a.totalDur / a.calls) : 0,
        inputBytes: a.inputBytes,
        outputBytes: a.outputBytes,
        estContextTokens: estimateTokens(a.inputBytes + a.outputBytes),
        filesTouched: a.filesTouched.size,
        workplansTotal: a.workplansTotal,
        workplansCompleted: a.workplansCompleted,
        workplansInterrupted: a.workplansInterrupted,
        handoffCount: a.handoffCount,
        approvalsApproved: a.approvalsApproved,
        approvalsDenied: a.approvalsDenied,
        approvalsTimeout: a.approvalsTimeout,
        projects: [...a.projects].sort(),
        lastSeenAt: a.lastSeenAt,
      };
    })
    .filter((row) => row.calls > 0 || row.workplansTotal > 0 || !row.revoked)
    .sort((a, b) => b.calls - a.calls || (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? ""));

  const byTool: AnalyticsToolRow[] = [...toolMap.values()]
    .map((t) => ({
      tool: t.tool,
      isExternal: t.isExternal,
      serverName: t.serverName,
      calls: t.calls,
      errors: t.errors,
      errorRate: roundPct(t.errors, t.calls - t.unknown),
      avgDurationMs: t.calls ? Math.round(t.totalDur / t.calls) : 0,
      maxDurationMs: Math.round(t.maxDur),
      inputBytes: t.inputBytes,
      outputBytes: t.outputBytes,
      maxOutputBytes: t.maxOutputBytes,
      avgOutputBytes: t.calls ? Math.round(t.outputBytes / t.calls) : 0,
      retriesAfterError: retries.get(t.tool) ?? 0,
      estContextTokens: estimateTokens(t.inputBytes + t.outputBytes),
    }))
    .sort((a, b) => b.calls - a.calls || b.outputBytes - a.outputBytes);

  const topErrors = [...errorCodeMap.entries()]
    .map(([code, rec]) => ({
      code,
      count: rec.count,
      topTools: [...rec.tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const recentWorkplans = combinedWorkplans
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
    .slice(0, 15)
    .map((w) => ({
      id: w.id,
      projectId: w.projectId,
      projectName: w.projectName,
      label: w.label,
      status: w.status,
      doneSteps: (w.steps ?? []).filter((s) => s.status === "done" || s.status === "skipped").length,
      totalSteps: (w.steps ?? []).length,
      handoffCount: Number(w.handoffCount ?? 0),
      freezeReason: w.freezeReason,
      touchedFiles: (w.touchedFiles ?? []).length,
      verifyOk: w.lastVerify ? w.lastVerify.ok : null,
      agent: aliasOf(w.assignedAgent || w.lastAgent || w.createdByAgent),
      updatedAt: w.updatedAt,
    }));

  // Security recent events (approvals, killswitch, denied/risky tool calls)
  const securityRecent: AnalyticsReport["security"]["recentEvents"] = [];
  for (const e of events) {
    if (e.kind === "approval") {
      securityRecent.push({
        ts: e.ts,
        kind: "approval",
        projectName: e.projectName,
        agent: aliasOf(e.agentId, e.agentLabel),
        tool: e.tool || "-",
        outcome: e.decision || "resolved",
        detail: e.detail,
      });
    } else if (e.kind === "killswitch") {
      securityRecent.push({
        ts: e.ts,
        kind: "killswitch",
        projectName: e.projectName,
        agent: "owner",
        tool: "killswitch",
        outcome: e.killSwitchOn ? "ON" : "OFF",
      });
    } else if (e.kind === "tool" && e.ok === false && ["APPROVAL_DENIED", "APPROVAL_TIMEOUT", "DENIED_PATH", "OUTSIDE_ROOT"].includes(String(e.error))) {
      securityRecent.push({
        ts: e.ts,
        kind: "blocked",
        projectName: e.projectName,
        agent: aliasOf(e.agentId, e.agentLabel),
        tool: e.tool || "-",
        outcome: String(e.error),
        detail: e.detail,
      });
    }
  }
  securityRecent.sort((a, b) => b.ts.localeCompare(a.ts));

  const totalCalls = toolEvents.length;
  const verifyTotal = verifyEvents.length;
  // Semua workplan yang tidak sedang berjalan; yang terhenti/dijeda belum selesai, jadi ikut jadi pembagi.
  const settledWp = wpCompleted + wpAborted + wpInterrupted + wpPaused;
  const totalMutations = fileMutations.write_file + fileMutations.str_replace + fileMutations.delete_path + fileMutations.move_path + fileMutations.write_binary_file;

  return {
    meta: {
      generatedAt: new Date().toISOString(),
      sessionStartedAt: PROCESS_STARTED_AT,
      scope,
      range,
      agentId: agentFilter,
      projectCount: targets.length,
      projects: targets.map((t) => ({ id: t.id, name: t.name })),
      readOnly: true,
      disclaimer: DISCLAIMER,
      coverage: {
        eventCount: events.filter((e) => e.kind !== "job").length,
        firstEventAt: events.reduce<string | null>((m, e) => (!m || e.ts < m ? e.ts : m), null),
        lastEventAt: events.reduce<string | null>((m, e) => (!m || e.ts > m ? e.ts : m), null),
        truncatedProjects,
        unknownOutcome: unknownCalls,
        timelinePoints: timelineMap.size,
      },
    },
    overview: {
      totalCalls,
      successCalls,
      errorCalls,
      successRate: roundPct(successCalls, successCalls + errorCalls),
      avgDurationMs: totalCalls ? Math.round(totalDuration / totalCalls) : 0,
      p95DurationMs: percentile95(durations),
      totalInputBytes,
      totalOutputBytes,
      estContextTokens: estimateTokens(totalInputBytes + totalOutputBytes),
      activeAgents,
      totalAgentsSeen: agentRows.length,
      workplansActive: activeWorkplans.length,
      workplansCompleted: wpCompleted,
      workplansInterrupted: wpInterrupted,
      approvalsPending,
      approvalsApproved,
      approvalsDenied,
      approvalsTimeout,
      verifyTotal,
      verifyPassRate: roundPct(verifyPassed, verifyTotal),
      timeline: [...timelineMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)).slice(-30),
      previous,
    },
    agents: agentRows,
    tools: {
      summary: {
        distinctTools: byTool.length,
        internalCalls,
        externalCalls,
        mcpToolMode: ctx.config.mcpToolMode ?? "balanced",
        totalInputBytes,
        totalOutputBytes,
        estContextTokens: estimateTokens(totalInputBytes + totalOutputBytes),
      },
      byTool: byTool.slice(0, 60),
      topErrors,
    },
    workplans: {
      summary: {
        activeCount: activeWorkplans.length,
        completedCount: wpCompleted,
        interruptedCount: wpInterrupted,
        pausedCount: wpPaused,
        abortedCount: wpAborted,
        completionRate: roundPct(wpCompleted, settledWp),
        totalHandoffs,
        avgHandoffs: combinedWorkplans.length ? Math.round((totalHandoffs / combinedWorkplans.length) * 100) / 100 : 0,
        checkpointCount,
        checkpointRestores: restoreEvents.length,
      },
      freezeReasons: [...freezeReasonMap.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      blockedSteps: blockedSteps.slice(0, 20),
      recent: recentWorkplans,
    },
    quality: {
      verify: {
        total: verifyTotal,
        passed: verifyPassed,
        failed: verifyFailed,
        passRate: roundPct(verifyPassed, verifyTotal),
        byLevel: [...verifyLevelMap.values()].sort((a, b) => b.total - a.total),
      },
      fileMutations: {
        ...fileMutations,
        totalMutations,
        uniqueFilesTouched: allUniqueTouched.size,
      },
      fileLocks: {
        activeCount: activeLocks.length,
        conflictEvents: lockConflictEvents.length,
        activeLocks: activeLocks.slice(0, 20),
      },
      recentDiagnostics: recentDiagnostics.slice(0, 20),
    },
    security: {
      approvals: {
        requested: approvalsApproved + approvalsDenied + approvalsTimeout + approvalsPending,
        approved: approvalsApproved,
        denied: approvalsDenied,
        timeout: approvalsTimeout,
        pendingNow: approvalsPending,
      },
      riskBlocks: {
        approvalDeniedCalls,
        deniedPathCalls,
        outsideRootCalls,
        killSwitchActivations: killEvents.filter((k) => k.killSwitchOn).length,
        killSwitchActive,
      },
      shellUsage,
      externalMcp: {
        serversConfigured: mcpServersConfigured,
        serversConnected: mcpServersConnected,
        externalCalls,
        externalErrors,
        byServer: [...extServerMap.values()].sort((a, b) => b.calls - a.calls),
      },
      recentEvents: securityRecent.slice(0, 30),
    },
  };
}

/** Escape satu sel CSV + cegah formula injection (=, +, -, @ di awal sel). */
function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(",");
}

/** Format laporan Analytics menjadi CSV siap unduh (read-only). */
export function analyticsToCsv(report: AnalyticsReport): string {
  const lines: string[] = [];
  lines.push(csvRow(["SECTION", "KEY_OR_ID", "NAME", "CALLS_OR_TOTAL", "ERRORS_OR_FAILED", "RATE_PCT", "AVG_MS", "INPUT_BYTES", "OUTPUT_BYTES", "EST_CONTEXT_TOKENS", "EXTRA"]));

  // Overview KPIs
  const o = report.overview;
  lines.push(csvRow(["overview", "meta", `${report.meta.scope}/${report.meta.range}`, o.totalCalls, o.errorCalls, o.successRate, o.avgDurationMs, o.totalInputBytes, o.totalOutputBytes, o.estContextTokens, `p95=${o.p95DurationMs}ms;projects=${report.meta.projectCount}`]));
  lines.push(csvRow(["overview", "verify", "Verifikasi", o.verifyTotal, report.quality.verify.failed, o.verifyPassRate, "", "", "", "", ""]));
  lines.push(csvRow(["overview", "approvals", "Persetujuan", o.approvalsApproved + o.approvalsDenied + o.approvalsTimeout + o.approvalsPending, o.approvalsDenied + o.approvalsTimeout, "", "", "", "", "", `approved=${o.approvalsApproved};denied=${o.approvalsDenied};timeout=${o.approvalsTimeout};pending=${o.approvalsPending}`]));

  const p = o.previous;
  if (p) lines.push(csvRow(["previous", "meta", "Periode sebelumnya", p.totalCalls, p.errorCalls, p.successRate, p.avgDurationMs, "", "", p.estContextTokens, `verifyPassRate=${p.verifyPassRate ?? "-"};truncated=${p.truncated}`]));
  const c = report.meta.coverage;
  lines.push(csvRow(["coverage", "data", "Cakupan data", c.eventCount, "", "", "", "", "", "", `first=${c.firstEventAt ?? "-"};last=${c.lastEventAt ?? "-"};truncated=${c.truncatedProjects.join("|") || "-"};unknownOutcome=${c.unknownOutcome}`]));

  // Agents
  for (const a of report.agents) {
    lines.push(csvRow(["agent", a.agentId, a.alias, a.calls, a.errors, a.successRate, a.avgDurationMs, a.inputBytes, a.outputBytes, a.estContextTokens, `wpDone=${a.workplansCompleted}/${a.workplansTotal};handoffs=${a.handoffCount};files=${a.filesTouched};projects=${a.projects.join("|")}`]));
  }

  // Tools
  for (const t of report.tools.byTool) {
    lines.push(csvRow(["tool", t.tool, t.isExternal ? `ext:${t.serverName ?? ""}` : "internal", t.calls, t.errors, t.errorRate, t.avgDurationMs, t.inputBytes, t.outputBytes, t.estContextTokens, `maxMs=${t.maxDurationMs};maxOut=${t.maxOutputBytes};avgOut=${t.avgOutputBytes};retriesAfterErrorEst=${t.retriesAfterError}`]));
  }

  // Workplans
  for (const w of report.workplans.recent) {
    lines.push(csvRow(["workplan", w.id, w.label, w.totalSteps, "", "", "", "", "", "", `project=${w.projectName};status=${w.status};done=${w.doneSteps}/${w.totalSteps};handoffs=${w.handoffCount};agent=${w.agent}`]));
  }

  return lines.join("\r\n") + "\r\n";
}
