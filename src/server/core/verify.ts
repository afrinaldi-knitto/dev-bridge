import { createHash } from "node:crypto";
import type { ProjectConfig, VerifyStep } from "../config/schema.js";
import type { TaskRunner } from "./taskRunner.js";
import { classifyCommandRisk } from "./commandRisk.js";
import type { TsDiagnosticsResult } from "./tsIntelligence.js";

/**
 * Verifikasi deterministik per profil (lapis 4 SOP): "project tidak broken dan
 * tetap bisa dijalankan" dicek mesin, bukan bergantung ingatan agent.
 *
 * Profil dari devbridge.config.json blok `verify`:
 * - quick/full: daftar langkah {task} atau {cmd,args}.
 * - smoke: satu perintah panjang yang ditunggu sampai pola "siap" muncul / URL menjawab.
 *
 * Batas waktu total dijaga di bawah ambang pemutus Cloudflare Tunnel (~100 dtk):
 * langkah yang belum selesai dikembalikan sebagai status running + job_id untuk di-poll.
 */

export type VerifyLevel = "quick" | "full" | "smoke";

export interface VerifyDeps {
  tasks: TaskRunner;
  config: ProjectConfig;
  /** Approval manusia untuk setiap langkah verifikasi pada mode manual. */
  askApproval?: (detail: string) => Promise<void>;
  /** Typecheck inkremental in-process (read-only, tanpa spawn script) untuk autoVerify / fallback quick. */
  tsDiagnostics?: () => TsDiagnosticsResult;
  securityEpoch?: () => number;
  assertSecurityEpoch?: (epoch: number) => void;
}

export interface VerifyStepResult {
  kind: "task" | "command";
  label: string;
  status: string;
  exitCode: number | null;
  job_id?: string;
  outputTail?: string;
  diagnostics?: unknown;
}

export interface VerifyResult {
  level: VerifyLevel;
  ok: boolean;
  configured: boolean;
  steps: VerifyStepResult[];
  smoke?: {
    ok: boolean;
    ready: boolean;
    waitedMs: number;
    url?: string;
    readyPattern?: string;
    outputTail: string;
  };
  incomplete?: boolean;
  note?: string;
}

const DEFAULT_BUDGET_MS = 80_000;

function tail(s: unknown, n = 500): string {
  const str = typeof s === "string" ? s : JSON.stringify(s ?? "");
  return str.length > n ? str.slice(-n) : str;
}

function fallbackSteps(deps: VerifyDeps, level: VerifyLevel): VerifyStep[] {
  const names = new Set(deps.tasks.listTasks().map((t) => t.name));
  if (level === "quick") return names.has("typecheck") ? [{ task: "typecheck" }] : [];
  if (level === "full") {
    return ["typecheck", "test", "build"].filter((n) => names.has(n)).map((task) => ({ task }));
  }
  return [];
}

async function runStep(deps: VerifyDeps, step: VerifyStep, waitSeconds: number, beforeSpawn?: () => void): Promise<VerifyStepResult> {
  if (step.task) {
    const r: any = await deps.tasks.run(step.task, {}, waitSeconds, beforeSpawn);
    return {
      kind: "task",
      label: step.task,
      status: String(r.status),
      exitCode: (r.exitCode as number | null) ?? null,
      job_id: r.job_id,
      outputTail: tail(r.output),
      diagnostics: r.diagnostics,
    };
  }
  const label = `${step.cmd} ${(step.args ?? []).join(" ")}`.trim();
  const r: any = await deps.tasks.runAdHoc({ cmd: step.cmd, args: step.args ?? [], timeoutMs: step.timeoutMs }, waitSeconds, beforeSpawn);
  return {
    kind: "command",
    label,
    status: String(r.status),
    exitCode: (r.exitCode as number | null) ?? null,
    job_id: r.job_id,
    outputTail: tail(r.output),
    diagnostics: r.diagnostics,
  };
}

export interface VerifyOptions {
  /**
   * "manual" (default): dipanggil eksplisit lewat tool verify_project — langkah
   *   risky boleh jalan (gerbangnya policy tool verify_project), deny tetap diblokir.
   * "auto": dipicu server sendiri (autoVerify pasca-edit, tanpa interaksi manusia) —
   *   hanya langkah yang klasifikasinya allow yang dijalankan; risky/deny di-skip
   *   sebagai blocked-risk agar config yang ditulis agent tidak jadi eksekusi otomatis.
   */
  mode?: "manual" | "auto";
}

