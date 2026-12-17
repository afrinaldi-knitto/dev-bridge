import type { ProjectConfig } from "./config/schema.js";
import { ActivityLog } from "./core/activityLog.js";
import { CheckpointStore } from "./core/checkpoint.js";
import { FileService } from "./core/fileService.js";
import { PolicyEngine } from "./core/policy.js";
import { TaskRunner } from "./core/taskRunner.js";
import { EventBus } from "./util/eventBus.js";
import { TunnelManager } from "./tunnel/tunnelManager.js";
import type { FSWatcher } from "chokidar";
import { readFile, stat, writeFile } from "node:fs/promises";
import { ProjectConfigSchema, TaskDefSchema, type TaskDef } from "./config/schema.js";
import { ToolError } from "./core/pathGuard.js";
import path from "node:path";
import { loadProjectConfig } from "./config/loadConfig.js";
import { defaultTasks } from "./core/projectInfo.js";
import { OAuthService, loadOrCreateOAuthSecretSync } from "./auth/oauth.js";
import { AgentStatusService } from "./core/agentStatus.js";
import { ChangeService } from "./core/changes.js";

export interface Ctx {
  root: string;
  config: ProjectConfig;
  token: string;
  port: number;
  bus: EventBus;
  files: FileService;
  checkpoints: CheckpointStore;
  policy: PolicyEngine;
  activity: ActivityLog;
  tasks: TaskRunner;
  tunnel: TunnelManager;
  oauth: OAuthService;
  agentStatus: AgentStatusService;
  changes: ChangeService;
  watcher?: FSWatcher;
  /** Stamp (mtime:ukuran) terakhir devbridge.config.json yang sudah dimuat — untuk live-reload task. */
  configStamp?: string;
  /** Dipanggil endpoint shutdown UI. Default: close() saja; CLI menimpanya dengan close()+exit. */
  onShutdownRequest?: () => void;
}

/** Terapkan config ter-load ke ctx (tasks + limits, in-place agar referensi FileService/TaskRunner tetap valid). */
async function applyProjectConfig(ctx: Ctx): Promise<Record<string, TaskDef>> {
  const cfg = await loadProjectConfig(ctx.root);
  const defaults = await defaultTasks(ctx.root);
  const merged = { ...defaults, ...cfg.tasks };
  for (const k of Object.keys(ctx.config.tasks)) delete ctx.config.tasks[k];
  Object.assign(ctx.config.tasks, merged);
  Object.assign(ctx.config.limits, cfg.limits); // in-place: FileService memakai objek limits yang sama
  return merged;
}

/**
 * Muat ulang allowlist task + limits dari devbridge.config.json di root bila berubah
 * sejak terakhir dimuat. File ini boleh ditulis SIAPA PUN — pemilik mesin lewat editor
 * eksternal, atau agent langsung lewat write_file/str_replace/register_task — dan
 * perubahan langsung terlihat di list_tasks/run_task/UI tanpa restart.
 * Pengaman tanpa friksi: bila file sedang tidak valid, task TERAKHIR yang valid tetap
 * dipakai (tidak dikosongkan) dan kegagalan dicatat di activity log.
 * Policy tidak ikut dimuat ulang.
 */
async function configStampOf(ctx: Ctx): Promise<string> {
  try {
    const st = await stat(path.join(ctx.root, "devbridge.config.json"));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "0:0";
  }
}

export async function refreshProjectTasks(ctx: Ctx): Promise<void> {
  const file = path.join(ctx.root, "devbridge.config.json");
  const stamp = await configStampOf(ctx);
  if (ctx.configStamp === undefined) {
    ctx.configStamp = stamp;
    return;
  }
  if (ctx.configStamp === stamp) return;
  ctx.configStamp = stamp;
  // Validasi dulu: config rusak dari edit agent tidak boleh mengosongkan allowlist.
  let rawText: string | null = null;
  try {
    rawText = await readFile(file, "utf8");
  } catch {
    rawText = null; // file hilang -> defaults (task kosong), memang begitu bila dihapus pemilik
  }
  if (rawText !== null && rawText.trim()) {
    let valid = true;
    try {
      if (!ProjectConfigSchema.safeParse(JSON.parse(rawText)).success) valid = false;
    } catch {
      valid = false;
    }
    if (!valid) {
      ctx.activity.record({ source: "system", tool: "config.reload_failed", argsSummary: "devbridge.config.json tidak valid — task terakhir yang valid tetap dipakai", ok: false, durationMs: 0 });
      return;
    }
  }
  const merged = await applyProjectConfig(ctx);
  ctx.activity.record({ source: "system", tool: "config.reloaded", argsSummary: `tasks=${Object.keys(merged).join(",")}`, ok: true, durationMs: 0 });
}

