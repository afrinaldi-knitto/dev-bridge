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
  active: Workplan | null;
  history: Workplan[];
}

export interface WorkplanStepInput {
  id?: string;
  title?: string;
  status?: StepStatus;
  note?: string;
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
      return {
        id,
        title,
        status: item.status ?? (idx === 0 ? "in_progress" : "pending"),
        note: item.note ? clip(item.note, MAX_NOTE_CHARS) : undefined,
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
export class WorkplanStore {
  readonly projectId: string;
  private projectName: string;
  private active: Workplan | null = null;
  private history: Workplan[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private config: Required<WorkplanStoreConfig>;
  private onIdleFreeze?: () => Promise<void> | void;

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

  setOnIdleFreeze(fn: () => Promise<void> | void) {
    this.onIdleFreeze = fn;
  }

  applyConfig(cfg?: WorkplanStoreConfig) {
    if (!cfg) return;
    if (cfg.idleFreezeMinutes !== undefined) this.config.idleFreezeMinutes = Math.min(120, Math.max(1, cfg.idleFreezeMinutes));
    if (cfg.autoBackupOnActiveTask !== undefined) this.config.autoBackupOnActiveTask = cfg.autoBackupOnActiveTask;
    if (cfg.maxHistory !== undefined) this.config.maxHistory = Math.min(100, Math.max(1, cfg.maxHistory));
    if (this.active?.status === "in_progress") this.resetIdleTimer();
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

  private emitUpdated() {
    this.bus.emitEvent({
      type: "workplan.updated",
      projectId: this.projectId,
      status: this.active?.status ?? null,
    });
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer() {
    this.clearIdleTimer();
    if (!this.active || this.active.status !== "in_progress") return;
    const ms = this.config.idleFreezeMinutes * 60_000;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active?.status === "in_progress") {
        if (this.onIdleFreeze) {
          void Promise.resolve(this.onIdleFreeze()).catch(() => {});
        } else {
          void this.freeze("idle_timeout").catch(() => {});
        }
      }
    }, ms);
    this.idleTimer.unref?.();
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
    if (this.active) {
      await atomicWrite(this.activeFile(), JSON.stringify(this.active, null, 2) + "\n");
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
        const raw = JSON.parse(await readFile(this.activeFile(), "utf8")) as Workplan;
        if (raw && typeof raw.id === "string" && Array.isArray(raw.steps)) {
          this.active = raw;
          if (this.active.projectName) this.projectName = this.projectName || this.active.projectName;
          // Bila sebelumnya masih in_progress padahal server baru start ulang,
          // artinya sesi terputus (crash/restart/limit) -> tandai interrupted.
          if (this.active.status === "in_progress") {
            this.active.status = "interrupted";
            this.active.freezeReason = this.active.freezeReason ?? "server_shutdown";
            this.active.updatedAt = new Date().toISOString();
            await this.writeActiveLocked();
          }
        } else {
          this.active = null;
        }
      } catch {
        this.active = null;
      }
      this.loaded = true;
      return this.snapshot();
    });
  }

  private async ensureLoaded() {
    if (!this.loaded) await this.load();
  }

  getActive(): Workplan | null {
    return this.active ? structuredClone(this.active) : null;
  }

  activeTarget(agentId?: string): { id: string; stepId?: string } | null {
    if (!this.active || (agentId && this.active.assignedAgent && agentId !== this.active.assignedAgent) || (this.active.status !== "in_progress" && this.active.status !== "paused" && this.active.status !== "interrupted")) {
      return null;
    }
    const step = this.active.steps.find((s) => s.status === "in_progress");
    return { id: this.active.id, stepId: step?.id };
  }