/**
 * Gerbang risiko satu langkah. Deny selalu diblokir. Risky: di mode auto selalu
 * diblokir; di mode manual diblokir kecuali approval manusia diberikan lewat
 * deps.askApproval (approval terpisah untuk setiap langkah manual).
 */
async function riskBlock(deps: VerifyDeps, text: string, hint: string | undefined, mode: "manual" | "auto"): Promise<string[] | null> {
  const a = classifyCommandRisk(text, deps.config.securityProfile ?? "safe", hint);
  if (a.decision === "deny") return a.reasons;
  if (mode === "auto") return a.decision === "allow" ? null : a.reasons;
  // Manual verify approval is per exact step, even under profile "full".
  // A prior step's approval can never authorize a later command.
  if (!deps.askApproval) return a.decision === "ask" ? a.reasons : null;
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  await deps.askApproval(`langkah verifikasi [${digest}]: ${text}${a.reasons.length ? ` (${a.reasons.join("; ")})` : ""}`);
  return null;
}

function stepCommandText(deps: VerifyDeps, step: VerifyStep): { text: string; hint?: string } {
  if (step.task) {
    const def = deps.tasks.listTasks().find((t) => t.name === step.task);
    return def ? { text: `${def.cmd} ${def.args.join(" ")}`.trim(), hint: def.cmd } : { text: step.task };
  }
  return { text: `${step.cmd} ${(step.args ?? []).join(" ")}`.trim(), hint: step.cmd };
}