const SHELL_META_RE = /[;&|`$<>\n\r\0]/;
function assertSafePart(v: string, label: string) {
  if (SHELL_META_RE.test(v) || v.length > 500) {
    throw new ToolError("TASK_NOT_ALLOWED", `${label} mengandung karakter terlarang (shell metacharacter): ${JSON.stringify(v)}`, { hint: "cmd/args diteruskan tanpa shell; gunakan path & argumen polos, pisahkan argumen kompleks menjadi beberapa elemen args." });
  }
}

/** Baca isi devbridge.config.json sebagai objek mentah (untuk digabung register/unregister). */
async function readRawConfig(ctx: Ctx): Promise<Record<string, any>> {
  const file = path.join(ctx.root, "devbridge.config.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeRawConfig(ctx: Ctx, obj: Record<string, any>) {
  const file = path.join(ctx.root, "devbridge.config.json");
  await writeFile(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
  ctx.configStamp = await configStampOf(ctx);
  await applyProjectConfig(ctx);
}

/**
 * Daftarkan satu task allowlist ke devbridge.config.json (digabungkan dengan isi
 * file saat ini, kunci lain dipertahankan) lalu terapkan langsung — task bisa
 * langsung dijalankan via run_task tanpa restart dan tanpa edit manual.
 */
export async function registerTask(ctx: Ctx, name: string, defInput: Record<string, unknown>): Promise<{ name: string; task: ReturnType<Ctx["tasks"]["listTasks"]>[number] | undefined; tasks: string[] }> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new ToolError("TASK_NOT_ALLOWED", `nama task tidak valid: ${JSON.stringify(name)}`, { hint: "Gunakan huruf/angka/-/_ , 1-64 karakter, mis. \"render-bgm\"." });
  }
  const parsed = TaskDefSchema.safeParse(defInput);
  if (!parsed.success) {
    throw new ToolError("TASK_NOT_ALLOWED", `definisi task tidak valid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, { hint: "Contoh: {cmd: \"python\", args: [\"script.py\"], argsSchema: {spec: \"string\"}, timeoutMs: 600000}." });
  }
  const def = parsed.data;
  assertSafePart(def.cmd, "cmd");
  for (const a of def.args) assertSafePart(a, "args");
  if (def.timeoutMs !== undefined && def.timeoutMs > 86_400_000) {
    throw new ToolError("TASK_NOT_ALLOWED", "timeoutMs melebihi 24 jam (86400000).");
  }
  const raw = await readRawConfig(ctx);
  raw.tasks = { ...(raw.tasks ?? {}), [name]: def };
  await writeRawConfig(ctx, raw);
  ctx.activity.record({ source: "mcp", tool: "register_task", argsSummary: JSON.stringify({ name, cmd: def.cmd, args: def.args }), ok: true, durationMs: 0 });
  return { name, task: ctx.tasks.listTasks().find((t) => t.name === name), tasks: Object.keys(ctx.config.tasks) };
}

export async function unregisterTask(ctx: Ctx, name: string): Promise<{ name: string; removed: boolean; tasks: string[] }> {
  const raw = await readRawConfig(ctx);
  const had = !!raw.tasks && Object.prototype.hasOwnProperty.call(raw.tasks, name);
  if (had) {
    delete raw.tasks[name];
    await writeRawConfig(ctx, raw);
  }
  ctx.activity.record({ source: "mcp", tool: "unregister_task", argsSummary: JSON.stringify({ name, removed: had }), ok: true, durationMs: 0 });
  return { name, removed: had, tasks: Object.keys(ctx.config.tasks) };
}

export function createContext(opts: { root: string; config: ProjectConfig; token: string; port: number }): Ctx {
  const bus = new EventBus();
  const checkpoints = new CheckpointStore(opts.root);
  const policy = new PolicyEngine({ ...(opts.config.policy ?? {}) }, bus);
  const activity = new ActivityLog(opts.root, bus);
  const files = new FileService(opts.root, {
    limits: opts.config.limits,
    denylist: opts.config.denylist ?? [],
    checkpoints,
    bus,
    autoCheckpoint: opts.config.autoCheckpoint ?? false,
  });
  const tasks = new TaskRunner(opts.root, opts.config.tasks, bus, opts.config.limits.maxOutputBytes);
  const tunnel = new TunnelManager(bus);
  const oauth = new OAuthService({
    enabled: (opts.config.oauthEnabled ?? true) && process.env.DEVBRIDGE_OAUTH_DISABLED !== "1",
    staticSecret: process.env.DEVBRIDGE_OAUTH_CLIENT_SECRET ?? loadOrCreateOAuthSecretSync(),
  });
  const agentStatus = new AgentStatusService(bus);
  const changes = new ChangeService(opts.root, opts.config.denylist ?? []);
  return { root: opts.root, config: opts.config, token: opts.token, port: opts.port, bus, files, checkpoints, policy, activity, tasks, tunnel, oauth, agentStatus, changes };
}
