import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { BusEvent, UpdateRuntimeStatus } from "../util/eventBus.js";
import type { EventBus } from "../util/eventBus.js";
import { logger } from "../util/logger.js";
import { freshEnv } from "./commandEnv.js";
import { portableSpawn } from "./taskRunner.js";

export interface UpdateStep {
  name: string;
  ok: boolean | null;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  logTail?: string;
}

export interface UpdateState {
  status: UpdateRuntimeStatus;
  message: string;
  currentCommit: string | null;
  lastCheckedAt: string | null;
  lastBuiltAt: string | null;
  lastAppliedAt: string | null;
  pendingApply: boolean;
  autoApplyWhenIdle: boolean;
  blockedReasons: string[];
  canApplyNow: boolean;
  build: { ok: boolean | null; steps: UpdateStep[]; distHash?: string | null; distMtimeMs?: number | null };
  apply: { requestedAt?: string | null; requestedBy?: string | null; mode?: "manual" | "auto" | null };
  tunnelPreserved: true;
}

interface GateSnapshot {
  busy: boolean;
  reasons: string[];
}

interface UpdateManagerOpts {
  root: string;
  bus: EventBus;
  getGate: () => GateSnapshot;
  requestRestart: (reason: string) => Promise<void> | void;
  onState?: (state: UpdateState) => void;
}

function tail(text: string, max = 1200): string {
  const t = String(text ?? "");
  return t.length > max ? t.slice(-max) : t;
}

async function mtimeMs(file: string): Promise<number | null> {
  try { return (await stat(file)).mtimeMs; } catch { return null; }
}