  snapshot(): WorkplanSnapshot {
    return {
      projectId: this.projectId,
      projectName: this.projectName,
      root: this.root,
      active: this.active ? structuredClone(this.active) : null,
      history: this.history.slice(-this.config.maxHistory).map((h) => structuredClone(h)),
    };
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
      if (this.active && !input.forceNew) {
        return { conflict: true, active: structuredClone(this.active) };
      }
      if (this.active && input.forceNew && this.active.assignedAgent && isAuthenticatedAgentId(this.active.assignedAgent) && input.agent &&
          input.agent !== this.active.assignedAgent && input.agent !== this.active.createdByAgent) {
        throw new ToolError("WORKPLAN_ASSIGNED", "Workplan aktif dimiliki agent lain; force_new tidak dapat mengambil alih tanpa handoff.");
      }
      if (this.active && input.forceNew) {
        this.active.status = "aborted";
        this.active.endedAt = new Date().toISOString();
        this.active.updatedAt = this.active.endedAt;
        this.active.guidance = "Digantikan workplan baru (force_new=true).";
        this.history = [...this.history.filter((h) => h.id !== this.active!.id), this.active].slice(-this.config.maxHistory);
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
      this.active = wp;
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.resetIdleTimer();
      this.emitUpdated();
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
  }): Promise<{ workplan: Workplan; newlyDoneStepIds: string[]; archived: boolean }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      if (!this.active) {
        throw new ToolError("NOT_FOUND", "Belum ada workplan aktif untuk project ini.", { hint: "Panggil begin_task terlebih dulu." });
      }
      if (input.taskId && input.taskId !== this.active.id) {
        throw new ToolError("NOT_FOUND", `task_id tidak cocok dengan workplan aktif project ini (${this.projectName}).`, { activeTaskId: this.active.id });
      }
      const wp = this.active;
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent) {
        if (isAuthenticatedAgentId(wp.assignedAgent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan sedang ditugaskan ke agent ${wp.assignedAgent}.`, { assignedAgent: wp.assignedAgent, hint: "Minta handoff_workplan sebelum mengubah workplan ini." });
        }
        wp.assignmentHistory ??= [];
        wp.assignmentHistory.push({ at: new Date().toISOString(), fromAgent: wp.assignedAgent, toAgent: input.agent, note: "Migrasi assignment legacy ke principal autentikasi" });
        wp.assignedAgent = clip(input.agent, 100);
      }
      const now = new Date().toISOString();
      const newlyDoneStepIds: string[] = [];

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
              touchedFiles: [],
              updatedAt: now,
            });
            if (status === "done") newlyDoneStepIds.push(id);
          }
        }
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
      if (input.status === "aborted") {
        wp.status = "aborted";
        wp.endedAt = now;
        wp.guidance = "Workplan dihentikan (aborted) oleh agent.";
        this.history = [...this.history.filter((h) => h.id !== wp.id), wp].slice(-this.config.maxHistory);
        this.active = null;
        this.clearIdleTimer();
        this.cancelFlushTimer();
        await this.writeHistoryLocked();
        await this.writeActiveLocked();
        await this.syncLegacyHandoff(wp);
        archived = true;
      } else if (input.status === "paused") {
        wp.status = "paused";
        wp.freezeReason = "agent_paused";
        this.clearIdleTimer();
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
        if (wp.status === "in_progress") this.resetIdleTimer();
      }
      this.emitUpdated();
      return { workplan: structuredClone(wp), newlyDoneStepIds, archived };
    });
  }

  async attachMilestone(taskId: string, checkpointId: string, stepIds: string[]): Promise<Workplan | null> {
    return this.serial(async () => {
      if (!this.active || this.active.id !== taskId) return null;
      this.active.lastGreenMilestoneId = checkpointId;
      for (const sid of stepIds) {
        const s = this.active.steps.find((x) => x.id === sid);
        if (s) s.milestoneCheckpointId = checkpointId;
      }
      this.active.updatedAt = new Date().toISOString();
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.emitUpdated();
      return structuredClone(this.active);
    });
  }

  async resume(input: { taskId?: string; agent?: string } = {}): Promise<{ workplan: Workplan; previousStatus: WorkplanStatus; previousFreezeReason?: FreezeReason }> {
    await this.ensureLoaded();
    return this.serial(async () => {
      if (!this.active) {
        throw new ToolError("NOT_FOUND", `Tidak ada workplan aktif untuk project "${this.projectName}".`, { hint: "Gunakan begin_task untuk memulai workplan baru, atau get_handoff untuk melihat riwayat." });
      }
      if (input.taskId && input.taskId !== this.active.id) {
        throw new ToolError("NOT_FOUND", `task_id '${input.taskId}' tidak cocok dengan workplan aktif project "${this.projectName}" (${this.projectId}).`, { hint: "Pastikan project yang terbuka di DevBridge sesuai, atau panggil resume_task tanpa task_id." });
      }
      if (this.active.projectId && this.active.projectId !== this.projectId) {
        throw new ToolError("DENIED_PATH", `workplan berasal dari projectId berbeda (${this.active.projectId} ≠ ${this.projectId}).`);
      }
      if (input.agent && this.active.assignedAgent && input.agent !== this.active.assignedAgent) {
        if (isAuthenticatedAgentId(this.active.assignedAgent)) {
          throw new ToolError("WORKPLAN_ASSIGNED", `Workplan ditugaskan ke agent ${this.active.assignedAgent}, bukan ${input.agent}.`, { assignedAgent: this.active.assignedAgent, hint: "Minta agent pemegang assignment melakukan handoff_workplan terlebih dahulu." });
        }
        this.active.assignmentHistory ??= [];
        this.active.assignmentHistory.push({ at: new Date().toISOString(), fromAgent: this.active.assignedAgent, toAgent: input.agent, note: "Migrasi assignment legacy ke principal autentikasi" });
        this.active.assignedAgent = clip(input.agent, 100);
      }
      const previousStatus = this.active.status;
      const previousFreezeReason = this.active.freezeReason;
      const now = new Date().toISOString();
      if (input.agent && !this.active.assignedAgent) this.active.assignedAgent = clip(input.agent, 100);
      this.active.status = "in_progress";
      this.active.freezeReason = undefined;
      this.active.handoffCount += 1;
      if (input.agent) this.active.lastAgent = clip(input.agent, 100);
      this.active.updatedAt = now;
      this.active.lastActivityAt = now;
      this.pushTimelineLocked("resume_task", `Dilanjutkan (handoff ke-${this.active.handoffCount}${input.agent ? " oleh " + input.agent : ""})`, true);
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.resetIdleTimer();
      this.emitUpdated();
      return { workplan: structuredClone(this.active), previousStatus, previousFreezeReason };
    });
  }

  /** Serahkan workplan ke principal lain tanpa menghapus konteks atau riwayat. */
  async handoff(input: {
    taskId?: string;
    fromAgent: string;
    toAgent: string;
    note?: string;
  }): Promise<Workplan> {
    await this.ensureLoaded();
    return this.serial(async () => {
      if (!this.active) throw new ToolError("NOT_FOUND", "Tidak ada workplan aktif untuk di-handoff.");
      if (input.taskId && input.taskId !== this.active.id) {
        throw new ToolError("NOT_FOUND", "task_id tidak cocok dengan workplan aktif.", { activeTaskId: this.active.id });
      }
      const wp = this.active;
      if (wp.assignedAgent && wp.assignedAgent !== input.fromAgent && isAuthenticatedAgentId(wp.assignedAgent)) {
        throw new ToolError("WORKPLAN_ASSIGNED", `Hanya agent ${wp.assignedAgent} yang dapat menyerahkan workplan ini.`, { assignedAgent: wp.assignedAgent });
      }
      const toAgent = clip(input.toAgent, 100);
      if (!toAgent || toAgent === input.fromAgent) throw new ToolError("INVALID_ARGUMENT", "Agent tujuan handoff harus berbeda dari agent saat ini.");
      const now = new Date().toISOString();
      wp.assignmentHistory ??= [];
      wp.assignmentHistory.push({
        at: now,
        fromAgent: clip(input.fromAgent, 100),
        toAgent,
        note: input.note ? clip(input.note, 240) : undefined,
      });
      if (wp.assignmentHistory.length > 50) wp.assignmentHistory.splice(0, wp.assignmentHistory.length - 50);
      wp.lastAgent = clip(input.fromAgent, 100);
      wp.assignedAgent = toAgent;
      wp.status = "paused";
      wp.freezeReason = "agent_paused";
      wp.nextAction = input.note ? clip(input.note, 300) : wp.nextAction;
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      this.pushTimelineLocked("handoff_workplan", `Diserahkan dari ${input.fromAgent} ke ${toAgent}`, true);
      this.clearIdleTimer();
      this.cancelFlushTimer();
      await this.writeActiveLocked();
      this.emitUpdated();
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
      if (!this.active) {
        throw new ToolError("NOT_FOUND", "sesi tugas tidak ditemukan (sudah diakhiri atau begin_task belum dipanggil)", { hint: "Panggil begin_task di awal tugas; end_task hanya sekali per sesi." });
      }
      if (input.taskId && input.taskId !== this.active.id) {
        throw new ToolError("NOT_FOUND", `sesi tugas '${input.taskId}' tidak ditemukan (sudah diakhiri atau milik project lain)`, { activeTaskId: this.active.id });
      }
      const wp = this.active;
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent && isAuthenticatedAgentId(wp.assignedAgent)) {
        throw new ToolError("WORKPLAN_ASSIGNED", `Workplan sedang ditugaskan ke agent ${wp.assignedAgent}.`, { assignedAgent: wp.assignedAgent, hint: "Minta handoff_workplan sebelum menyelesaikan workplan ini." });
      }
      if (input.agent && wp.assignedAgent && input.agent !== wp.assignedAgent) {
        wp.assignmentHistory ??= [];
        wp.assignmentHistory.push({ at: new Date().toISOString(), fromAgent: wp.assignedAgent, toAgent: input.agent, note: "Migrasi assignment legacy ke principal autentikasi" });
        wp.assignedAgent = clip(input.agent, 100);
      }
      const now = new Date().toISOString();
      wp.status = "completed";
      wp.endedAt = now;
      wp.updatedAt = now;
      wp.lastActivityAt = now;
      wp.freezeReason = undefined;
      wp.guidance = clip(input.guidance, 500);
      if (input.verify) wp.lastVerify = { ...input.verify, at: now };
      this.pushTimelineLocked("end_task", `Selesai: ${wp.label}`, input.verify ? input.verify.ok : true);
      this.history = [...this.history.filter((h) => h.id !== wp.id), wp].slice(-this.config.maxHistory);
      this.active = null;
      this.clearIdleTimer();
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
      this.emitUpdated();
      return structuredClone(wp);
    });
  }

  async freeze(reason: FreezeReason, extra: { diffStat?: string | null; checkpointId?: string | null } = {}): Promise<Workplan | null> {
    this.clearIdleTimer();
    this.cancelFlushTimer();
    return this.serial(async () => {
      if (!this.active) return null;
      if (this.active.status === "completed" || this.active.status === "aborted") return null;
      const now = new Date().toISOString();
      const targetStatus: WorkplanStatus = reason === "idle_timeout" || reason === "server_shutdown" ? "interrupted" : "paused";
      // Jangan menurunkan status "interrupted" yang sudah tercatat sebelumnya saat shutdown berikutnya.
      if (!(this.active.status === "interrupted" && reason === "server_shutdown")) {
        this.active.status = targetStatus;
        this.active.freezeReason = reason;
      }
      if (extra.diffStat !== undefined) this.active.freezeDiffStat = extra.diffStat ? clip(extra.diffStat, 2000) : null;
      if (extra.checkpointId) this.active.freezeCheckpointId = extra.checkpointId;
      this.active.updatedAt = now;
      await this.writeActiveLocked();
      await this.syncLegacyHandoff(this.active);
      this.emitUpdated();
      return structuredClone(this.active);
    });
  }

  /** Hentikan timer (untuk cleanup test/shutdown setelah freeze). */
  dispose() {
    this.clearIdleTimer();
    this.cancelFlushTimer();
  }

  // ---- Auto-capture server-side (nol usaha dari model) ----

  private pushTimelineLocked(tool: string, summary: string, ok: boolean) {
    if (!this.active) return;
    this.active.recentTimeline.push({ at: new Date().toISOString(), tool, summary: clip(summary, MAX_SUMMARY_CHARS), ok });
    if (this.active.recentTimeline.length > MAX_TIMELINE) {
      this.active.recentTimeline.splice(0, this.active.recentTimeline.length - MAX_TIMELINE);
    }
  }

  recordTool(tool: string, summary: string, ok: boolean, addToTimeline = true, agentId?: string) {
    if (!this.active) return;
    if (this.active.status !== "in_progress") return;
    if (agentId && this.active.assignedAgent && agentId !== this.active.assignedAgent) return;
    const now = new Date().toISOString();
    this.active.lastActivityAt = now;
    this.active.updatedAt = now;
    if (addToTimeline) this.pushTimelineLocked(tool, summary, ok);
    this.resetIdleTimer();
    this.scheduleFlush();
  }

  recordFileChanged(relPosix: string, agentId?: string) {
    if (!this.active || !relPosix) return;
    if (this.active.status !== "in_progress") return;
    if (agentId && this.active.assignedAgent && agentId !== this.active.assignedAgent) return;
    if (!this.active.touchedFiles.includes(relPosix)) this.active.touchedFiles.push(relPosix);
    const activeStep = this.active.steps.find((s) => s.status === "in_progress");
    if (activeStep && !activeStep.touchedFiles.includes(relPosix)) {
      activeStep.touchedFiles.push(relPosix);
      activeStep.updatedAt = new Date().toISOString();
    }
    this.active.updatedAt = new Date().toISOString();
    this.scheduleFlush();
  }

  recordCommand(cmd: string, exitCode: number | null, status: string, agentId?: string) {
    if (!this.active) return;
    if (this.active.status !== "in_progress") return;
    if (agentId && this.active.assignedAgent && agentId !== this.active.assignedAgent) return;
    const now = new Date().toISOString();
    this.active.lastCommand = { cmd: clip(cmd, 200), exitCode, status, at: now };
    this.active.updatedAt = now;
    this.scheduleFlush();
  }

  recordVerify(level: string, ok: boolean, summary: string, diagnostics?: { file: string; line: number; message: string }[]) {
    if (!this.active) return;
    if (this.active.status !== "in_progress" && this.active.status !== "paused" && this.active.status !== "interrupted") return;
    const now = new Date().toISOString();
    this.active.lastVerify = { level, ok, at: now, summary: clip(summary, 300) };
    if (diagnostics) {
      this.active.lastDiagnostics = diagnostics.slice(0, MAX_DIAGNOSTICS).map((d) => ({
        file: d.file,
        line: d.line,
        message: clip(d.message, 200),
      }));
    }
    this.active.updatedAt = now;
    this.scheduleFlush();
  }

  // ---- Formatter untuk MCP ----

  formatBanner(): string | null {
    const wp = this.active;
    if (!wp) return null;
    const c = stepCounts(wp.steps);
    const prog = c.total ? `${c.done}/${c.total} step selesai` : `${wp.touchedFiles.length} file tersentuh`;
    const verifyTxt = wp.lastVerify ? `verify=${wp.lastVerify.ok ? "ok" : "failed"}` : "verify=belum";
    return `⚠️ WORKPLAN AKTIF PROJECT INI (${this.projectName}): "${wp.label}" [status=${wp.status}, ${prog}, terakhir aktif ${relativeAge(wp.lastActivityAt)}, ${verifyTxt}]. Panggil resume_task sebelum memulai pekerjaan baru.`;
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

  formatSummary(): string {
    const lines: string[] = [];
    if (this.active) {
      const c = stepCounts(this.active.steps);
      lines.push(`# Workplan AKTIF (${this.projectName}): ${this.active.label}`);
      lines.push(`task_id: ${this.active.id} | status: ${this.active.status}${this.active.freezeReason ? ` (${this.active.freezeReason})` : ""} | progres: ${c.done}/${c.total}`);
      lines.push(`Dibuat oleh: ${this.active.createdByAgent ?? "legacy/unknown"} | Ditugaskan ke: ${this.active.assignedAgent ?? "belum ditentukan"}`);
      lines.push(`File tersentuh (${this.active.touchedFiles.length}): ${this.active.touchedFiles.join(", ") || "(tidak ada)"}`);
      if (this.active.nextAction) lines.push(`Aksi berikutnya: ${this.active.nextAction}`);
      lines.push("Panggil resume_task untuk melanjutkan workplan aktif ini.");
    }
    if (this.history.length) {
      const last = this.history[this.history.length - 1]!;
      lines.push(`${this.active ? "\n" : ""}# Handoff selesai terakhir (${this.projectName}): ${last.label}`);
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
