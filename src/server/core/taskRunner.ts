import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import treeKill from "tree-kill";
import type { TaskDef } from "../config/schema.js";
import { RingBuffer } from "../util/ringBuffer.js";
import { redactSecrets } from "../util/redact.js";
import type { EventBus } from "../util/eventBus.js";
import { ToolError } from "./pathGuard.js";
import { parseDiagnostics, type Diagnostic } from "./parsers/index.js";
import { buildWindowsCmdLine, freshEnv, resolveCommand } from "./commandEnv.js";
import { createHash } from "node:crypto";

export interface Job {
  id: string;
  task: string;
  status: "running" | "done" | "failed" | "timeout" | "cancelled";
  exitCode: number | null;
  startedAt: string;
  durationMs?: number;
  output: RingBuffer;
  diagnostics: Diagnostic[];
  promise: Promise<Job>;
  child?: ChildProcess;
  parser?: string;
  /** Pemilik job untuk isolasi terminal per agent. */
  agentId?: string;
  agentLabel?: string;
  projectId?: string;
}

export interface JobOwner {
  id: string;
  label?: string;
  projectId?: string;
}

const ARG_RE = /^[A-Za-z0-9._\-/:=+@ ]{1,200}$/;

function safeEncodeURIComponent(s: string): string {
  try {
    return encodeURIComponent(s);
  } catch {
    return s;
  }
}

const CLEAN_ENV_KEEP = new Set([
  // Eksekusi & sistem
  "path", "pathext", "systemroot", "windir", "temp", "tmp", "comspec", "os",
  "number_of_processors", "processor_architecture", "processor_identifier",
  "processor_level", "processor_revision", "psmodulepath",
  // Profil & direktori konfigurasi/cache user (wajib agar keyring/config CLI seperti gh, git, npm, dll. cocok dengan terminal device)
  "home", "userprofile", "homedrive", "homepath",
  "appdata", "localappdata", "programdata", "allusersprofile", "public",
  "programfiles", "programfiles(x86)", "programw6432",
  "commonprogramfiles", "commonprogramfiles(x86)", "commonprogramw6432",
  "username", "userdomain", "userdomain_roamingprofile", "computername",
  "xdg_config_home", "xdg_cache_home", "xdg_data_home", "xdg_state_home",
  "gh_config_dir", "gh_host",
  // Git / SSH non-secret
  "git_config_global", "git_config_system", "git_config_nosystem", "git_ssh", "git_ssl_cainfo", "ssh_auth_sock",
  // Toolchain non-secret
  "gopath", "goroot", "cargo_home", "rustup_home", "java_home", "dotnet_root",
  "pnpm_home", "nvm_home", "nvm_symlink", "pyenv", "virtual_env", "conda_prefix",
  "npm_config_cache", "pip_cache_dir",
  // Locale & terminal
  "lang", "lc_all", "lc_ctype", "tz", "term", "colorterm", "no_color", "force_color",
]);

export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Di Windows pakai PATH registry terbaru, bukan PATH basi milik proses server
  // (tool yang baru di-install setelah server jalan harus langsung terlihat).
  const src = freshEnv(env);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (!CLEAN_ENV_KEEP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out.NODE_ENV = env.NODE_ENV ?? "development";
  out.CI = "1";
  // Buang *_TOKEN/*_KEY/*SECRET*/AWS_* secara eksplisit (lapisan kedua bila allowlist berubah).
  for (const k of Object.keys(out)) {
    if (/TOKEN|SECRET|_KEY$|^AWS_/i.test(k)) delete out[k];
  }
  return out;
}

/** Spawn shell eksplisit untuk run_shell (cmd.exe di Windows, /bin/sh di POSIX). */
export function portableSpawnShell(command: string, opts: Parameters<typeof spawn>[2]) {
  if (process.platform === "win32") return spawn("cmd.exe", ["/d", "/s", "/c", command], opts);
  return spawn("/bin/sh", ["-c", command], opts);
}

