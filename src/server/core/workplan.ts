import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomicWrite.js";
import { appendHandoff } from "./handoff.js";
import { ToolError } from "./pathGuard.js";
import type { EventBus } from "../util/eventBus.js";
import { redactSecrets } from "../util/redact.js";

export type WorkplanStatus = "in_progress" | "paused" | "interrupted" | "completed" | "aborted";
export type StepStatus = "pending" | "in_progress" | "done" | "blocked" | "skipped";
export type FreezeReason = "idle_timeout" | "server_shutdown" | "project_switch" | "agent_paused";

export interface WorkplanStep {
  id: string;
  title: string;
  status: StepStatus;
  note?: string;
  /** Step ID yang wajib berstatus done sebelum langkah ini dapat dijalankan. */
  dependsOn?: string[];
  /** Principal agent yang mengklaim langkah in_progress. */
  assignedAgent?: string;
  touchedFiles: string[];
  milestoneCheckpointId?: string | null;
  updatedAt: string;
}

export interface WorkplanTimelineItem {
  at: string;
  tool: string;
  summary: string;
  ok: boolean;
}

export interface Workplan {
  id: string;
  projectId: string;
  projectName: string;
  root: string;
  label: string;
  goal: string;
  status: WorkplanStatus;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  handoffCount: number;
  lastAgent?: string;
  /** Pembuat dan penerima assignment dipisahkan agar ownership tidak hilang saat handoff. */
  createdByAgent?: string;
  assignedAgent?: string;
  assignmentHistory?: { at: string; fromAgent: string; toAgent: string; note?: string }[];
  freezeReason?: FreezeReason;

  // Rencana & memori kerja
  steps: WorkplanStep[];
  decisions: string[];
  nextAction?: string;

  // Titik pulih & baseline
  gitHeadAtStart: string | null;
  changedAtStart: string[];
  baselineCheckpointId: string | null;
  lastGreenMilestoneId: string | null;
  freezeCheckpointId?: string | null;

  // Fakta otomatis server-side
  touchedFiles: string[];
  lastCommand?: { cmd: string; exitCode: number | null; status: string; at: string };
  lastVerify?: { level: string; ok: boolean; at: string; summary: string };
  lastDiagnostics: { file: string; line: number; message: string }[];
  recentTimeline: WorkplanTimelineItem[];
  freezeDiffStat?: string | null;
  guidance?: string;
}

export interface WorkplanStoreConfig {
  idleFreezeMinutes?: number;
  autoBackupOnActiveTask?: boolean;
  maxHistory?: number;
}

export interface WorkplanSnapshot {
  projectId: string;
  projectName: string;
  root: string;
  /** Workplan agent yang diminta (atau satu-satunya workplan aktif untuk kompatibilitas lama). */
  active: Workplan | null;
  /** Semua workplan aktif terisolasi per agent. */
  actives: Workplan[];
  history: Workplan[];
}

export interface WorkplanStepInput {
  id?: string;
  title?: string;
  status?: StepStatus;
  note?: string;
  dependsOn?: string[];
}

export interface WorkplanLiveFacts {
  changesSummary?: string;
  gitDiffStat?: string | null;
  autoVerify?: { status: string; ok: boolean | null; updatedAt: string | null };
  diagnostics?: { file: string; line: number; message: string }[];
}

const MAX_DECISIONS = 20;
const MAX_TIMELINE = 20;
const MAX_DIAGNOSTICS = 20;
const MAX_NOTE_CHARS = 300;
const MAX_SUMMARY_CHARS = 160;
const MAX_HANDOFF_PACKET_CHARS = 5000;

export function projectIdOf(root: string): string {
  const norm = path.normalize(root).split(path.sep).join("/");
  const key = process.platform === "win32" ? norm.toLowerCase() : norm;
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

function clip(s: string, max: number): string {
  const cleaned = redactSecrets(String(s ?? "")).trim();
  return cleaned.length > max ? cleaned.slice(0, max) + "…" : cleaned;
}

function isAuthenticatedAgentId(id: string): boolean {
  return id === "static:shared" || id.startsWith("oauth:");
}

function normalizeStepsInput(input?: (string | WorkplanStepInput)[]): WorkplanStep[] {
  if (!input?.length) return [];
  const now = new Date().toISOString();
  return input
    .map((item, idx): WorkplanStep | null => {
      if (typeof item === "string") {
        const title = clip(item, 200);
        if (!title) return null;
        return { id: `s${idx + 1}`, title, status: idx === 0 ? "in_progress" : "pending", touchedFiles: [], updatedAt: now };
      }
      const title = clip(item.title ?? "", 200);
      if (!title) return null;
      const id = item.id && /^[A-Za-z0-9_-]{1,32}$/.test(item.id) ? item.id : `s${idx + 1}`;
      const dependsOn = [...new Set((item.dependsOn ?? []).filter((dep) => typeof dep === "string" && dep.trim()))];
      return {
        id,
        title,
        status: item.status ?? (idx === 0 && dependsOn.length === 0 ? "in_progress" : "pending"),
        note: item.note ? clip(item.note, MAX_NOTE_CHARS) : undefined,
        dependsOn,
        touchedFiles: [],
        updatedAt: now,
      };
    })
    .filter((s): s is WorkplanStep => s !== null);
}

function stepCounts(steps: WorkplanStep[]): { done: number; total: number; blocked: number; inProgress: number } {
  let done = 0, blocked = 0, inProgress = 0;
  for (const s of steps) {
    if (s.status === "done" || s.status === "skipped") done++;
    else if (s.status === "blocked") blocked++;
    else if (s.status === "in_progress") inProgress++;
  }
  return { done, total: steps.length, blocked, inProgress };
}

function relativeAge(iso: string): string {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec} dtk lalu`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} mnt lalu`;
  const hr = Math.round(min / 60);
  return `${hr} jam lalu`;
}

/**
 * WorkplanStore = sumber kebenaran workplan & handoff PER-PROJECT (disimpan di
 * <root>/.devbridge/workplan/{active,history}.json).
 *
 * Prinsip:
 * - Write-ahead: begitu begin_task dipanggil, sesi langsung hidup di disk dan
 *   diperbarui terus dari aktivitas tool/event server — aman bila model kena limit.
 * - Read-only dari UI/REST: mutasi hanya lewat tool MCP agent atau siklus hidup
 *   otomatis server (idle freeze, shutdown/project_switch, recovery crash).
 * - Semua tulis memakai antrean serial + atomicWrite agar JSON tidak pernah rusak.
 */