async function distFingerprint(root: string): Promise<{ hash: string | null; mtimeMs: number | null }> {
  // Fingerprint sederhana berbasis mtime+size file dist kunci; cukup untuk deteksi "ada build baru".
  const targets = [
    "dist/server/index.js",
    "dist/server/cli.js",
    "dist/server/http/app.js",
    "dist/server/mcp/buildServer.js",
  ];
  const h = createHash("sha1");
  let any = false;
  let latest: number | null = null;
  for (const rel of targets) {
    try {
      const st = await stat(path.join(root, rel));
      any = true;
      h.update(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}`);
      if (latest == null || st.mtimeMs > latest) latest = st.mtimeMs;
    } catch {
      h.update(`${rel}:missing`);
    }
  }
  return { hash: any ? h.digest("hex").slice(0, 16) : null, mtimeMs: latest };
}

function runCapture(cmd: string, args: string[], cwd: string, timeoutMs = 10 * 60_000): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // portableSpawn menangani shim npm.cmd lewat cmd.exe di Windows — spawn .cmd langsung
    // dengan shell:false ditolak Node modern (spawn EINVAL).
    const child = portableSpawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, env: freshEnv() });
    let stdout = "";
    let stderr = "";
    const cap = (cur: string, chunk: Buffer) => {
      const next = cur + chunk.toString("utf8");
      return next.length > 8000 ? next.slice(-8000) : next;
    };
    child.stdout?.on("data", (d: Buffer) => { stdout = cap(stdout, d); });
    child.stderr?.on("data", (d: Buffer) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 5000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: (stderr + "\n" + String(err?.message ?? err)).trim(), durationMs: Date.now() - t0 });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? null, stdout, stderr, durationMs: Date.now() - t0 });
    });
  });
}

export class UpdateManager {
  private state: UpdateState;
  private checking = false;
  private building = false;
  private applying = false;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private lastRestartRequestAt = 0;
  /** Fingerprint dist yang sedang dimuat/dijalankan worker ini (baseline lokal, bukan commit Git). */
  private appliedDistHash: string | null = null;

  constructor(private opts: UpdateManagerOpts & { onFailure?: (detail: string) => void }) {
    this.state = {
      status: "idle",
      message: "Belum ada update yang diterapkan.",
      currentCommit: null,
      lastCheckedAt: null,
      lastBuiltAt: null,
      lastAppliedAt: null,
      pendingApply: false,
      autoApplyWhenIdle: true,
      blockedReasons: [],
      canApplyNow: false,
      build: { ok: null, steps: [], distHash: null, distMtimeMs: null },
      apply: { requestedAt: null, requestedBy: null, mode: null },
      tunnelPreserved: true,
    };
  }

  snapshot(): UpdateState {
    const gate = this.opts.getGate();
    return {
      ...this.state,
      blockedReasons: gate.reasons,
      canApplyNow: !gate.busy && !this.building && !this.applying && this.state.pendingApply && this.state.build.ok === true,
      build: { ...this.state.build, steps: this.state.build.steps.map((s) => ({ ...s })) },
      apply: { ...this.state.apply },
    };
  }

  private emit() {
    const snap = this.snapshot();
    this.opts.onState?.(snap);
    const e: BusEvent = { type: "update.status", status: snap.status, detail: snap.message, state: snap };
    this.opts.bus.emitEvent(e);
  }

  private setStatus(status: UpdateRuntimeStatus, message: string) {
    this.state.status = status;
    if (status === "failed") {
      const log = this.state.build.steps.find((x) => x.ok === false)?.logTail ?? "";
      const cause = log.split("\n").find((l) => /error/i.test(l))?.trim();
      if (cause) message = `${message} Penyebab: ${cause}`;
      this.opts.onFailure?.(`${message}\n${log.slice(-1500)}`.trim());
    }
    this.state.message = message;
    this.emit();
  }

  start() {
    if (this.idleTimer) return;
    void this.check();
    // Pantau build lokal dari perubahan file dist (tanpa cek commit/git/remote) untuk auto-apply.
    this.idleTimer = setInterval(() => { void this.pollLocalDist(); }, 5000);
    this.idleTimer.unref?.();
  }

  dispose() {
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
  }

  private async localDistStatus(): Promise<{ hash: string | null; mtimeMs: number | null; fresh: boolean }> {
    const fp = await distFingerprint(this.opts.root);
    if (this.appliedDistHash === null && fp.hash) this.appliedDistHash = fp.hash;
    return { ...fp, fresh: !!fp.hash && fp.hash !== this.appliedDistHash };
  }

  /** Deteksi tenang build lokal eksternal tanpa mengubah status UI menjadi "checking". */
  private async pollLocalDist(): Promise<void> {
    if (this.checking || this.building || this.applying) return;
    try {
      const fp = await this.localDistStatus();
      if (fp.fresh && !this.state.pendingApply) {
        this.state.build.distHash = fp.hash;
        this.state.build.distMtimeMs = fp.mtimeMs;
        this.state.build.ok = true;
        this.state.pendingApply = true;
        this.setStatus("ready_to_apply", "Build lokal baru terdeteksi dari perubahan lokal. Siap diterapkan tanpa build ulang.");
      }
      await this.maybeApplyWhenIdle("auto");
    } catch { /* abaikan kegagalan sementara membaca dist */ }
  }

  /** Cek status lokal murni dari fingerprint dist (tanpa git/commit/GitHub). */
  async check(): Promise<UpdateState> {
    if (this.checking) return this.snapshot();
    this.checking = true;
    this.setStatus("checking", "Memeriksa build lokal…");
    try {
      const fp = await this.localDistStatus();
      this.state.build.distHash = fp.hash;
      this.state.build.distMtimeMs = fp.mtimeMs;
      this.state.lastCheckedAt = new Date().toISOString();
      if (fp.fresh || (this.state.pendingApply && this.state.build.ok === true)) {
        this.state.build.ok = true;
        this.state.pendingApply = true;
        this.setStatus("ready_to_apply", "Build lokal terdeteksi dan siap diterapkan tanpa build ulang.");
        void this.maybeApplyWhenIdle("auto");
      } else if (!this.building && !this.applying) {
        this.state.pendingApply = false;
        this.setStatus("idle", fp.hash ? `Build lokal sudah sesuai dengan worker aktif (${new Date(fp.mtimeMs ?? 0).toLocaleString("id-ID")}).` : "Belum ada build dist terdeteksi.");
      }
    } finally {
      this.checking = false;
      this.emit();
    }
    return this.snapshot();
  }

  /**
   * Build & Terapkan lokal (tanpa git/GitHub/commit):
   * - Bila file dist di disk sudah lebih baru daripada yang dijalankan worker (mis. npm run build
   *   baru saja selesai), LANGSUNG terapkan tanpa menjalankan npm run build ulang.
   * - Bila belum ada dist baru, jalankan npm run build lalu terapkan.
   * - Bila ada task/chat berjalan, tahan (pendingApply) sampai idle.
   */
  async buildAndApply(requestedBy = "ui"): Promise<UpdateState> {
    if (this.building || this.applying) return this.snapshot();
    const hadPendingDistHash = this.state.pendingApply && this.state.build.ok === true ? this.state.build.distHash : null;
    this.building = true;
    this.state.pendingApply = false;
    this.state.build = { ok: null, steps: [] };
    this.state.apply = { requestedAt: new Date().toISOString(), requestedBy, mode: "manual" };

    const steps: UpdateStep[] = [];
    const runStep = async (name: string, cmd: string, args: string[]) => {
      const step: UpdateStep = { name, ok: null, startedAt: new Date().toISOString() };
      steps.push(step);
      this.state.build.steps = [...steps];
      this.emit();
      const r = await runCapture(cmd, args, this.opts.root, 15 * 60_000);
      step.ok = r.ok;
      step.exitCode = r.code;
      step.durationMs = r.durationMs;
      step.endedAt = new Date().toISOString();
      step.logTail = tail((r.stdout + "\n" + r.stderr).trim());
      this.state.build.steps = [...steps];
      this.emit();
      return r;
    };

    try {
      const current = await this.localDistStatus();
      const alreadyBuilt = current.fresh || (current.hash && hadPendingDistHash === current.hash);
      if (alreadyBuilt) {
        this.setStatus("ready_to_apply", "Build lokal sudah selesai sebelumnya — menerapkan langsung tanpa npm run build ulang.");
        const nowIso = new Date().toISOString();
        this.state.lastBuiltAt = new Date(current.mtimeMs ?? Date.now()).toISOString();
        this.state.build = {
          ok: true,
          distHash: current.hash,
          distMtimeMs: current.mtimeMs,
          steps: [{ name: "Build lokal sudah tersedia (build ulang dilewati)", ok: true, startedAt: nowIso, endedAt: nowIso, durationMs: 0 }],
        };
      } else {
        this.setStatus("building", "Belum ada dist baru — menjalankan build lokal (npm run build)…");
        const build = await runStep("npm run build", "npm", ["run", "build"]);
        this.state.lastBuiltAt = new Date().toISOString();
        const fp = await distFingerprint(this.opts.root);
        this.state.build.distHash = fp.hash;
        this.state.build.distMtimeMs = fp.mtimeMs;
        this.state.build.ok = build.ok;

        if (!build.ok) {
          this.state.pendingApply = false;
          this.setStatus("failed", "Build gagal. Update tidak diterapkan (worker lama tetap jalan, tunnel tetap aktif).");
          return this.snapshot();
        }
      }

      this.state.pendingApply = true;
      const gate = this.opts.getGate();
      if (gate.busy) {
        this.setStatus("waiting_idle", `Build siap. Menunggu semua task selesai sebelum menerapkan update (${gate.reasons.join(", ")}).`);
      } else {
        await this.applyPending("manual");
      }
      return this.snapshot();
    } catch (e) {
      this.state.build.ok = false;
      this.state.pendingApply = false;
      this.setStatus("failed", `Update gagal: ${String((e as Error)?.message ?? e)}`);
      return this.snapshot();
    } finally {
      this.building = false;
      this.emit();
    }
  }

  /** Minta apply build yang sudah siap (tanpa build ulang). */
  async applyReady(requestedBy = "ui"): Promise<UpdateState> {
    if (!this.state.pendingApply || this.state.build.ok !== true) {
      await this.check();
    }
    if (!this.state.pendingApply || this.state.build.ok !== true) {
      this.setStatus(this.state.status, "Belum ada build sukses yang menunggu diterapkan.");
      return this.snapshot();
    }
    this.state.apply = { ...this.state.apply, requestedAt: new Date().toISOString(), requestedBy, mode: "manual" };
    return this.applyPending("manual");
  }

  private async maybeApplyWhenIdle(mode: "auto" | "manual") {
    if (!this.state.pendingApply || this.state.build.ok !== true) return;
    if (this.building || this.applying) return;
    if (mode === "auto" && !this.state.autoApplyWhenIdle) return;
    const gate = this.opts.getGate();
    if (gate.busy) {
      if (this.state.status !== "waiting_idle") {
        this.setStatus("waiting_idle", `Build siap. Menunggu semua task selesai sebelum menerapkan update (${gate.reasons.join(", ")}).`);
      } else {
        this.emit();
      }
      return;
    }
    await this.applyPending(mode);
  }

  private async applyPending(mode: "auto" | "manual") {
    if (this.applying) return this.snapshot();
    const gate = this.opts.getGate();
    if (gate.busy) {
      this.setStatus("waiting_idle", `Menunggu semua task selesai sebelum menerapkan update (${gate.reasons.join(", ")}).`);
      return this.snapshot();
    }
    if (!this.state.pendingApply || this.state.build.ok !== true) return this.snapshot();
    const now = Date.now();
    if (now - this.lastRestartRequestAt < 4000) return this.snapshot();

    this.applying = true;
    this.state.apply.mode = mode;
    this.setStatus("restarting", "Menerapkan update: me-restart worker server (tunnel tetap aktif)…");
    try {
      this.lastRestartRequestAt = now;
      this.state.lastAppliedAt = new Date().toISOString();
      this.state.pendingApply = false;
      this.appliedDistHash = this.state.build.distHash ?? this.appliedDistHash;
      this.emit();
      await new Promise((r) => setTimeout(r, 350));
      await this.opts.requestRestart(`Local Build & Apply (${mode})`);
      this.setStatus("applied", "Perintah restart worker dikirim. Tunnel tetap aktif.");
    } catch (e) {
      this.state.pendingApply = true; // masih siap diterapkan
      this.setStatus("failed", `Gagal me-restart worker: ${String((e as Error)?.message ?? e)}`);
      logger.error({ err: e }, "update apply failed");
    } finally {
      this.applying = false;
      this.emit();
    }
    return this.snapshot();
  }

  setAutoApplyWhenIdle(v: boolean) {
    this.state.autoApplyWhenIdle = !!v;
    if (this.state.autoApplyWhenIdle) void this.maybeApplyWhenIdle("auto");
    this.emit();
    return this.snapshot();
  }
}