export function portableSpawn(cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) {
  if (process.platform === "win32") {
    // Resolve lewat PATH+PATHEXT (spawn tanpa shell tidak mengenal npm/npx.cmd),
    // lalu .cmd/.bat dijalankan lewat cmd.exe dengan quoting penuh.
    const pathValue = (opts.env?.PATH as string | undefined) || (opts.env?.Path as string | undefined) || "";
    const resolved = resolveCommand(cmd, pathValue) ?? cmd;
    if (/\.(cmd|bat)$/i.test(resolved)) {
      // BatBadBut: \" tidak dipahami cmd.exe — argumen berkutip/newline untuk shim
      // .cmd/.bat bisa keluar dari kutip dan menyuntikkan perintah. Tolak fail-closed.
      if (args.some((a) => /["\r\n]/.test(a))) {
        throw new ToolError("TASK_NOT_ALLOWED", "argumen berisi kutip ganda/newline tidak didukung untuk shim .cmd/.bat di Windows", {
          hint: "Pecah argumen kompleks, atau jalankan lewat run_shell dengan quoting eksplisit bila memang disengaja.",
        });
      }
      // cmd.exe /s: bungkus seluruh baris dalam SATU pasang kutip dan kirim verbatim
      // (tanpa itu Node men-escape kutip menjadi \" yang tidak dipahami cmd.exe).
      const line = buildWindowsCmdLine(resolved, args);
      return spawn("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...opts, windowsVerbatimArguments: true });
    }
    return spawn(resolved, args, opts);
  }
  return spawn(cmd, args, opts);
}

export class TaskRunner {
  private jobs = new Map<string, Job>();
  private activeByTask = new Map<string, string>();
  private executionGuard: () => void = () => {};

  /** Recheck the kill switch at the last synchronous point before every child spawn. */
  setExecutionGuard(guard: () => void): void { this.executionGuard = guard; }

  private ownerProvider: () => JobOwner | undefined = () => undefined;

  /** Pemilik job (agent pemanggil) untuk isolasi terminal & dedupe per agent. */
  setOwnerProvider(provider: () => JobOwner | undefined): void { this.ownerProvider = provider; }

  private currentOwner(): JobOwner | undefined {
    try { return this.ownerProvider(); } catch { return undefined; }
  }
  lastDiagnostics: Diagnostic[] = [];
  constructor(
    private root: string,
    private tasks: Record<string, TaskDef>,
    private bus: EventBus,
    private maxOutputBytes = 1_048_576,
    private vaultResolve?: (spec: Record<string, string> | undefined) => Record<string, string>,
  ) {}

  /** Resolve env tambahan (referensi vault: diselesaikan server; model tidak melihat nilainya). */
  private resolveEnvExtra(spec?: Record<string, string>): Record<string, string> {
    if (!spec || !Object.keys(spec).length) return {};
    if (!this.vaultResolve) {
      if (Object.values(spec).some((v) => v.startsWith("vault:"))) {
        throw new ToolError("TASK_NOT_ALLOWED", "env merujuk vault: tetapi vault server tidak tersedia");
      }
      return { ...spec };
    }
    return this.vaultResolve(spec);
  }

  listTasks() {
    return Object.entries(this.tasks).map(([name, d]) => ({
      name,
      cmd: d.cmd,
      args: d.args,
      timeoutMs: d.timeoutMs ?? 300_000,
      parser: d.parser ?? "none",
      policy: d.policy ?? "allow",
      description: d.description ?? "",
      argsSchema: d.argsSchema ?? {},
    }));
  }

  getJob(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Job yang proses anaknya masih hidup; dipakai sebagai guard sebelum pindah root. */
  runningJobs(agentId?: string): { id: string; task: string; agentId?: string; agentLabel?: string }[] {
    return [...this.jobs.values()]
      .filter((job) => job.child?.exitCode === null && job.child?.signalCode === null)
      .filter((job) => !agentId || !job.agentId || job.agentId === agentId)
      .map(({ id, task, agentId: aId, agentLabel }) => ({ id, task, ...(aId ? { agentId: aId } : {}), ...(agentLabel ? { agentLabel } : {}) }));
  }

  /**
   * Snapshot hemat-token tanpa kehilangan akar error:
   * - since=0 & output <= 8000 char -> kirim utuh.
   * - since=0 & output > 8000 char  -> kirim HEAD (2500 char awal, agar stack trace/error pertama
   *                                    tetap terlihat) + penanda ringkas + TAIL (5500 char akhir).
   * - since>0                       -> paging berurutan maks 8000 char per panggilan (nextOffset).
   * Diagnostics terstruktur selalu disertakan penuh.
   */
  snapshot(job: Job, since = 0) {
    const full = job.output.text();
    const PAGE = 8000;
    const HEAD = 2500;
    const TAIL = PAGE - HEAD;
    let output: string;
    let nextOffset: number;
    let truncated = false;
    // Offset `since` dari respons sebelumnya bisa bergeser bila ring buffer
    // membuang chunk lama (droppedChars) — koreksi ke jendela yang masih ada.
    const dropped = job.output.droppedChars;
    const effectiveSince = since > 0 && since < dropped ? dropped : since;
    const offsetAdjusted = effectiveSince !== since;
    if (since > 0) {
      output = full.slice(effectiveSince, effectiveSince + PAGE);
      nextOffset = effectiveSince + output.length;
      truncated = nextOffset < full.length;
    } else if (full.length > PAGE) {
      const omitted = full.length - PAGE;
      output = `${full.slice(0, HEAD)}\n\n…[${omitted} karakter tengah dipangkas; gunakan get_task_output dengan since=${HEAD} untuk membaca bagian tengah]…\n\n${full.slice(-TAIL)}`;
      nextOffset = full.length;
      truncated = true;
    } else {
      output = full;
      nextOffset = full.length;
    }
    return {
      job_id: job.id,
      task: job.task,
      ...(job.agentId ? { agentId: job.agentId } : {}),
      ...(job.agentLabel ? { agentLabel: job.agentLabel } : {}),
      ...(job.projectId ? { projectId: job.projectId } : {}),
      status: job.status,
      exitCode: job.exitCode,
      durationMs: job.durationMs,
      startedAt: job.startedAt,
      output,
      outputBytes: full.length,
      truncated,
      nextOffset,
      ...(offsetAdjusted ? { offsetAdjusted: true, droppedChars: dropped } : {}),
      diagnostics: job.diagnostics,
    };
  }

  validateArgs(def: TaskDef, args: Record<string, string> = {}): string[] {
    const extra: string[] = [];
    const schema = def.argsSchema ?? {};
    for (const [k, v] of Object.entries(args ?? {})) {
      if (!(k in schema)) throw new ToolError("TASK_NOT_ALLOWED", `argumen '${k}' tidak diizinkan untuk task ini`, { hint: `Argumen yang diizinkan: ${Object.keys(schema).join(", ") || "(tidak ada)"}` });
      if (typeof v !== "string" || !ARG_RE.test(v)) throw new ToolError("TASK_NOT_ALLOWED", `nilai argumen '${k}' mengandung karakter terlarang: ${JSON.stringify(v)}`);
      extra.push(v);
    }
    return extra;
  }

  /** Mulai job; bila <= waitSeconds selesai -> snapshot done, selain itu snapshot running + job_id. */
  async run(task: string, args: Record<string, string> = {}, waitSeconds = 55, beforeSpawn?: () => void): Promise<Record<string, unknown>> {
    const def = this.tasks[task];
    if (!def) throw new ToolError("TASK_NOT_ALLOWED", `task '${task}' tidak ada di allowlist`, { hint: `Task tersedia: ${Object.keys(this.tasks).join(", ") || "(kosong — daftarkan dulu dengan register_task, atau tulis devbridge.config.json di root project)"}` });
    const extra = this.validateArgs(def, args);
    // Dedupe hanya untuk task+args yang SAMA PERSIS dari agent yang sama —
    // args berbeda atau agen berbeda harus job baru (isolasi terminal).
    const dedupeKey = `${this.currentOwner()?.id ?? "static:shared"}:${task}:${createHash("sha256").update(JSON.stringify(extra)).digest("hex").slice(0, 12)}`;
    const activeId = this.activeByTask.get(dedupeKey);
    if (activeId) {
      const active = this.jobs.get(activeId);
      if (active && active.status === "running") {
        return { ...this.snapshot(active), note: "task dengan argumen yang sama sudah berjalan; job_id aktif dikembalikan" };
      }
      this.activeByTask.delete(dedupeKey);
    }
    const envExtra = this.resolveEnvExtra(def.env);
    const job = this.startJob(task, def, extra, { dedupeKey, envExtra, secrets: Object.values(envExtra).filter((v) => v.length >= 4), beforeSpawn });
    const waitMs = Math.max(0, Math.min(waitSeconds, 60)) * 1000;
    if (waitMs > 0) {
      const raced = await Promise.race([job.promise.then(() => "done" as const), new Promise<"running">((r) => setTimeout(() => r("running"), waitMs))]);
      if (raced === "running") return { ...this.snapshot(job), note: "masih berjalan; poll get_task_output dengan job_id ini (Cloudflare memutus respons >~100 dtk)" };
    }
    return this.snapshot(job);
  }

  /**
   * Eksekusi langsung TANPA allowlist (keputusan pemilik: agent menjalankan apa pun
   * sesuai rencana tanpa registrasi). argv: spawn langsung tanpa shell.
   * shellCommand: lewat shell sistem (cmd.exe/sh) untuk pipeline/redirect.
   * Job-nya sama persis dengan run_task: snapshot/get_task_output/cancel_task berlaku.
   */
  async runAdHoc(spec: { cmd?: string; args?: string[]; shellCommand?: string; timeoutMs?: number; env?: Record<string, string> }, waitSeconds = 55, beforeSpawn?: () => void): Promise<Record<string, unknown>> {
    const isShell = !!spec.shellCommand;
    if (!isShell) {
      if (!spec.cmd || !spec.cmd.trim() || spec.cmd.length > 500 || spec.cmd.includes("\0")) throw new ToolError("TASK_NOT_ALLOWED", "cmd kosong/melebihi batas");
      for (const a of spec.args ?? []) {
        if (typeof a !== "string" || a.length > 8000 || a.includes("\0")) throw new ToolError("TASK_NOT_ALLOWED", `argumen tidak valid: ${JSON.stringify(String(a).slice(0, 80))}`);
      }
    } else if (!spec.shellCommand!.trim() || spec.shellCommand!.length > 8000 || spec.shellCommand!.includes("\0")) {
      throw new ToolError("TASK_NOT_ALLOWED", "command shell kosong/melebihi batas 8000 karakter");
    }
    const label = isShell ? `shell: ${spec.shellCommand!.slice(0, 60)}` : `${spec.cmd} ${(spec.args ?? []).join(" ")}`.trim();
    const def: TaskDef = {
      cmd: spec.cmd ?? "",
      args: spec.args ?? [],
      timeoutMs: Math.min(Math.max(spec.timeoutMs ?? 300_000, 1000), 86_400_000),
      parser: /\b(tsc|typecheck)\b/i.test(label) ? "tsc" : "none",
    };
    const envExtra = this.resolveEnvExtra(spec.env);
    const job = this.startJob(label, def, [], {
      cmd: spec.cmd,
      args: spec.args ?? [],
      shellCommand: spec.shellCommand,
      displayName: label,
      envExtra,
      secrets: Object.values(envExtra).filter((v) => v.length >= 4),
      beforeSpawn,
    });
    const waitMs = Math.max(0, Math.min(waitSeconds, 60)) * 1000;
    if (waitMs > 0) {
      const raced = await Promise.race([job.promise.then(() => "done" as const), new Promise<"running">((r) => setTimeout(() => r("running"), waitMs))]);
      if (raced === "running") return { ...this.snapshot(job), command: label, note: "masih berjalan; poll get_task_output dengan job_id ini" };
    }
    return { ...this.snapshot(job), command: label };
  }

  /** Buang job selesai tertua agar map jobs tidak tumbuh tanpa batas. */
  private pruneJobs() {
    const MAX_JOBS = 100;
    const MAX_FINISHED = 50;
    if (this.jobs.size <= MAX_JOBS) return;
    let finished = [...this.jobs.values()].filter((j) => j.status !== "running");
    finished.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const j of finished) {
      if (this.jobs.size <= MAX_FINISHED) break;
      this.jobs.delete(j.id);
    }
  }

  private startJob(task: string, def: TaskDef, extraArgs: string[], override?: { cmd?: string; args?: string[]; shellCommand?: string; displayName?: string; dedupeKey?: string; envExtra?: Record<string, string>; secrets?: string[]; beforeSpawn?: () => void }): Job {
    this.pruneJobs();
    const id = randomUUID();
    const activeKey = override?.dedupeKey ?? task;
    const output = new RingBuffer(this.maxOutputBytes);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const timeoutMs = def.timeoutMs ?? 300_000;
    const spawnOpts: Parameters<typeof spawn>[2] = {
      cwd: this.root,
      shell: false,
      detached: process.platform !== "win32",
      env: { ...cleanEnv(process.env), ...(override?.envExtra ?? {}) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    };
    this.executionGuard();
    override?.beforeSpawn?.();
    const child = override?.shellCommand
      ? portableSpawnShell(override.shellCommand, spawnOpts)
      : portableSpawn(override?.cmd ?? def.cmd, override?.args ?? [...def.args, ...extraArgs], spawnOpts);
    const owner = this.currentOwner();
    const job: Job = {
      id, task, status: "running", exitCode: null, startedAt, output,
      diagnostics: [], parser: def.parser, child,
      ...(owner?.id ? { agentId: owner.id } : {}),
      ...(owner?.label ? { agentLabel: owner.label } : {}),
      ...(owner?.projectId ? { projectId: owner.projectId } : {}),
      promise: Promise.resolve(undefined as unknown as Job),
    };
    this.jobs.set(id, job);
    this.activeByTask.set(activeKey, id);
    this.bus.emitEvent({ type: "task.started", jobId: id, task, ...(job.agentId ? { agentId: job.agentId } : {}), ...(job.agentLabel ? { agentLabel: job.agentLabel } : {}), ...(job.projectId ? { projectId: job.projectId } : {}) });

    const timer = setTimeout(() => {
      if (job.status === "running") {
        job.status = "timeout";
        this.killChild(job, "SIGTERM");
        setTimeout(() => this.killChild(job, "SIGKILL"), 5000).unref?.();
      }
    }, timeoutMs);
    timer.unref?.(); // timer job tidak boleh menahan proses saat shutdown

    // Nilai secret hasil resolve vault: diganti literalnya dari output (termasuk
    // varian URL-encoded/base64) — regex statis saja tidak menangkap secret bebas.
    const secretVariants: string[] = [];
    for (const s of override?.secrets ?? []) {
      for (const v of [s, safeEncodeURIComponent(s), Buffer.from(s, "utf8").toString("base64")]) {
        if (v.length >= 4 && !secretVariants.includes(v)) secretVariants.push(v);
      }
    }
    secretVariants.sort((a, b) => b.length - a.length);
    const onData = (d: Buffer) => {
      let text = redactSecrets(d.toString("utf8"));
      for (const v of secretVariants) text = text.split(v).join("[REDACTED_VAULT]");
      output.push(text);
      this.bus.emitEvent({ type: "task.output", jobId: id, task, chunk: text, ...(job.agentId ? { agentId: job.agentId } : {}), ...(job.agentLabel ? { agentLabel: job.agentLabel } : {}), ...(job.projectId ? { projectId: job.projectId } : {}) });
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => {
      output.push(`[spawn error] ${err.message}\n`);
    });
    job.promise = new Promise<Job>((resolve) => {
      child.on("close", (code) => {
        clearTimeout(timer);
        if (job.status === "running") job.status = code === 0 ? "done" : "failed";
        job.exitCode = code;
        job.durationMs = Date.now() - t0;
        job.diagnostics = parseDiagnostics(def.parser, output.text());
        if (def.parser === "tsc") this.lastDiagnostics = job.diagnostics;
        if (this.activeByTask.get(activeKey) === id) this.activeByTask.delete(activeKey);
        this.bus.emitEvent({ type: "task.done", jobId: id, task, exitCode: code, ...(job.agentId ? { agentId: job.agentId } : {}), ...(job.agentLabel ? { agentLabel: job.agentLabel } : {}), ...(job.projectId ? { projectId: job.projectId } : {}) });
        resolve(job);
      });
    });
    return job;
  }

  private killChild(job: Job, signal: string) {
    const pid = job.child?.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      // tree-kill memanggil taskkill tanpa windowsHide -> blink console di Windows.
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
      return;
    }
    try {
      treeKill(pid, signal, () => {});
    } catch {
      try { job.child?.kill(signal as NodeJS.Signals); } catch { /* abaikan */ }
    }
  }

  cancel(jobId: string, agentId?: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return false;
    if (agentId && job.agentId && job.agentId !== agentId) return false;
    job.status = "cancelled";
    this.killChild(job, "SIGTERM");
    setTimeout(() => this.killChild(job, "SIGKILL"), 5000).unref?.();
    return true;
  }

  cancelAll() {
    for (const j of this.jobs.values()) if (j.status === "running") this.cancel(j.id);
  }
}