export async function runVerifyLevel(deps: VerifyDeps, level: VerifyLevel, budgetMs = DEFAULT_BUDGET_MS, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const mode = opts.mode ?? "manual";
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;

  if (level === "smoke") {
    const def = deps.config.verify?.smoke;
    if (!def) {
      return {
        level, ok: false, configured: false, steps: [],
        note: "Belum ada profil smoke. Tambahkan blok verify.smoke di devbridge.config.json: {cmd, args, readyPattern|url, timeoutMs}.",
      };
    }
    const smokeEpoch = deps.securityEpoch?.();
    const smokeBlocked = await riskBlock(deps, `${def.cmd} ${(def.args ?? []).join(" ")}`.trim(), def.cmd, mode);
    if (smokeBlocked) {
      return {
        level, ok: false, configured: true, steps: [],
        smoke: { ok: false, ready: false, waitedMs: 0, url: def.url, readyPattern: def.readyPattern, outputTail: `blocked-risk: ${smokeBlocked.join("; ")}` },
        note: `Smoke diblokir klasifikasi risiko (${mode}): ${smokeBlocked.join("; ")}.`,
      };
    }
    let pattern: RegExp | null = null;
    if (def.readyPattern) {
      try {
        pattern = new RegExp(def.readyPattern);
      } catch (e) {
        return {
          level, ok: false, configured: true, steps: [],
          smoke: { ok: false, ready: false, waitedMs: 0, url: def.url, readyPattern: def.readyPattern, outputTail: `readyPattern tidak valid: ${(e as Error).message}` },
          note: `readyPattern bukan regex yang valid: ${(e as Error).message}`,
        };
      }
    }
    const waitTotal = Math.min(def.timeoutMs ?? 60_000, Math.max(5_000, deadline - Date.now() - 2_000));
    const started: any = await deps.tasks.runAdHoc({ cmd: def.cmd, args: def.args ?? [], timeoutMs: (def.timeoutMs ?? 60_000) + 10_000 }, 0, smokeEpoch === undefined ? undefined : () => deps.assertSecurityEpoch?.(smokeEpoch));
    const jobId = String(started.job_id);
    const job = deps.tasks.getJob(jobId);
    const t0 = Date.now();
    let ready = false;
    while (Date.now() - t0 < waitTotal) {
      const out = job ? job.output.text() : "";
      if (pattern && pattern.test(out)) { ready = true; break; }
      if (def.url) {
        try {
          const r = await fetch(def.url, { signal: AbortSignal.timeout(2_000) });
          void r;
          ready = true;
          break;
        } catch {
          /* belum siap */
        }
      }
      if (job && job.status !== "running") {
        // Perintah selesai sendiri: sukses hanya bila exit 0 dan (tanpa pola/URL, atau sudah ready).
        if (!pattern && !def.url) ready = job.status === "done";
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const outputTail = tail(job ? job.output.text() : started.output);
    if (def.stopAfter !== false && job && job.status === "running") deps.tasks.cancel(jobId);
    return {
      level, ok: ready, configured: true, steps: [],
      smoke: { ok: ready, ready, waitedMs: Date.now() - t0, url: def.url, readyPattern: def.readyPattern, outputTail },
      note: ready ? "Smoke siap." : "Smoke belum menyatakan siap dalam batas waktu (periksa outputTail).",
    };
  }

  const runInProcessTs = (): VerifyResult | null => {
    if (!deps.tsDiagnostics) return null;
    const tsRes = deps.tsDiagnostics();
    if (!tsRes.available) return null;
    deps.tasks.lastDiagnostics = tsRes.diagnostics.map((d) => ({
      file: d.file,
      line: d.line,
      col: d.col,
      code: d.code,
      message: d.message,
      severity: d.severity,
    }));
    const summaryTail = tsRes.ok
      ? `0 error (${tsRes.durationMs}ms, ${tsRes.configPath ?? "tsconfig"})`
      : tsRes.diagnostics.slice(0, 8).map((d) => `${d.file}:${d.line}:${d.col} ${d.code} ${d.message}`).join("\n");
    return {
      level,
      ok: tsRes.ok,
      configured: true,
      steps: [{
        kind: "command",
        label: "tsc (in-process)",
        status: tsRes.ok ? "done" : "failed",
        exitCode: tsRes.ok ? 0 : 1,
        outputTail: tail(summaryTail),
        diagnostics: tsRes.diagnostics,
      }],
      note: `Verifikasi cepat inkremental in-process (${tsRes.durationMs}ms, ${tsRes.total} diagnostik).`,
    };
  };

  const configuredSteps = deps.config.verify?.[level];
  const steps = configuredSteps && configuredSteps.length ? configuredSteps : fallbackSteps(deps, level);
  if (!steps.length) {
    if (level === "quick") {
      const inProc = runInProcessTs();
      if (inProc) return inProc;
    }
    return {
      level, ok: false, configured: false, steps: [],
      note: `Belum ada profil verify.${level} dan tidak ada task bawaan yang cocok. Tambahkan blok verify.${level} di devbridge.config.json, atau daftarkan task typecheck/test/build.`,
    };
  }

  const results: VerifyStepResult[] = [];
  let ok = true;
  let incomplete = false;
  for (const step of steps) {
    const remaining = deadline - Date.now();
    if (remaining < 3_000) {
      results.push({ kind: step.task ? "task" : "command", label: step.task ?? `${step.cmd ?? ""} ${(step.args ?? []).join(" ")}`.trim(), status: "skipped", exitCode: null, outputTail: "melewati batas waktu tool" });
      ok = false;
      incomplete = true;
      break;
    }
    const { text: stepText, hint } = stepCommandText(deps, step);
    const stepEpoch = deps.securityEpoch?.();
    // Each step gets its own approval; approval of one command never covers the next.
    const blocked = await riskBlock(deps, stepText, hint, mode);
    if (blocked) {
      results.push({ kind: step.task ? "task" : "command", label: step.task ?? stepText, status: "blocked-risk", exitCode: null, outputTail: blocked.join("; ") });
      ok = false;
      continue;
    }
    const waitSeconds = Math.max(0, Math.min(55, Math.floor(remaining / 1000) - 5));
    const r = await runStep(deps, step, waitSeconds, stepEpoch === undefined ? undefined : () => deps.assertSecurityEpoch?.(stepEpoch));
    results.push(r);
    if (r.status === "running") {
      ok = false;
      incomplete = true;
      break;
    }
    if (r.status !== "done" || r.exitCode !== 0) ok = false;
  }

  // Di mode auto, bila semua langkah quick terblokir risiko (mis. `npm run typecheck`),
  // jalankan typecheck inkremental in-process yang aman (read-only tanpa spawn shell).
  if (mode === "auto" && level === "quick" && results.length > 0 && results.every((r) => r.status === "blocked-risk")) {
    const inProc = runInProcessTs();
    if (inProc) return inProc;
  }

  return {
    level, ok, configured: true, steps: results,
    ...(incomplete ? { incomplete: true, note: "Sebuah langkah masih berjalan (status running) — poll job_id-nya dengan get_task_output; jangan anggap gagal/lulus dulu." } : {}),
  };
}
