import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import treeKill from "tree-kill";
import type { TaskDef } from "../config/schema.js";
import { RingBuffer } from "../util/ringBuffer.js";
import { redactSecrets } from "../util/redact.js";
import type { EventBus } from "../util/eventBus.js";
import { ToolError } from "./pathGuard.js";
import { parseDiagnostics, type Diagnostic } from "./parsers/index.js";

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
}

const ARG_RE = /^[A-Za-z0-9._\-/:=+@ ]{1,200}$/;

export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG", "LC_ALL", "ComSpec", "NUMBER_OF_PROCESSORS"];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  out.NODE_ENV = env.NODE_ENV ?? "development";
  out.CI = "1";
  // Buang *_TOKEN/*_KEY/*SECRET*/AWS_* secara eksplisit (sudah tidak ikut karena allowlist di atas,
  // tetap dijaga bila daftar keep berubah).
  for (const k of Object.keys(out)) {
    if (/TOKEN|SECRET|_KEY$|^AWS_/i.test(k)) delete out[k];
  }
  return out;
}

function quoteWinArg(a: string): string {
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

/** Spawn portabel: di Windows `.cmd` harus lewat cmd.exe karena CreateProcess tidak bisa menjalankannya langsung. */
/** Spawn shell eksplisit untuk run_shell (cmd.exe di Windows, /bin/sh di POSIX). */
export function portableSpawnShell(command: string, opts: Parameters<typeof spawn>[2]) {
  if (process.platform === "win32") return spawn("cmd.exe", ["/d", "/s", "/c", command], opts);
  return spawn("/bin/sh", ["-c", command], opts);
}

export function portableSpawn(cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) {
  if (process.platform === "win32" && /\.cmd$/i.test(cmd)) {
    const line = [cmd, ...args].map(quoteWinArg).join(" ");
    return spawn("cmd.exe", ["/d", "/s", "/c", line], opts);
  }
  return spawn(cmd, args, opts);
}

export class TaskRunner {
  private jobs = new Map<string, Job>();
  private activeByTask = new Map<string, string>();
  lastDiagnostics: Diagnostic[] = [];
  constructor(
    private root: string,
    private tasks: Record<string, TaskDef>,
    private bus: EventBus,
    private maxOutputBytes = 1_048_576,
  ) {}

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

  /**
   * Snapshot hemat-token: output hanya dikirim SATU kali (bukan penuh + tail duplikat).
   * since=0  -> hanya 8000 char terakhir (tail) + outputBytes agar agent tahu totalnya.
   * since>0  -> increment dari offset itu, maks 8000 char per panggilan (bisa di-page
   *             dengan nextOffset). Diagnostics terstruktur selalu disertakan penuh
   *             karena ukurannya kecil dan justru itu yang dibutuhkan agent.
   */
  snapshot(job: Job, since = 0) {
    const full = job.output.text();
    const PAGE = 8000;
    let output: string;
    let nextOffset: number;
    let truncated = false;
    if (since > 0) {
      output = full.slice(since, since + PAGE);
      nextOffset = since + output.length;
      truncated = nextOffset < full.length;
    } else {
      output = full.length > PAGE ? full.slice(-PAGE) : full;
      nextOffset = full.length;
      truncated = full.length > PAGE;
    }
    return {
      job_id: job.id,
      task: job.task,
      status: job.status,
      exitCode: job.exitCode,
      durationMs: job.durationMs,
      startedAt: job.startedAt,
      output,
      outputBytes: full.length,
      truncated,
      nextOffset,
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
  async run(task: string, args: Record<string, string> = {}, waitSeconds = 55): Promise<Record<string, unknown>> {
    const def = this.tasks[task];
    if (!def) throw new ToolError("TASK_NOT_ALLOWED", `task '${task}' tidak ada di allowlist`, { hint: `Task tersedia: ${Object.keys(this.tasks).join(", ") || "(kosong — daftarkan dulu dengan register_task, atau tulis devbridge.config.json di root project)"}` });
    const activeId = this.activeByTask.get(task);
    if (activeId) {
      const active = this.jobs.get(activeId)!;
      return { ...this.snapshot(active), note: "task yang sama sudah berjalan; job_id aktif dikembalikan" };
    }
    const extra = this.validateArgs(def, args);
    const job = this.startJob(task, def, extra);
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
  async runAdHoc(spec: { cmd?: string; args?: string[]; shellCommand?: string; timeoutMs?: number }, waitSeconds = 55): Promise<Record<string, unknown>> {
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
      parser: /tsc/.test(label) ? "tsc" : "none",
    };
    const job = this.startJob(label, def, [], {
      cmd: spec.cmd,
      args: spec.args ?? [],
      shellCommand: spec.shellCommand,
      displayName: label,
    });
    const waitMs = Math.max(0, Math.min(waitSeconds, 60)) * 1000;
    if (waitMs > 0) {
      const raced = await Promise.race([job.promise.then(() => "done" as const), new Promise<"running">((r) => setTimeout(() => r("running"), waitMs))]);
      if (raced === "running") return { ...this.snapshot(job), command: label, note: "masih berjalan; poll get_task_output dengan job_id ini" };
    }
    return { ...this.snapshot(job), command: label };
  }

  private startJob(task: string, def: TaskDef, extraArgs: string[], override?: { cmd?: string; args?: string[]; shellCommand?: string; displayName?: string }): Job {
    const id = randomUUID();
    const output = new RingBuffer(this.maxOutputBytes);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const timeoutMs = def.timeoutMs ?? 300_000;
    const spawnOpts: Parameters<typeof spawn>[2] = {
      cwd: this.root,
      shell: false,
      detached: process.platform !== "win32",
      env: cleanEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    };
    const child = override?.shellCommand
      ? portableSpawnShell(override.shellCommand, spawnOpts)
      : portableSpawn(override?.cmd ?? def.cmd, override?.args ?? [...def.args, ...extraArgs], spawnOpts);
    const job: Job = {
      id, task, status: "running", exitCode: null, startedAt, output,
      diagnostics: [], parser: def.parser, child,
      promise: Promise.resolve(undefined as unknown as Job),
    };
    this.jobs.set(id, job);
    this.activeByTask.set(task, id);
    this.bus.emitEvent({ type: "task.started", jobId: id, task });

    const timer = setTimeout(() => {
      if (job.status === "running") {
        job.status = "timeout";
        this.killChild(job, "SIGTERM");
        setTimeout(() => this.killChild(job, "SIGKILL"), 5000).unref?.();
      }
    }, timeoutMs);
    timer.unref?.(); // timer job tidak boleh menahan proses saat shutdown

    const onData = (d: Buffer) => {
      const text = redactSecrets(d.toString("utf8"));
      output.push(text);
      this.bus.emitEvent({ type: "task.output", jobId: id, task, chunk: text });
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
        if (this.activeByTask.get(task) === id) this.activeByTask.delete(task);
        this.bus.emitEvent({ type: "task.done", jobId: id, task, exitCode: code });
        resolve(job);
      });
    });
    return job;
  }

  private killChild(job: Job, signal: string) {
    const pid = job.child?.pid;
    if (!pid) return;
    try {
      treeKill(pid, signal, () => {});
    } catch {
      try { job.child?.kill(signal as NodeJS.Signals); } catch { /* abaikan */ }
    }
  }

  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return false;
    job.status = "cancelled";
    this.killChild(job, "SIGTERM");
    setTimeout(() => this.killChild(job, "SIGKILL"), 5000).unref?.();
    return true;
  }

  cancelAll() {
    for (const j of this.jobs.values()) if (j.status === "running") this.cancel(j.id);
  }
}