function validateStepDependencies(steps: WorkplanStep[]): void {
  const byId = new Map<string, WorkplanStep>();
  for (const step of steps) {
    if (byId.has(step.id)) {
      throw new ToolError("INVALID_WORKPLAN_DEPENDENCY", `ID langkah duplikat: ${step.id}`);
    }
    byId.set(step.id, step);
  }
  const activeSteps = steps.filter((step) => step.status === "in_progress");
  if (activeSteps.length > 1) {
    throw new ToolError("WORKPLAN_STEP_CONCURRENCY", "Hanya satu langkah workplan yang boleh berstatus in_progress.");
  }
  for (const step of steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (dependency === step.id) {
        throw new ToolError("INVALID_WORKPLAN_DEPENDENCY", `Langkah ${step.id} tidak boleh bergantung pada dirinya sendiri.`);
      }
      const prerequisite = byId.get(dependency);
      if (!prerequisite) {
        throw new ToolError("INVALID_WORKPLAN_DEPENDENCY", `Dependensi ${dependency} pada langkah ${step.id} tidak ditemukan.`);
      }
      if (step.status === "in_progress" && prerequisite.status !== "done") {
        throw new ToolError("WORKPLAN_DEPENDENCY_BLOCKED", `Langkah ${step.id} belum dapat dijalankan karena ${dependency} belum selesai.`);
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new ToolError("WORKPLAN_DEPENDENCY_CYCLE", `Dependency cycle terdeteksi pada langkah ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of byId.keys()) visit(id);
}

function readySteps(steps: WorkplanStep[]): WorkplanStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  if (steps.some((step) => step.status === "in_progress")) return [];
  return steps.filter((step) =>
    step.status === "pending" &&
    (step.dependsOn ?? []).every((dependency) => byId.get(dependency)?.status === "done")
  );
}

export class WorkplanStore {
  readonly projectId: string;
  private projectName: string;
  /** Workplan aktif TERISOLASI per agent (kunci = assignedAgent/creator). */
  private actives = new Map<string, Workplan>();
  private history: Workplan[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private config: Required<WorkplanStoreConfig>;
  private onIdleFreeze?: (agentId: string) => Promise<void> | void;

  constructor(
    readonly root: string,
    private bus: EventBus,
    opts: { projectName?: string; config?: WorkplanStoreConfig; onIdleFreeze?: () => Promise<void> | void } = {},
  ) {
    this.projectId = projectIdOf(root);
    this.projectName = opts.projectName || path.basename(root);
    this.config = {
      idleFreezeMinutes: opts.config?.idleFreezeMinutes ?? 5,
      autoBackupOnActiveTask: opts.config?.autoBackupOnActiveTask ?? true,
      maxHistory: opts.config?.maxHistory ?? 20,
    };
    this.onIdleFreeze = opts.onIdleFreeze;
  }

  setProjectName(name: string) {
    if (name && name.trim()) this.projectName = name.trim();
  }

  setOnIdleFreeze(fn: (agentId: string) => Promise<void> | void) {
    this.onIdleFreeze = fn;
  }

  private static keyOf(wp: Workplan): string {
    return wp.assignedAgent || wp.createdByAgent || "static:shared";
  }

  /** Satu-satunya workplan aktif (kompatibilitas lama); null bila nol atau banyak. */
  private primaryLocked(): Workplan | null {
    if (this.actives.size === 1) return [...this.actives.values()][0]!;
    return null;
  }

  private findByIdLocked(taskId: string): Workplan | null {
    for (const wp of this.actives.values()) if (wp.id === taskId) return wp;
    return null;
  }

  /** Resolusi workplan: taskId eksplisit menang; lalu milik agent; lalu satu-satunya (legacy). */
  private resolveLocked(taskId: string | undefined, agentId?: string): Workplan | null {
    if (taskId) return this.findByIdLocked(taskId);
    if (agentId) return this.actives.get(agentId) ?? null;
    return this.primaryLocked();
  }

  /** Mantan pemilik yang baru saja menyerahkan workplan tidak boleh mengambilnya kembali diam-diam. */
  isPreviousOwner(wp: Workplan, agentId: string): boolean {
    const last = wp.assignmentHistory?.at(-1);
    return !!last && last.fromAgent === agentId && last.toAgent === wp.assignedAgent && agentId !== wp.assignedAgent;
  }

  /** Pindahkan workplan ke agent baru (adopt/handoff): kunci map + step in_progress ikut dialihkan. */
  private reassignLocked(wp: Workplan, toAgent: string, note?: string) {
    const from = wp.assignedAgent || "";
    if (from && from !== toAgent) {
      this.actives.delete(from);
      wp.assignmentHistory ??= [];
      wp.assignmentHistory.push({ at: new Date().toISOString(), fromAgent: from, toAgent: clip(toAgent, 100), ...(note ? { note: clip(note, 240) } : {}) });
      if (wp.assignmentHistory.length > 50) wp.assignmentHistory.splice(0, wp.assignmentHistory.length - 50);
    }
    wp.assignedAgent = clip(toAgent, 100);
    for (const s of wp.steps) {
      if (s.status === "in_progress" && s.assignedAgent && s.assignedAgent !== toAgent) s.assignedAgent = clip(toAgent, 100);
    }
    this.actives.set(WorkplanStore.keyOf(wp), wp);
  }

  applyConfig(cfg?: WorkplanStoreConfig) {
    if (!cfg) return;
    if (cfg.idleFreezeMinutes !== undefined) this.config.idleFreezeMinutes = Math.min(120, Math.max(1, cfg.idleFreezeMinutes));
    if (cfg.autoBackupOnActiveTask !== undefined) this.config.autoBackupOnActiveTask = cfg.autoBackupOnActiveTask;
    if (cfg.maxHistory !== undefined) this.config.maxHistory = Math.min(100, Math.max(1, cfg.maxHistory));
    for (const [key, wp] of this.actives) if (wp.status === "in_progress") this.resetIdleTimer(key);
  }

  get autoBackupOnActiveTask(): boolean {
    return this.config.autoBackupOnActiveTask;
  }

  private dir() {
    return path.join(this.root, ".devbridge", "workplan");
  }
  private activeFile() {
    return path.join(this.dir(), "active.json");
  }
  private historyFile() {
    return path.join(this.dir(), "history.json");
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private emitUpdated(agentId?: string) {
    this.bus.emitEvent({
      type: "workplan.updated",
      projectId: this.projectId,
      status: agentId ? (this.actives.get(agentId)?.status ?? null) : (this.primaryLocked()?.status ?? null),
      ...(agentId ? { agentId } : {}),
    });
  }

  private clearIdleTimer(key?: string) {
    if (key) {
      const t = this.idleTimers.get(key);
      if (t) clearTimeout(t);
      this.idleTimers.delete(key);
      return;
    }
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
  }

  private resetIdleTimer(agentKey?: string) {
    const entries = agentKey
      ? [[agentKey, this.actives.get(agentKey)] as const]
      : [...this.actives.entries()];
    for (const [key, wp] of entries) {
      this.clearIdleTimer(key);
      if (!wp || wp.status !== "in_progress") continue;
      const ms = this.config.idleFreezeMinutes * 60_000;
      const timer = setTimeout(() => {
        this.idleTimers.delete(key);
        if (this.actives.get(key)?.status === "in_progress") {
          if (this.onIdleFreeze) {
            void Promise.resolve(this.onIdleFreeze(key)).catch(() => {});
          } else {
            void this.freeze("idle_timeout", {}, key).catch(() => {});
          }
        }
      }, ms);
      timer.unref?.();
      this.idleTimers.set(key, timer);
    }
  }

  private cancelFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch(() => {});
    }, 300);
    this.flushTimer.unref?.();
  }

  private async writeActiveLocked() {
    await mkdir(this.dir(), { recursive: true });
    if (this.actives.size > 0) {
      // Format v2: banyak workplan terisolasi. Format lama (objek tunggal) tetap terbaca saat load.
      await atomicWrite(this.activeFile(), JSON.stringify({ version: 2, workplans: [...this.actives.values()] }, null, 2) + "\n");
    } else {
      await unlink(this.activeFile()).catch(() => {});
    }
  }

  private async writeHistoryLocked() {
    await mkdir(this.dir(), { recursive: true });
    await atomicWrite(this.historyFile(), JSON.stringify({ projectId: this.projectId, entries: this.history }, null, 2) + "\n");
  }

  async flush(): Promise<void> {
    this.cancelFlushTimer();
    return this.serial(() => this.writeActiveLocked());
  }

  /** Muat state project dari disk; recovery otomatis bila sesi terakhir terputus crash. */
  async load(): Promise<WorkplanSnapshot> {
    return this.serial(async () => {
      try {
        const raw = JSON.parse(await readFile(this.historyFile(), "utf8"));
        this.history = Array.isArray(raw?.entries) ? raw.entries.slice(-this.config.maxHistory) : [];
      } catch {
        this.history = [];
      }
      try {
        const raw = JSON.parse(await readFile(this.activeFile(), "utf8")) as any;
        const list: Workplan[] = raw?.version === 2 && Array.isArray(raw.workplans)
          ? raw.workplans
          : raw && typeof raw.id === "string" && Array.isArray(raw.steps)
            ? [raw as Workplan]
            : [];
        this.actives.clear();
        let recovered = false;
        for (const item of list) {
          if (!item || typeof item.id !== "string" || !Array.isArray(item.steps)) continue;
          if (item.projectName) this.projectName = this.projectName || item.projectName;
          // Bila sebelumnya masih in_progress padahal server baru start ulang,
          // artinya sesi terputus (crash/restart/limit) -> tandai interrupted.
          if (item.status === "in_progress") {
            item.status = "interrupted";
            item.freezeReason = item.freezeReason ?? "server_shutdown";
            item.updatedAt = new Date().toISOString();
            recovered = true;
          }
          this.actives.set(WorkplanStore.keyOf(item), item);
        }
        if (recovered) await this.writeActiveLocked();
      } catch {
        this.actives.clear();
      }
      this.loaded = true;
      return this.snapshot();
    });
  }

  private async ensureLoaded() {
    if (!this.loaded) await this.load();
  }

  /** Workplan milik agent; tanpa agentId tetap kompatibel lama (satu-satunya workplan). */
  getActive(agentId?: string): Workplan | null {
    const wp = agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
    return wp ? structuredClone(wp) : null;
  }

  getById(taskId: string): Workplan | null {
    const wp = this.findByIdLocked(taskId);
    return wp ? structuredClone(wp) : null;
  }

  /** Semua workplan aktif; dengan agentId hanya milik agent itu. */
  activesList(agentId?: string): Workplan[] {
    if (agentId) {
      const wp = this.actives.get(agentId);
      return wp ? [structuredClone(wp)] : [];
    }
    return [...this.actives.values()].map((w) => structuredClone(w));
  }

  listReadySteps(agentId?: string): WorkplanStep[] {
    const wp = agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
    if (!wp) return [];
    return readySteps(wp.steps).map((step) => structuredClone(step));
  }

  async claimNextStep(agent: string): Promise<{ claimed: boolean; step: WorkplanStep | null; readyCount: number }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      const wp = this.actives.get(agent) ?? null;
      if (!wp) throw new ToolError("NOT_FOUND", "Belum ada workplan aktif milik agent ini untuk project ini.", { hint: "Panggil begin_task untuk memulai workplan baru, atau resume_task dengan task_id workplan yang berhenti." });
      if (wp.assignedAgent && wp.assignedAgent !== agent && isAuthenticatedAgentId(wp.assignedAgent)) {
        throw new ToolError("WORKPLAN_ASSIGNED", `Workplan sedang ditugaskan ke agent ${wp.assignedAgent}.`);
      }

      const running = wp.steps.find((step) => step.status === "in_progress");
      if (running) {
        if (running.assignedAgent && running.assignedAgent !== agent) {
          throw new ToolError("WORKPLAN_STEP_CLAIMED", `Langkah ${running.id} sedang diklaim agent lain.`, { stepId: running.id, assignedAgent: running.assignedAgent });
        }
        if (!running.assignedAgent) {
          running.assignedAgent = agent;
          running.updatedAt = new Date().toISOString();
          wp.updatedAt = running.updatedAt;
          wp.lastActivityAt = running.updatedAt;
          await this.writeActiveLocked();
          this.resetIdleTimer();
          this.emitUpdated();
        }
        return { claimed: false, step: structuredClone(running), readyCount: 0 };
      }

      const ready = readySteps(wp.steps);
      const next = ready[0];
      if (!next) return { claimed: false, step: null, readyCount: 0 };

      const now = new Date().toISOString();
      next.status = "in_progress";
      next.assignedAgent = agent;
      next.updatedAt = now;
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      await this.writeActiveLocked();
      this.resetIdleTimer();
      this.emitUpdated();
      return { claimed: true, step: structuredClone(next), readyCount: ready.length };
    });
  }

  activeTarget(agentId?: string): { id: string; stepId?: string } | null {
    const wp = agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
    if (!wp || (wp.status !== "in_progress" && wp.status !== "paused" && wp.status !== "interrupted")) {
      return null;
    }
    const step = wp.steps.find((s) => s.status === "in_progress");
    return { id: wp.id, stepId: step?.id };
  }

  snapshot(agentId?: string): WorkplanSnapshot {
    const actives = [...this.actives.values()].map((w) => structuredClone(w));
    return {
      projectId: this.projectId,
      projectName: this.projectName,
      root: this.root,
      active: agentId ? (this.actives.get(agentId) ? structuredClone(this.actives.get(agentId)!) : null) : actives.length === 1 ? actives[0]! : null,
      actives,
      history: this.history.slice(-this.config.maxHistory).map((h) => structuredClone(h)),
    };
  }

  snapshotAll(): WorkplanSnapshot {
    return this.snapshot();
  }

  private async syncLegacyHandoff(wp: Workplan) {
    await appendHandoff(this.root, {
      taskId: wp.id,
      label: wp.label,
      startedAt: wp.createdAt,
      endedAt: wp.endedAt ?? wp.updatedAt,
      durationMs: Math.max(0, Date.parse(wp.endedAt ?? wp.updatedAt) - Date.parse(wp.createdAt)),
      checkpointId: wp.lastGreenMilestoneId ?? wp.freezeCheckpointId ?? wp.baselineCheckpointId,
      gitHead: wp.gitHeadAtStart,
      touchedFiles: wp.touchedFiles,
      verify: wp.lastVerify
        ? { ok: wp.lastVerify.ok, level: wp.lastVerify.level, steps: [{ label: wp.lastVerify.level, status: wp.lastVerify.ok ? "ok" : "failed", exitCode: wp.lastVerify.ok ? 0 : 1 }] }
        : null,
      guidance: wp.guidance ?? (wp.status === "completed" ? "Selesai." : `Status ${wp.status}. Panggil resume_task untuk melanjutkan.`),
    });
  }

  async begin(input: {
    label: string;
    goal?: string;
    steps?: (string | WorkplanStepInput)[];
    decisions?: string[];
    agent?: string;
    gitHeadAtStart?: string | null;
    changedAtStart?: string[];
    baselineCheckpointId?: string | null;
    forceNew?: boolean;
  }): Promise<{ conflict: true; active: Workplan } | { conflict: false; workplan: Workplan }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      const agentKey = input.agent || "static:shared";
      const ownActive = this.actives.get(agentKey) ?? null;
      if (ownActive && !input.forceNew) {
        return { conflict: true, active: structuredClone(ownActive) };
      }
      if (ownActive && input.forceNew) {
        ownActive.status = "aborted";
        ownActive.endedAt = new Date().toISOString();
        ownActive.updatedAt = ownActive.endedAt;
        ownActive.guidance = "Digantikan workplan baru (force_new=true).";
        this.actives.delete(agentKey);
        this.clearIdleTimer(agentKey);
        this.history = [...this.history.filter((h) => h.id !== ownActive!.id), ownActive].slice(-this.config.maxHistory);
        await this.writeHistoryLocked();
      }
      const now = new Date().toISOString();
      const label = clip(input.label || "tugas", 200);
      const wp: Workplan = {
        id: randomUUID(),
        projectId: this.projectId,
        projectName: this.projectName,
        root: this.root,
        label,
        goal: clip(input.goal || label, 500),
        status: "in_progress",
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        handoffCount: 0,
        lastAgent: input.agent ? clip(input.agent, 100) : undefined,
        createdByAgent: input.agent ? clip(input.agent, 100) : undefined,
        assignedAgent: input.agent ? clip(input.agent, 100) : undefined,
        assignmentHistory: input.agent ? [{ at: now, fromAgent: "", toAgent: clip(input.agent, 100), note: "Workplan dibuat" }] : [],
        steps: normalizeStepsInput(input.steps),
        decisions: (input.decisions ?? []).map((d) => clip(d, 240)).filter(Boolean).slice(-MAX_DECISIONS),
        gitHeadAtStart: input.gitHeadAtStart ?? null,
        changedAtStart: [...(input.changedAtStart ?? [])].slice(0, 200),
        baselineCheckpointId: input.baselineCheckpointId ?? null,
        lastGreenMilestoneId: null,
        touchedFiles: [],
        lastDiagnostics: [],
        recentTimeline: [{ at: now, tool: "begin_task", summary: clip(`Mulai: ${label}`, MAX_SUMMARY_CHARS), ok: true }],
      };
      validateStepDependencies(wp.steps);
      this.actives.set(WorkplanStore.keyOf(wp), wp);
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.resetIdleTimer(agentKey);
      this.emitUpdated(agentKey);
      return { conflict: false, workplan: structuredClone(wp) };
    });
  }

  async update(input: {
    taskId?: string;
    steps?: WorkplanStepInput[];
    decisions?: string[];
    nextAction?: string;
    agent?: string;
    status?: "in_progress" | "paused" | "aborted";
    milestoneCheckpointId?: string | null;
    milestoneForStepIds?: string[];
  }): Promise<{ workplan: Workplan; newlyDoneStepIds: string[]; archived: boolean; previousAssignee?: string }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      const wp = this.resolveLocked(input.taskId, input.agent);
      if (!wp) {
        throw new ToolError("NOT_FOUND", "Belum ada workplan aktif milik agent ini untuk project ini.", { hint: "Panggil begin_task terlebih dulu, atau resume_task dengan task_id workplan yang berhenti." });
      }
      const previousAssignee = wp.assignedAgent;
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent) {
        if (wp.status === "in_progress" && isAuthenticatedAgentId(wp.assignedAgent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan sedang ditugaskan ke agent ${wp.assignedAgent} dan masih berstatus in_progress.`, { assignedAgent: wp.assignedAgent, hint: "Tunggu agent pemegang berhenti (paused/interrupted), minta handoff_workplan, atau ambil alih via resume_task dengan persetujuan UI pemilik (takeover)." });
        }
        if (this.isPreviousOwner(wp, input.agent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan ditugaskan ke agent ${wp.assignedAgent}.`, { assignedAgent: wp.assignedAgent, hint: "Anda baru saja menyerahkan workplan ini; jangan mengambilnya kembali tanpa resume_task takeover." });
        }
        // Pemilik berhenti (paused/interrupted): agent lain boleh melanjutkan & mengadopsinya.
        this.reassignLocked(wp, input.agent, `Disiapkan/dilanjutkan agent lain setelah workplan berhenti (${wp.status})`);
      }
      const now = new Date().toISOString();
      const newlyDoneStepIds: string[] = [];
      const previousSteps = structuredClone(wp.steps);

      if (input.steps?.length) {
        for (const patch of input.steps) {
          const existing = patch.id
            ? wp.steps.find((s) => s.id === patch.id)
            : patch.title
              ? wp.steps.find((s) => s.title.toLowerCase() === patch.title!.trim().toLowerCase())
              : undefined;
          if (existing) {
            const prevStatus = existing.status;
            if (patch.title !== undefined && patch.title.trim()) existing.title = clip(patch.title, 200);
            if (patch.status !== undefined) existing.status = patch.status;
            if (patch.note !== undefined) existing.note = clip(patch.note, MAX_NOTE_CHARS);
            if (patch.dependsOn !== undefined) existing.dependsOn = [...new Set(patch.dependsOn.filter((dep) => typeof dep === "string" && dep.trim()))];
            existing.updatedAt = now;
            if (prevStatus !== "done" && existing.status === "done") newlyDoneStepIds.push(existing.id);
          } else if (patch.title?.trim()) {
            const id = patch.id && /^[A-Za-z0-9_-]{1,32}$/.test(patch.id) ? patch.id : `s${wp.steps.length + 1}`;
            const status = patch.status ?? "pending";
            wp.steps.push({
              id,
              title: clip(patch.title, 200),
              status,
              note: patch.note ? clip(patch.note, MAX_NOTE_CHARS) : undefined,
              dependsOn: patch.dependsOn ? [...new Set(patch.dependsOn.filter((dep) => typeof dep === "string" && dep.trim()))] : [],
              touchedFiles: [],
              updatedAt: now,
            });
            if (status === "done") newlyDoneStepIds.push(id);
          }
        }
      }
      try {
        validateStepDependencies(wp.steps);
      } catch (error) {
        wp.steps = previousSteps;
        throw error;
      }
      if (input.decisions?.length) {
        for (const raw of input.decisions) {
          const d = clip(raw, 240);
          if (d && !wp.decisions.includes(d)) wp.decisions.push(d);
        }
        if (wp.decisions.length > MAX_DECISIONS) wp.decisions.splice(0, wp.decisions.length - MAX_DECISIONS);
      }
      if (input.nextAction !== undefined) wp.nextAction = clip(input.nextAction, 300) || undefined;
      if (input.agent) wp.lastAgent = clip(input.agent, 100);
      if (input.milestoneCheckpointId) {
        wp.lastGreenMilestoneId = input.milestoneCheckpointId;
        for (const sid of input.milestoneForStepIds ?? []) {
          const s = wp.steps.find((x) => x.id === sid);
          if (s) s.milestoneCheckpointId = input.milestoneCheckpointId;
        }
      }

      wp.updatedAt = now;
      wp.lastActivityAt = now;

      let archived = false;
      const wpKey = WorkplanStore.keyOf(wp);
      if (input.status === "aborted") {
        wp.status = "aborted";
        wp.endedAt = now;
        wp.guidance = "Workplan dihentikan (aborted) oleh agent.";
        this.history = [...this.history.filter((h) => h.id !== wp.id), wp].slice(-this.config.maxHistory);
        this.actives.delete(wpKey);
        this.clearIdleTimer(wpKey);
        this.cancelFlushTimer();
        await this.writeHistoryLocked();
        await this.writeActiveLocked();
        await this.syncLegacyHandoff(wp);
        archived = true;
      } else if (input.status === "paused") {
        wp.status = "paused";
        wp.freezeReason = "agent_paused";
        this.clearIdleTimer(wpKey);
        this.cancelFlushTimer();
        await this.writeActiveLocked();
        await this.syncLegacyHandoff(wp);
      } else {
        if (input.status === "in_progress") {
          wp.status = "in_progress";
          wp.freezeReason = undefined;
        }
        this.cancelFlushTimer();
        await this.writeActiveLocked();
        if (wp.status === "in_progress") this.resetIdleTimer(wpKey);
      }
      this.emitUpdated(input.agent);
      return { workplan: structuredClone(wp), newlyDoneStepIds, archived, previousAssignee };
    });
  }

  async attachMilestone(taskId: string, checkpointId: string, stepIds: string[]): Promise<Workplan | null> {
    return this.serial(async () => {
      const wp = this.findByIdLocked(taskId);
      if (!wp) return null;
      wp.lastGreenMilestoneId = checkpointId;
      for (const sid of stepIds) {
        const s = wp.steps.find((x) => x.id === sid);
        if (s) s.milestoneCheckpointId = checkpointId;
      }
      wp.updatedAt = new Date().toISOString();
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.emitUpdated(WorkplanStore.keyOf(wp));
      return structuredClone(wp);
    });
  }

  async resume(input: { taskId?: string; agent?: string; takeover?: boolean } = {}): Promise<{ workplan: Workplan; previousStatus: WorkplanStatus; previousFreezeReason?: FreezeReason; reassignedFrom?: string }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      let wp = this.resolveLocked(input.taskId, input.agent);
      if (!wp && input.agent && !input.taskId) {
        // Agent tanpa workplan sendiri boleh melanjutkan satu-satunya workplan yang sudah berhenti.
        const resumable = [...this.actives.values()].filter((w) => w.status === "paused" || w.status === "interrupted");
        if (resumable.length === 1) wp = resumable[0]!;
      }
      if (!wp) {
        throw new ToolError("NOT_FOUND", `Tidak ada workplan aktif untuk agent ini pada project "${this.projectName}".`, { hint: "Gunakan begin_task untuk memulai workplan baru, resume_task dengan task_id workplan yang berhenti, atau get_handoff untuk melihat workplan lain yang dapat dilanjutkan." });
      }
      if (input.taskId && input.taskId !== wp.id) {
        throw new ToolError("NOT_FOUND", `task_id '${input.taskId}' tidak cocok dengan workplan aktif project "${this.projectName}" (${this.projectId}).`, { hint: "Pastikan project yang terbuka di DevBridge sesuai, atau panggil resume_task tanpa task_id." });
      }
      if (wp.projectId && wp.projectId !== this.projectId) {
        throw new ToolError("DENIED_PATH", `workplan berasal dari projectId berbeda (${wp.projectId} != ${this.projectId}).`);
      }
      const now = new Date().toISOString();
      const previousStatus = wp.status;
      const previousFreezeReason = wp.freezeReason;
      const prevAssignee = wp.assignedAgent;
      let reassignedFrom: string | undefined;
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent) {
        if (wp.status === "in_progress" && isAuthenticatedAgentId(wp.assignedAgent)) {
          // Pemilik masih bekerja: takeover wajib lewat persetujuan pemilik (takeover=true dari handler).
          if (!input.takeover) {
            throw new ToolError("WORKPLAN_ASSIGNED", `Workplan ditugaskan ke agent ${wp.assignedAgent} dan masih in_progress, bukan ${input.agent}.`, { assignedAgent: wp.assignedAgent, hint: "Tunggu agent pemegang berhenti, minta handoff_workplan, atau ambil alih via resume_task takeover dengan persetujuan UI pemilik." });
          }
          reassignedFrom = wp.assignedAgent;
          this.reassignLocked(wp, input.agent, "Pengambilalihan assignment dengan persetujuan pemilik (menggantikan handoff agent lama)");
        } else if (!isAuthenticatedAgentId(wp.assignedAgent)) {
          reassignedFrom = wp.assignedAgent;
          this.reassignLocked(wp, input.agent, "Migrasi assignment legacy ke principal autentikasi");
        } else if (this.isPreviousOwner(wp, input.agent) && !input.takeover) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan ditugaskan ke agent ${wp.assignedAgent}, bukan ${input.agent}.`, { assignedAgent: wp.assignedAgent, hint: "Anda baru saja menyerahkan workplan ini; lanjutkan hanya lewat resume_task takeover dengan persetujuan UI pemilik." });
        } else {
          // Pemilik sudah berhenti (paused/interrupted): agent lain boleh melanjutkan tanpa approval tambahan.
          reassignedFrom = wp.assignedAgent;
          this.reassignLocked(wp, input.agent, input.takeover
            ? "Pengambilalihan assignment dengan persetujuan pemilik (menggantikan handoff agent lama)"
            : `Dilanjutkan agent lain setelah workplan berhenti (${previousStatus})`);
        }
      }
      if (input.agent && !wp.assignedAgent) { wp.assignedAgent = clip(input.agent, 100); this.actives.set(WorkplanStore.keyOf(wp), wp); }
      wp.status = "in_progress";
      wp.freezeReason = undefined;
      wp.handoffCount += 1;
      if (input.agent) wp.lastAgent = clip(input.agent, 100);
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      this.pushTimelineLocked(wp, "resume_task", `Dilanjutkan (handoff ke-${wp.handoffCount}${input.agent ? " oleh " + input.agent : ""})`, true);
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.resetIdleTimer(WorkplanStore.keyOf(wp));
      this.emitUpdated(input.agent);
      return { workplan: structuredClone(wp), previousStatus, previousFreezeReason, ...(reassignedFrom ? { reassignedFrom } : {}) };
    });
  }

  /** Serahkan workplan ke principal lain tanpa menghapus konteks atau riwayat. */
  async handoff(input: {
    taskId?: string;
    fromAgent: string;
    toAgent: string;
    note?: string;
    /** Reassignment oleh/melalui persetujuan pemilik meski caller bukan assignee saat ini. */
    allowReassign?: boolean;
  }): Promise<Workplan> {
    await this.ensureLoaded();
    return this.serial(async () => {
      let wp = this.resolveLocked(input.taskId, input.fromAgent);
      if (!wp && !input.taskId) wp = this.primaryLocked();
      if (!wp) throw new ToolError("NOT_FOUND", "Tidak ada workplan aktif untuk di-handoff.");
      if (input.taskId && input.taskId !== wp.id) {
        throw new ToolError("NOT_FOUND", "task_id tidak cocok dengan workplan aktif.", { activeTaskId: wp.id });
      }
      const previousAssignee = wp.assignedAgent || input.fromAgent;
      const isOverride = !!wp.assignedAgent && wp.assignedAgent !== input.fromAgent;
      if (isOverride && wp.status === "in_progress" && !input.allowReassign && isAuthenticatedAgentId(wp.assignedAgent!)) {
        throw new ToolError("WORKPLAN_ASSIGNED", `Hanya agent ${wp.assignedAgent} yang dapat menyerahkan workplan ini.`, { assignedAgent: wp.assignedAgent, hint: "Pemilik dapat menyetujui reassignment lewat persetujuan UI pada handoff_workplan/resume_task tanpa memerlukan kehadiran agent lama." });
      }
      const toAgent = clip(input.toAgent, 100);
      if (!toAgent || toAgent === previousAssignee) throw new ToolError("INVALID_ARGUMENT", "Agent tujuan handoff harus berbeda dari agent pemegang assignment saat ini.");
      const oldKey = WorkplanStore.keyOf(wp);
      const lockedNote = input.note
        ? (isOverride ? `${input.note} (reassignment disetujui pemilik)` : input.note)
        : isOverride ? "Reassignment workplan disetujui pemilik" : undefined;
      const now = new Date().toISOString();
      wp.assignmentHistory ??= [];
      wp.assignmentHistory.push({
        at: now,
        fromAgent: clip(previousAssignee, 100),
        toAgent,
        ...(lockedNote ? { note: clip(lockedNote, 240) } : {}),
      });
      if (wp.assignmentHistory.length > 50) wp.assignmentHistory.splice(0, wp.assignmentHistory.length - 50);
      this.actives.delete(oldKey);
      wp.lastAgent = clip(input.fromAgent, 100);
      wp.assignedAgent = toAgent;
      for (const s of wp.steps) {
        if (s.status === "in_progress" && s.assignedAgent && s.assignedAgent !== toAgent) s.assignedAgent = toAgent;
      }
      this.actives.set(WorkplanStore.keyOf(wp), wp);
      wp.status = "paused";
      wp.freezeReason = "agent_paused";
      wp.nextAction = input.note ? clip(input.note, 300) : wp.nextAction;
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      this.pushTimelineLocked(wp, "handoff_workplan", isOverride
        ? `Reassignment (disetujui pemilik, diminta ${input.fromAgent}) dari ${previousAssignee} ke ${toAgent}`
        : `Diserahkan dari ${input.fromAgent} ke ${toAgent}`, true);
      this.clearIdleTimer(oldKey);
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.emitUpdated(toAgent);
      return structuredClone(wp);
    });
  }

  async complete(input: {
    taskId?: string;
    guidance: string;
    agent?: string;
    verify?: { level: string; ok: boolean; summary: string } | null;
    autoVerify?: { status: string; ok: boolean | null; updatedAt: string | null } | null;
  }): Promise<Workplan> {
    await this.ensureLoaded();
    return this.serial(async () => {
      let wp = this.resolveLocked(input.taskId, input.agent);
      if (!wp && !input.taskId && !input.agent) wp = this.primaryLocked();
      if (!wp) {
        throw new ToolError("NOT_FOUND", "sesi tugas tidak ditemukan (sudah diakhiri atau begin_task belum dipanggil)", { hint: "Panggil begin_task di awal tugas; end_task hanya sekali per sesi." });
      }
      if (input.taskId && input.taskId !== wp.id) {
        throw new ToolError("NOT_FOUND", `sesi tugas '${input.taskId}' tidak ditemukan (sudah diakhiri atau milik project lain)`, { activeTaskId: wp.id });
      }
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent) {
        if (wp.status === "in_progress" && isAuthenticatedAgentId(wp.assignedAgent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan sedang ditugaskan ke agent ${wp.assignedAgent}.`, { assignedAgent: wp.assignedAgent, hint: "Minta handoff_workplan sebelum menyelesaikan workplan ini." });
        }
        if (this.isPreviousOwner(wp, input.agent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan ditugaskan ke agent ${wp.assignedAgent}.`, { assignedAgent: wp.assignedAgent, hint: "Anda baru saja menyerahkan workplan ini; jangan menyelesaikan/mengambilnya kembali tanpa resume_task takeover." });
        }
        this.reassignLocked(wp, input.agent, `Diselesaikan agent lain setelah workplan berhenti (${wp.status})`);
      }
      const wpKey = WorkplanStore.keyOf(wp);
      const now = new Date().toISOString();
      wp.status = "completed";
      wp.endedAt = now;
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      wp.freezeReason = undefined;
      wp.guidance = clip(input.guidance, 500);
      if (input.verify) wp.lastVerify = { ...input.verify, at: now };
      this.pushTimelineLocked(wp, "end_task", `Selesai: ${wp.label}`, input.verify ? input.verify.ok : true);
      this.history = [...this.history.filter((h) => h.id !== wp.id), wp].slice(-this.config.maxHistory);
      this.actives.delete(wpKey);
      this.clearIdleTimer(wpKey);
      this.cancelFlushTimer();
      await this.writeHistoryLocked();
      await this.writeActiveLocked();
      await appendHandoff(this.root, {
        taskId: wp.id,
        label: wp.label,
        startedAt: wp.createdAt,
        endedAt: now,
        durationMs: Math.max(0, Date.parse(now) - Date.parse(wp.createdAt)),
        checkpointId: wp.baselineCheckpointId ?? wp.lastGreenMilestoneId,
        gitHead: wp.gitHeadAtStart,
        touchedFiles: wp.touchedFiles,
        verify: input.verify
          ? { ok: input.verify.ok, level: input.verify.level, steps: [{ label: input.verify.level, status: input.verify.ok ? "ok" : "failed", exitCode: input.verify.ok ? 0 : 1 }] }
          : null,
        autoVerify: input.autoVerify ?? null,
        guidance: wp.guidance,
      });
      this.emitUpdated(input.agent);
      return structuredClone(wp);
    });
  }

  async freeze(reason: FreezeReason, extra: { diffStat?: string | null; checkpointId?: string | null } = {}, agentId?: string): Promise<Workplan | null> {
    this.clearIdleTimer(agentId);
    this.cancelFlushTimer();
    return this.serial(async () => {
      const targets = agentId
        ? [this.actives.get(agentId)].filter((w): w is Workplan => !!w)
        : [...this.actives.values()];
      if (targets.length === 0) return null;
      const now = new Date().toISOString();
      const targetStatus: WorkplanStatus = reason === "idle_timeout" || reason === "server_shutdown" ? "interrupted" : "paused";
      let first: Workplan | null = null;
      const frozen: Workplan[] = [];
      for (const wp of targets) {
        if (wp.status === "completed" || wp.status === "aborted") continue;
        if (!(wp.status === "interrupted" && reason === "server_shutdown")) {
          wp.status = targetStatus;
          wp.freezeReason = reason;
        }
        if (extra.diffStat !== undefined) wp.freezeDiffStat = extra.diffStat ? clip(extra.diffStat, 2000) : null;
        if (extra.checkpointId) wp.freezeCheckpointId = extra.checkpointId;
        wp.updatedAt = now;
        frozen.push(wp);
        first ??= structuredClone(wp);
      }
      if (frozen.length === 0) return null;
      await this.writeActiveLocked();
      for (const wp of frozen) await this.syncLegacyHandoff(wp);
      this.emitUpdated(agentId);
      return first;
    });
  }

  /** Hentikan timer (untuk cleanup test/shutdown setelah freeze). */
  dispose() {
    this.clearIdleTimer();
    this.cancelFlushTimer();
  }

  // ---- Auto-capture server-side (nol usaha dari model) ----

  private pushTimelineLocked(wp: Workplan, tool: string, summary: string, ok: boolean) {
    wp.recentTimeline.push({ at: new Date().toISOString(), tool, summary: clip(summary, MAX_SUMMARY_CHARS), ok });
    if (wp.recentTimeline.length > MAX_TIMELINE) {
      wp.recentTimeline.splice(0, wp.recentTimeline.length - MAX_TIMELINE);
    }
  }

  private targetForRecord(agentId?: string): Workplan | null {
    return agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
  }

  recordTool(tool: string, summary: string, ok: boolean, addToTimeline = true, agentId?: string) {
    const wp = this.targetForRecord(agentId);
    if (!wp || wp.status !== "in_progress") return;
    const now = new Date().toISOString();
    wp.lastActivityAt = now;
    wp.updatedAt = now;
    if (addToTimeline) this.pushTimelineLocked(wp, tool, summary, ok);
    this.resetIdleTimer(WorkplanStore.keyOf(wp));
    this.scheduleFlush();
  }

  recordFileChanged(relPosix: string, agentId?: string) {
    const wp = this.targetForRecord(agentId);
    if (!wp || !relPosix || wp.status !== "in_progress") return;
    if (!wp.touchedFiles.includes(relPosix)) wp.touchedFiles.push(relPosix);
    const activeStep = wp.steps.find((s) => s.status === "in_progress");
    if (activeStep && !activeStep.touchedFiles.includes(relPosix)) {
      activeStep.touchedFiles.push(relPosix);
      activeStep.updatedAt = new Date().toISOString();
    }
    wp.updatedAt = new Date().toISOString();
    this.scheduleFlush();
  }

  recordCommand(cmd: string, exitCode: number | null, status: string, agentId?: string) {
    const wp = this.targetForRecord(agentId);
    if (!wp || wp.status !== "in_progress") return;
    const now = new Date().toISOString();
    wp.lastCommand = { cmd: clip(cmd, 200), exitCode, status, at: now };
    wp.updatedAt = now;
    this.scheduleFlush();
  }

  recordVerify(level: string, ok: boolean, summary: string, diagnostics?: { file: string; line: number; message: string }[], agentId?: string) {
    const wp = this.targetForRecord(agentId);
    if (!wp || (wp.status !== "in_progress" && wp.status !== "paused" && wp.status !== "interrupted")) return;
    const now = new Date().toISOString();
    wp.lastVerify = { level, ok, at: now, summary: clip(summary, 300) };
    if (diagnostics) {
      wp.lastDiagnostics = diagnostics.slice(0, MAX_DIAGNOSTICS).map((d) => ({
        file: d.file,
        line: d.line,
        message: clip(d.message, 200),
      }));
    }
    wp.updatedAt = now;
    this.scheduleFlush();
  }

  // ---- Formatter untuk MCP ----

  formatBanner(agentId?: string): string | null {
    const own = agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
    if (own) {
      const c = stepCounts(own.steps);
      const prog = c.total ? `${c.done}/${c.total} step selesai` : `${own.touchedFiles.length} file tersentuh`;
      const verifyTxt = own.lastVerify ? `verify=${own.lastVerify.ok ? "ok" : "failed"}` : "verify=belum";
      return `⚠️ WORKPLAN AKTIF PROJECT INI (${this.projectName}): "${own.label}" [status=${own.status}, ${prog}, terakhir aktif ${relativeAge(own.lastActivityAt)}, ${verifyTxt}]. Panggil resume_task sebelum memulai pekerjaan baru.`;
    }
    const others = [...this.actives.values()];
    if (others.length === 0) return null;
    const lines = others.map((w) => `- "${w.label}" [status=${w.status}, agent=${w.assignedAgent ?? w.createdByAgent ?? "legacy"}] task_id=${w.id}`);
    return `WORKPLAN LAIN TERSEDIA UNTUK DILANJUTKAN (${this.projectName}):\n${lines.join("\n")}\nWorkplan yang paused/interrupted dapat dilanjutkan dengan resume_task task_id yang sesuai; yang in_progress butuh handoff/takeover.`;
  }

  formatHandoffPacket(wp: Workplan, previousStatus: WorkplanStatus, previousFreezeReason: FreezeReason | undefined, live: WorkplanLiveFacts): string {
    const c = stepCounts(wp.steps);
    const lines: string[] = [
      `# Handoff Workplan: ${wp.label}`,
      `Project: ${wp.projectName} (${wp.projectId}) — ${wp.root}`,
      `task_id: ${wp.id} | Status sebelum resume: ${previousStatus}${previousFreezeReason ? ` (${previousFreezeReason})` : ""} | handoff ke-${wp.handoffCount}`,
      `Dibuat oleh: ${wp.createdByAgent ?? "legacy/unknown"} | Ditugaskan ke: ${wp.assignedAgent ?? "belum ditentukan"}`,
      wp.goal && wp.goal !== wp.label ? `Tujuan: ${wp.goal}` : "",
      `Progres: ${c.done}/${c.total} step selesai${c.blocked ? ` (${c.blocked} blocked)` : ""} | Total file tersentuh: ${wp.touchedFiles.length}`,
      `Titik pulih: baseline=${wp.baselineCheckpointId ?? "(tidak ada)"} · milestone hijau=${wp.lastGreenMilestoneId ?? "(belum ada)"} · freeze=${wp.freezeCheckpointId ?? "(tidak ada)"} · HEAD awal=${wp.gitHeadAtStart ?? "-"}`,
    ];

    if (wp.steps.length) {
      lines.push("\n## Langkah");
      for (const s of wp.steps) {
        const icon = s.status === "done" ? "[x]" : s.status === "in_progress" ? "[~]" : s.status === "blocked" ? "[!]" : s.status === "skipped" ? "[-]" : "[ ]";
        const files = s.touchedFiles.length ? ` (file: ${s.touchedFiles.slice(0, 6).join(", ")}${s.touchedFiles.length > 6 ? "…" : ""})` : "";
        const note = s.note ? ` — ${s.note}` : "";
        lines.push(`${icon} ${s.id}: ${s.title}${note}${files}`);
      }
    }
    if (wp.decisions.length) {
      lines.push("\n## Keputusan penting");
      for (const d of wp.decisions.slice(-10)) lines.push(`- ${d}`);
    }
    if (wp.nextAction) lines.push(`\n## Aksi berikutnya\n${wp.nextAction}`);

    lines.push("\n## Fakta LIVE disk saat ini");
    if (live.changesSummary) lines.push(`Perubahan aktual: ${live.changesSummary}`);
    if (live.gitDiffStat) lines.push(`git diff --stat:\n${live.gitDiffStat.slice(0, 800)}`);
    if (wp.lastCommand) lines.push(`Perintah terakhir: ${wp.lastCommand.cmd} (status=${wp.lastCommand.status}, exit=${wp.lastCommand.exitCode ?? "-"})`);
    if (wp.lastVerify) lines.push(`Verify terakhir: ${wp.lastVerify.level} ok=${wp.lastVerify.ok} (${wp.lastVerify.summary})`);
    if (live.autoVerify) lines.push(`Auto-verify server: ${live.autoVerify.status} (ok=${live.autoVerify.ok ?? "?"})`);

    const diags = live.diagnostics?.length ? live.diagnostics : wp.lastDiagnostics;
    if (diags.length) {
      lines.push(`Diagnostics aktif (${diags.length}):`);
      for (const d of diags.slice(0, 8)) lines.push(`- ${d.file}:${d.line} ${d.message}`);
    }
    if (wp.recentTimeline.length) {
      lines.push("\n## Aktivitas terakhir");
      for (const t of wp.recentTimeline.slice(-8)) lines.push(`- ${t.ok ? "✓" : "✗"} ${t.tool}: ${t.summary}`);
    }
    lines.push("\nPanduan lanjut: verifikasi dulu fakta LIVE disk & file pada step [~] in_progress. Lanjutkan sisa step, perbarui via update_workplan di tiap milestone, lalu tutup dengan end_task. Bila kondisi setengah rusak, pertimbangkan git_restore ke milestone hijau terakhir atau baseline.");

    let text = lines.filter(Boolean).join("\n");
    if (text.length > MAX_HANDOFF_PACKET_CHARS) {
      text = text.slice(0, MAX_HANDOFF_PACKET_CHARS) + "\n[…dipangkas sesuai batas handoff packet]";
    }
    return text;
  }

  formatSummary(agentId?: string): string {
    const lines: string[] = [];
    const own = agentId ? this.actives.get(agentId) ?? null : this.primaryLocked();
    if (own) {
      const c = stepCounts(own.steps);
      lines.push(`# Workplan AKTIF (${this.projectName}): ${own.label}`);
      lines.push(`task_id: ${own.id} | status: ${own.status}${own.freezeReason ? ` (${own.freezeReason})` : ""} | progres: ${c.done}/${c.total}`);
      lines.push(`Dibuat oleh: ${own.createdByAgent ?? "legacy/unknown"} | Ditugaskan ke: ${own.assignedAgent ?? "belum ditentukan"}`);
      lines.push(`File tersentuh (${own.touchedFiles.length}): ${own.touchedFiles.join(", ") || "(tidak ada)"}`);
      if (own.nextAction) lines.push(`Aksi berikutnya: ${own.nextAction}`);
      lines.push("Panggil resume_task untuk melanjutkan workplan aktif ini.");
    }
    const others = [...this.actives.values()].filter((w) => !own || w.id !== own.id);
    if (others.length) {
      lines.push(`${lines.length ? "\n" : ""}# Workplan agent lain yang dapat dilanjutkan (${this.projectName})`);
      for (const w of others) {
        lines.push(`- "${w.label}" [status=${w.status}, agent=${w.assignedAgent ?? w.createdByAgent ?? "legacy"}] task_id=${w.id}${w.nextAction ? ` | berikutnya: ${w.nextAction}` : ""}`);
      }
      lines.push("Workplan paused/interrupted dapat dilanjutkan dengan resume_task task_id yang sesuai; yang in_progress butuh handoff/takeover pemilik.");
    }
    if (this.history.length) {
      const last = this.history[this.history.length - 1]!;
      lines.push(`${lines.length ? "\n" : ""}# Handoff selesai terakhir (${this.projectName}): ${last.label}`);
      lines.push(`Selesai: ${last.endedAt ?? last.updatedAt} · status: ${last.status} · checkpoint: ${last.baselineCheckpointId ?? last.lastGreenMilestoneId ?? "(repo git)"} · HEAD: ${last.gitHeadAtStart ?? "-"}`);
      lines.push(`File tersentuh (${last.touchedFiles.length}): ${last.touchedFiles.join(", ") || "(tidak ada)"}`);
      if (last.lastVerify) lines.push(`Verify ${last.lastVerify.level}: ${last.lastVerify.ok ? "HIJAU" : "BELUM HIJAU"} — ${last.lastVerify.summary}`);
      if (last.guidance) lines.push(`Panduan sesi itu: ${last.guidance}`);
      if (this.history.length > 1) {
        lines.push(`Riwayat sebelumnya: ${this.history.slice(0, -1).slice(-5).map((h) => `${h.label} (${h.status})`).join(" · ")}`);
      }
    }
    if (!lines.length) {
      return `Belum ada workplan/handoff untuk project "${this.projectName}". Mulai tugas dengan begin_task (beserta steps) -> update_workplan -> end_task.`;
    }
    return lines.join("\n");
  }
}
