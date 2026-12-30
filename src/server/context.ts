import type { ProjectConfig } from "./config/schema.js";
import { ActivityLog } from "./core/activityLog.js";
import { CheckpointStore } from "./core/checkpoint.js";
import { FileService } from "./core/fileService.js";
import { AgentRegistry } from "./core/agentRegistry.js";
import { FileLockStore } from "./core/fileLocks.js";
import { PolicyEngine, policyForExecutionMode, securityProfileForMode } from "./core/policy.js";
import { TaskRunner } from "./core/taskRunner.js";
import { EventBus } from "./util/eventBus.js";
import { TunnelManager } from "./tunnel/tunnelManager.js";
import type { FSWatcher } from "chokidar";
import { readFile, realpath, stat } from "node:fs/promises";
import { ProjectConfigSchema, TaskDefSchema, type ExecutionModeValue, type TaskDef } from "./config/schema.js";
import { ToolError } from "./core/pathGuard.js";
import { atomicWrite } from "./core/atomicWrite.js";
import path from "node:path";
import { loadProjectConfig } from "./config/loadConfig.js";
import { defaultTasks } from "./core/projectInfo.js";
import { OAuthService, loadOrCreateOAuthSecretSync } from "./auth/oauth.js";
import { globalConfigDir, loadExecutionSettings, persistApprovedTool, persistExecutionMode, persistTrustedPolicy, revokePersistedApprovedTools } from "./auth/token.js";
import { AgentStatusService } from "./core/agentStatus.js";
import { ChangeService } from "./core/changes.js";
import { VaultStore } from "./core/vault.js";
import { refreshFreshPath } from "./core/commandEnv.js";
import { runVerifyLevel } from "./core/verify.js";
import { projectIdOf, WorkplanStore, type FreezeReason, type Workplan } from "./core/workplan.js";
import { AiMetricsStore } from "./core/analytics.js";
import { gitDiffStat } from "./core/projectInfo.js";
import { startWatcher } from "./core/watcher.js";
import { McpRegistryStore } from "./core/mcpRegistry.js";
import { McpBridgeManager } from "./core/mcpBridge.js";
import type { McpServerDef } from "./config/schema.js";
import { UpdateManager } from "./core/updateManager.js";
import type { ProjectHost } from "./core/projectHost.js";
import { TsProjectService } from "./core/tsIntelligence.js";

/** Status auto-verify server-side pasca-edit (dijadwalkan dari event file.changed agent/ui). */
export interface AutoVerifyState {
  status: "idle" | "pending" | "running" | "ok" | "failed";
  updatedAt: string | null;
  ok: boolean | null;
  configured: boolean | null;
  level: string;
  note?: string;
  schedule: () => void;
  whenIdle: (timeoutMs?: number) => Promise<void>;
}

/** Sesi tugas dari begin_task/end_task: baseline + checkpoint + file yang tersentuh. */
export interface TaskSession {
  id: string;
  label: string;
  startedAt: string;
  checkpointId: string | null;
  gitHead: string | null;
  changedAtStart: string[];
  touchedFiles: string[];
}

export interface ContextSharedServices {
  bus?: EventBus;
  tunnel?: TunnelManager;
  oauth?: OAuthService;
  vault?: VaultStore;
  mcpRegistry?: McpRegistryStore;
  agents?: AgentRegistry;
  host?: ProjectHost;
}

export interface Ctx {
  root: string;
  projectId: string;
  projectName: string;
  config: ProjectConfig;
  executionMode: ExecutionModeValue;
  executionWarning?: string;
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
  agents: AgentRegistry;
  fileLocks: FileLockStore;
  changes: ChangeService;
  workplans: WorkplanStore;
  analytics: AiMetricsStore;
  vault: VaultStore;
  mcpRegistry: McpRegistryStore;
  mcpBridge: McpBridgeManager;
  tsService: TsProjectService;
  autoVerify: AutoVerifyState;
  /** In-flight MCP JSON-RPC requests (untuk gate update). */
  mcpInflight: { count: number };
  /** In-flight HTTP API/MCP requests non-SSE (untuk gate update). */
  httpInflight: { count: number };
  /** Local Build & Apply manager (null bila belum diinisialisasi). */
  update: UpdateManager | null;
  /** Host multi-project (di-set ProjectHost.registerRuntime); null pada context standalone lama. */
  host: ProjectHost | null;
  watcher?: FSWatcher;
  /** Stamp (mtime:ukuran) terakhir devbridge.config.json yang sudah dimuat — untuk live-reload task. */
  configStamp?: string;
  /** Alasan shutdown (untuk auto-freeze workplan yang akurat: server_shutdown vs project_switch). */
  shutdownReason?: "server_shutdown" | "project_switch";
  switching: boolean;
  /** Lepas subscription/timer yang hanya dimiliki context project ini. */
  dispose: () => void;
  /** Bekukan workplan aktif beserta diffStat & checkpoint delta freeze. */
  freezeWorkplan: (reason: FreezeReason, agentId?: string) => Promise<Workplan | null>;
  /** Dipanggil endpoint shutdown UI. Default: close() saja; CLI menimpanya dengan close()+exit. */
  onShutdownRequest?: () => void;
}

/**
 * Terapkan config ter-load ke ctx (in-place agar referensi tetap valid).
 * securityProfile/policy/oauthEnabled HANYA dimuat ulang bila reloadSecurity=true
 * (startup via loadProjectConfig langsung, atau persistPolicy dari UI) — jalur
 * live-reload dari file tidak boleh mengubah aturan keamanan yang sedang berjalan.
 */
async function applyProjectConfig(ctx: Ctx, opts: { reloadSecurity?: boolean } = {}): Promise<Record<string, TaskDef>> {
  const cfg = await loadProjectConfig(ctx.root);
  const defaults = await defaultTasks(ctx.root);
  const merged = { ...defaults, ...cfg.tasks };
  for (const k of Object.keys(ctx.config.tasks)) delete ctx.config.tasks[k];
  Object.assign(ctx.config.tasks, merged);
  Object.assign(ctx.config.limits, cfg.limits); // in-place: FileService memakai objek limits yang sama
  ctx.config.autoCheckpoint = cfg.autoCheckpoint ?? false;
  ctx.config.autoVerify = cfg.autoVerify ?? true;
  ctx.config.workplan = cfg.workplan;
  ctx.config.verify = cfg.verify;
  ctx.config.allowSecretPath = cfg.allowSecretPath ?? true;
  ctx.config.denylist = cfg.denylist;
  ctx.workplans.applyConfig(cfg.workplan);
  if (opts.reloadSecurity) {
    // Legacy project securityProfile is no longer authoritative; owner mode is central.
    ctx.config.securityProfile = securityProfileForMode(ctx.executionMode);
    ctx.config.oauthEnabled = cfg.oauthEnabled ?? true;
    ctx.config.mcpServers = cfg.mcpServers ?? {};
    ctx.policy.replaceAll(cfg.policy ?? {});
    ctx.oauth.enabled = (cfg.oauthEnabled ?? true) && process.env.DEVBRIDGE_OAUTH_DISABLED !== "1";
    await refreshMcpBridge(ctx);
  }
  ctx.files.applyConfig({ autoCheckpoint: ctx.config.autoCheckpoint, denylist: cfg.denylist });
  return merged;
}

/**
 * Muat ulang allowlist task + limits dari devbridge.config.json di root bila berubah
 * sejak terakhir dimuat. File ini boleh ditulis SIAPA PUN — pemilik mesin lewat editor
 * eksternal, atau agent langsung lewat write_file/str_replace/register_task — dan
 * perubahan langsung terlihat di list_tasks/run_task/UI tanpa restart.
 * Pengaman tanpa friksi: bila file sedang tidak valid, task TERAKHIR yang valid tetap
 * dipakai (tidak dikosongkan) dan kegagalan dicatat di activity log.
 * Policy, verify, securityProfile, dan autoCheckpoint ikut dimuat ulang.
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
  let merged: Record<string, TaskDef>;
  try {
    merged = await applyProjectConfig(ctx);
  } catch (e) {
    // Race: file menjadi rusak di antara validasi dan load — pertahankan config terakhir yang valid.
    ctx.activity.record({ source: "system", tool: "config.reload_failed", argsSummary: `gagal menerapkan config baru (${(e as Error).message}) — config terakhir yang valid tetap dipakai`, ok: false, durationMs: 0 });
    return;
  }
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

async function writeRawConfig(ctx: Ctx, obj: Record<string, any>, reloadSecurity = false) {
  const file = path.join(ctx.root, "devbridge.config.json");
  const checkpoint = await ctx.checkpoints.backupFileList(["devbridge.config.json"], { kind: "baseline", label: "Sebelum perubahan devbridge.config.json" });
  if (checkpoint.files > 0) ctx.bus.emitEvent({ type: "checkpoint.created", id: checkpoint.id });
  await atomicWrite(file, JSON.stringify(obj, null, 2) + "\n");
  ctx.configStamp = await configStampOf(ctx);
  await applyProjectConfig(ctx, { reloadSecurity });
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

/** Simpan mode eksekusi per-project di pusat konfigurasi owner-level. */
export async function updateExecutionMode(ctx: Ctx, mode: ExecutionModeValue): Promise<ExecutionModeValue> {
  await persistExecutionMode(ctx.projectId, mode);
  ctx.executionMode = mode;
  ctx.executionWarning = undefined;
  ctx.config.securityProfile = securityProfileForMode(mode);
  ctx.policy.setModePolicy(policyForExecutionMode(mode));
  return mode;
}

/** Simpan policy pemilik di trusted global config agar tidak dapat dilonggarkan oleh project config. */
export async function persistPolicy(ctx: Ctx, tool: string, value: "allow" | "ask" | "deny"): Promise<Record<string, string>> {
  // Owner policy lives in ~/.devbridge/config.json, outside the project tree.
  // Project config may add policy defaults but cannot override this trusted layer.
  await persistTrustedPolicy(tool, value);
  ctx.policy.setTrusted(tool, value);
  return ctx.policy.all();
}

/** Putuskan permintaan approval pending; bila disetujui dan remember=true, simpan izin tool per-project secara persisten. */
export async function decidePendingApproval(
  ctx: Ctx,
  id: string,
  approve: boolean,
): Promise<{ decided: boolean; rememberedTool?: string; approvedTools: string[] }> {
  const target = ctx.policy.listPending().find((item) => item.id === id);
  const decided = ctx.policy.decide(id, approve);
  let rememberedTool: string | undefined;
  if (decided && approve && target && target.remember) {
    rememberedTool = target.tool;
    await persistApprovedTool(ctx.projectId, target.tool);
    ctx.activity.record({
      source: "ui",
      tool: "approval.remembered",
      argsSummary: target.tool,
      ok: true,
      durationMs: 0,
    });
  }
  return { decided, ...(rememberedTool ? { rememberedTool } : {}), approvedTools: ctx.policy.listApprovedTools() };
}

/** Cabut satu tool (atau semua tool bila tool kosong) dari daftar izin otomatis project ini. */
export async function revokeApprovedToolsForProject(ctx: Ctx, tool?: string): Promise<string[]> {
  if (tool !== undefined) {
    ctx.policy.revokeApprovedTool(tool);
  } else {
    ctx.policy.clearApprovedTools();
  }
  await revokePersistedApprovedTools(ctx.projectId, tool);
  ctx.activity.record({
    source: "ui",
    tool: "approval.revoked",
    argsSummary: tool ?? "(semua tool)",
    ok: true,
    durationMs: 0,
  });
  return ctx.policy.listApprovedTools();
}

/** Sinkronkan McpBridgeManager dengan definisi global + project + trust store terbaru. */
export async function refreshMcpBridge(ctx: Ctx): Promise<void> {
  const merged = ctx.mcpRegistry.mergeServers(ctx.projectId, ctx.config.mcpServers ?? {});
  await ctx.mcpBridge.updateServers(merged);
}

/** Simpan/ubah satu server MCP scope project ke devbridge.config.json (khusus jalur UI pemilik). */
export async function persistProjectMcpServer(ctx: Ctx, name: string, def: McpServerDef): Promise<void> {
  const raw = await readRawConfig(ctx);
  raw.mcpServers = { ...(raw.mcpServers ?? {}), [name]: def };
  await writeRawConfig(ctx, raw, true);
}

/** Hapus satu server MCP scope project dari devbridge.config.json (khusus jalur UI pemilik). */
export async function removeProjectMcpServer(ctx: Ctx, name: string): Promise<boolean> {
  const raw = await readRawConfig(ctx);
  const had = !!raw.mcpServers && Object.prototype.hasOwnProperty.call(raw.mcpServers, name);
  if (had) {
    delete raw.mcpServers[name];
    await writeRawConfig(ctx, raw, true);
  }
  await ctx.mcpRegistry.revokeTrust(ctx.projectId, name);
  await refreshMcpBridge(ctx);
  return had;
}

export function createContext(opts: {
  root: string;
  config: ProjectConfig;
  token: string;
  port: number;
  projectName?: string;
  mcpGlobalFile?: string;
  mcpTrustFile?: string;
  vaultFile?: string;
  agentsFile?: string;
  shared?: ContextSharedServices;
}): Ctx {
  const projectId = projectIdOf(opts.root);
  const projectName = opts.projectName || path.basename(opts.root);
  const executionSettings = loadExecutionSettings(projectId);
  const legacySecurityProfile = opts.config.securityProfile;
  opts.config.securityProfile = securityProfileForMode(executionSettings.mode);
  const bus = opts.shared?.bus ?? new EventBus();
  const checkpoints = new CheckpointStore(opts.root, opts.config.limits.maxBackupTotalBytes);
  const policy = new PolicyEngine(
    { ...(opts.config.policy ?? {}) },
    bus,
    executionSettings.policyOverrides,
    policyForExecutionMode(executionSettings.mode),
    executionSettings.approvedTools,
  );
  const activity = new ActivityLog(opts.root, bus);
  const analytics = new AiMetricsStore(opts.root, projectId, projectName);
  const workplans = new WorkplanStore(opts.root, bus, { projectName, config: opts.config.workplan });
  const agents = opts.shared?.agents ?? new AgentRegistry(opts.agentsFile ?? path.join(globalConfigDir(), "agents.json"), bus);
  policy.setPrincipalProvider(() => agents.current().id);
  policy.setRequesterProvider(() => {
    const a = agents.current();
    return { id: a.id, label: (a as any).alias || a.label || a.id, projectId, projectName };
  });
  const fileLocks = new FileLockStore(opts.root);
  const files = new FileService(opts.root, {
    limits: opts.config.limits,
    denylist: opts.config.denylist ?? [],
    checkpoints,
    bus,
    autoCheckpoint: opts.config.autoCheckpoint ?? false,
    activeTask: () => workplans.activeTarget(agents.current().id),
    autoBackupOnActiveTask: () => workplans.autoBackupOnActiveTask,
    beforeWrite: (rel, source) => { if (source === "agent") fileLocks.assertWritable(rel, agents.current().id); },
  });
  const vault = opts.shared?.vault ?? new VaultStore(opts.vaultFile);
  const mcpRegistry = opts.shared?.mcpRegistry ?? new McpRegistryStore({ globalFile: opts.mcpGlobalFile, trustFile: opts.mcpTrustFile });
  const mcpBridge = new McpBridgeManager({
    root: opts.root,
    vault,
    bus,
    maxOutputBytes: () => opts.config.limits.maxOutputBytes,
    initialServers: mcpRegistry.mergeServers(projectId, opts.config.mcpServers ?? {}),
  });
  const tasks = new TaskRunner(opts.root, opts.config.tasks, bus, opts.config.limits.maxOutputBytes, (spec) => vault.resolveEnv(spec));
  tasks.setExecutionGuard(() => {
    if (policy.killSwitch) throw new ToolError("APPROVAL_DENIED", "Kill switch aktif: proses baru tidak boleh di-spawn.");
  });
  tasks.setOwnerProvider(() => {
    const a = agents.current();
    return { id: a.id, label: (a as any).alias || a.label || a.id, projectId };
  });
  const tunnel = opts.shared?.tunnel ?? new TunnelManager(bus);
  const oauth = opts.shared?.oauth ?? new OAuthService({
    enabled: (opts.config.oauthEnabled ?? true) && process.env.DEVBRIDGE_OAUTH_DISABLED !== "1",
    staticSecret: process.env.DEVBRIDGE_OAUTH_CLIENT_SECRET ?? loadOrCreateOAuthSecretSync(),
  });
  const agentStatus = new AgentStatusService(bus);
  const changes = new ChangeService(opts.root, opts.config.denylist ?? []);
  const tsService = new TsProjectService(opts.root);

  const freezeWorkplan = async (reason: FreezeReason, agentId?: string): Promise<Workplan | null> => {
    const targets = workplans.activesList(agentId).filter((w) => w.status !== "completed" && w.status !== "aborted");
    if (targets.length === 0) return null;
    let diffStat: string | null = null;
    try { diffStat = await gitDiffStat(opts.root); } catch { diffStat = null; }
    let freezeCheckpointId: string | null = null;
    const touched = [...new Set(targets.flatMap((w) => w.touchedFiles))];
    if (touched.length > 0) {
      try {
        const snap = await checkpoints.backupFileList(touched, {
          taskId: targets[0]!.id,
          kind: "freeze",
          label: `Freeze (${reason}): ${targets.map((w) => w.label).join(", ").slice(0, 80)}`,
        });
        if (snap.files > 0) {
          freezeCheckpointId = snap.id;
          bus.emitEvent({ type: "checkpoint.created", id: snap.id });
        }
      } catch { /* best-effort */ }
    }
    let first: Workplan | null = null;
    for (const target of targets) {
      const frozen = await workplans.freeze(reason, { diffStat, checkpointId: freezeCheckpointId ?? undefined }, target.assignedAgent || agentId);
      first ??= frozen;
    }
    return first;
  };
  workplans.setOnIdleFreeze((agentId) => { void freezeWorkplan("idle_timeout", agentId).catch(() => {}); });

  // Auto-verify server-side: setelah batch edit agent/UI, verify quick dijadwalkan
  // otomatis (debounce) — "tidak broken" tidak lagi bergantung ingatan model.
  let avTimer: ReturnType<typeof setTimeout> | null = null;
  let avRunning: Promise<void> | null = null;
  let avPendingAgain = false;
  let avAgentId: string | undefined;
  function scheduleAutoVerify() {
    if (opts.config.autoVerify === false) return;
    avAgentId = agents.current().id;
    if (avRunning) { avPendingAgain = true; autoVerify.status = "pending"; return; }
    if (avTimer) clearTimeout(avTimer);
    autoVerify.status = "pending";
    avTimer = setTimeout(() => { avTimer = null; void runAutoVerify(); }, 2500);
    avTimer.unref?.();
  }
  async function runAutoVerify(): Promise<void> {
    if (avRunning) return avRunning;
    avRunning = (async () => {
      autoVerify.status = "running";
      const t0 = Date.now();
      try {
        const r = await runVerifyLevel({ tasks, config: opts.config, tsDiagnostics: () => tsService.getDiagnostics(), securityEpoch: () => policy.epoch, assertSecurityEpoch: (epoch) => policy.assertEpoch(epoch) }, "quick", 80_000, { mode: "auto" });
        autoVerify.status = r.configured ? (r.ok ? "ok" : "failed") : "idle";
        autoVerify.ok = r.configured ? r.ok : null;
        autoVerify.configured = r.configured;
        autoVerify.updatedAt = new Date().toISOString();
        autoVerify.note = r.note;
        if (r.configured) {
          const summary = r.steps.map((s) => `${s.label}:${s.status}`).join(",");
          workplans.recordVerify("quick (auto)", r.ok, summary, undefined, avAgentId);
          activity.record({ source: "system", tool: "verify.auto", argsSummary: `quick ok=${r.ok} steps=${summary}`.slice(0, 200), ok: r.ok, durationMs: Date.now() - t0, ...(avAgentId ? { agentId: avAgentId } : {}) });
          analytics.record({ kind: "verify", tool: "verify.auto", verifyLevel: "auto", ok: r.ok, durationMs: Date.now() - t0, detail: summary, ...(avAgentId ? { agentId: avAgentId } : {}) });
        }
      } catch (e) {
        autoVerify.status = "failed";
        autoVerify.ok = false;
        autoVerify.updatedAt = new Date().toISOString();
        autoVerify.note = String((e as Error)?.message ?? e);
      } finally {
        avRunning = null;
        if (avPendingAgain) { avPendingAgain = false; scheduleAutoVerify(); }
      }
    })();
    return avRunning;
  }
  const autoVerify: AutoVerifyState = {
    status: "idle", updatedAt: null, ok: null, configured: null, level: "quick",
    schedule: () => scheduleAutoVerify(),
    whenIdle: async (timeoutMs = 15_000) => {
      if (avTimer) { clearTimeout(avTimer); avTimer = null; void runAutoVerify(); }
      const deadline = Date.now() + timeoutMs;
      while (avRunning && Date.now() < deadline) {
        try { await Promise.race([avRunning, new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, deadline - Date.now()))))]); } catch { /* abaikan */ }
      }
    },
  };

  // Hubungkan perubahan eksternal ke lease + rekam event approval/killswitch ke analytics project ini.
  const pendingApprovalMeta = new Map<string, { tool: string; agentId?: string; agentLabel?: string; detail?: string }>();
  const unsubscribeContext = bus.subscribe((e) => {
    if (e.type === "approval.requested") {
      if (!e.projectId || e.projectId === projectId) {
        pendingApprovalMeta.set(e.id, { tool: e.tool, agentId: e.requesterPrincipal, agentLabel: e.requesterLabel, detail: e.detail });
      }
      return;
    }
    if (e.type === "approval.resolved") {
      const meta = pendingApprovalMeta.get(e.id);
      if (meta) {
        pendingApprovalMeta.delete(e.id);
        analytics.record({
          kind: "approval",
          tool: meta.tool,
          agentId: meta.agentId,
          agentLabel: meta.agentLabel,
          decision: e.decision,
          ok: e.decision === "approve" || e.decision === "approved",
          detail: meta.detail,
        });
      }
      return;
    }
    if (e.type === "task.done") {
      // Exit code akhir, termasuk job panjang yang tidak pernah di-poll.
      if (!e.projectId || e.projectId === projectId) {
        analytics.record({ kind: "job", jobId: e.jobId, exitCode: e.exitCode ?? null, ok: e.exitCode === 0 });
      }
      return;
    }
    if (e.type === "killswitch") {
      if (!opts.shared?.host || opts.shared.host.uiProjectId === projectId) {
        analytics.record({ kind: "killswitch", tool: "killswitch", killSwitchOn: e.on, ok: true });
      }
      return;
    }
    if (e.type !== "file.changed") return;
    tsService.invalidateFile(e.path);
    if (e.source === "external" || e.source === "ui") {
      void fileLocks.markExternalChange(e.path, e.version).then((lock) => {
        if (!lock) return;
        analytics.record({ kind: "file_lock_conflict", tool: "file_lock_conflict", agentId: lock.agentId, ok: false, detail: `${e.path} (${e.source})` });
        activity.record({
          source: "system",
          tool: "file_lock_conflict",
          argsSummary: JSON.stringify({ path: e.path, owner: lock.agentId, source: e.source }),
          ok: false,
          durationMs: 0,
          error: "FILE_LOCK_CONFLICT",
          executionStatus: "conflict",
          evidenceSummary: `${e.source} change detected while lock held; eventCount=${lock.externalConflict?.eventCount ?? 1}`,
        });
      }).catch(() => {
        activity.record({
          source: "system",
          tool: "file_lock_conflict_persist_failed",
          argsSummary: JSON.stringify({ path: e.path }),
          ok: false,
          durationMs: 0,
          error: "LOCK_PERSIST_FAILED",
          executionStatus: "failed",
        });
      });
    }
    if (e.source !== "agent" && e.source !== "ui") return;
    // Hanya edit agent yang boleh memunculkan workplan otomatis, bukan editor UI.
    workplans.recordFileChanged(e.path, agents.current().id, e.source === "agent");
    scheduleAutoVerify();
  });
  // Retensi checkpoint/trash + token OAuth kedaluwarsa dibersihkan saat startup (best-effort).
  void checkpoints.prune().catch(() => {});
  void refreshFreshPath().catch(() => {}); // panaskan cache PATH registry tanpa memblokir startup
  oauth.prune();
  const ctx: Ctx = {
    root: opts.root, projectId, projectName, config: opts.config, executionMode: executionSettings.mode,
    ...((executionSettings.warning ?? (!executionSettings.modeConfigured ? `Mode belum dipilih; Restricted Operations aktif. securityProfile lama (${legacySecurityProfile ?? "safe"}) tidak diterapkan otomatis agar izin tidak meningkat.` : undefined)) ? { executionWarning: executionSettings.warning ?? `Mode belum dipilih; Restricted Operations aktif. securityProfile lama (${legacySecurityProfile ?? "safe"}) tidak diterapkan otomatis agar izin tidak meningkat.` } : {}), token: opts.token, port: opts.port,
    bus, files, checkpoints, policy, activity, tasks, tunnel, oauth, agentStatus, agents, fileLocks, changes, workplans, analytics,
    vault, mcpRegistry, mcpBridge, tsService, autoVerify,
    mcpInflight: { count: 0 },
    httpInflight: { count: 0 },
    update: null,
    host: opts.shared?.host ?? null,
    freezeWorkplan, switching: false,
    dispose: () => { if (avTimer) clearTimeout(avTimer); unsubscribeContext(); tsService.dispose(); agents.dispose(); if (!ctx.host) ctx.update?.dispose(); },
  };
  return ctx;
}

/**
 * Ganti hanya runtime project-scoped. HTTP listener, EventBus, tunnel, OAuth,
 * token, Vault, dan registry global tetap hidup pada proses yang sama.
 */
export async function switchProjectRoot(ctx: Ctx, requestedRoot: string): Promise<{ root: string; projectId: string; projectName: string }> {
  const input = String(requestedRoot ?? "").trim();
  if (!input) throw new ToolError("INVALID_ARGS", "root project tidak boleh kosong");
  const resolved = await realpath(path.resolve(input)).catch(() => null);
  if (!resolved) throw new ToolError("NOT_FOUND", `folder project tidak ditemukan: ${path.resolve(input)}`);
  const st = await stat(resolved).catch(() => null);
  if (!st?.isDirectory()) throw new ToolError("NOT_FOUND", `path bukan folder project: ${resolved}`);
  const normalize = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (normalize(resolved) === normalize(ctx.root)) {
    return { root: ctx.root, projectId: ctx.projectId, projectName: ctx.projectName };
  }

  const running = ctx.tasks.runningJobs();
  if (running.length) {
    throw new ToolError("PROJECT_BUSY", `root tidak dapat diganti saat task masih berjalan: ${running.map((j) => `${j.task} (${j.id.slice(0, 8)})`).join(", ")}`, {
      hint: "Tunggu task selesai atau batalkan task yang berjalan, lalu coba lagi.",
    });
  }

  const config = await loadProjectConfig(resolved);
  config.tasks = { ...(await defaultTasks(resolved)), ...config.tasks };
  let projectName = path.basename(resolved);
  try {
    const pkg = JSON.parse(await readFile(path.join(resolved, "package.json"), "utf8"));
    if (typeof pkg?.name === "string" && pkg.name.trim()) projectName = pkg.name.trim();
  } catch { /* project non-node */ }

  const previousProjectId = ctx.projectId;
  const sharedUpdate = ctx.update;
  // Host multi-project: buang runtime standalone project tujuan agar tidak ada dua runtime untuk root yang sama.
  if (ctx.host) {
    const targetId = projectIdOf(resolved);
    if (ctx.host.hasRuntime(targetId) && ctx.host.runtime(targetId) !== ctx) {
      const targetRunning = ctx.host.runtime(targetId)!.tasks.runningJobs();
      if (targetRunning.length) {
        throw new ToolError("PROJECT_BUSY", `Project tujuan masih menjalankan task: ${targetRunning.map((j) => `${j.task} (${j.id.slice(0, 8)})`).join(", ")}`, {
          hint: "Tunggu task pada project tujuan selesai atau batalkan, lalu coba lagi.",
        });
      }
      await ctx.host.disposeRuntime(targetId, { freeze: true });
    }
    ctx.host.projects.ensure(resolved, projectName);
  }

  const next = createContext({
    root: resolved, config, token: ctx.token, port: ctx.port, projectName,
    shared: { bus: ctx.bus, tunnel: ctx.tunnel, oauth: ctx.oauth, vault: ctx.vault, mcpRegistry: ctx.mcpRegistry, agents: ctx.agents, host: ctx.host ?? undefined },
  });
  try {
    await next.workplans.load();
  } catch (error) {
    next.dispose();
    next.workplans.dispose();
    await next.mcpBridge.closeAll(1000).catch(() => {});
    throw error;
  }

  const keepWatcher = !!ctx.watcher;
  // Semua langkah yang bisa gagal secara normal dilakukan sebelum swap referensi.
  try {
    await ctx.freezeWorkplan("project_switch");
  } catch (error) {
    next.dispose();
    next.workplans.dispose();
    await next.mcpBridge.closeAll(1000).catch(() => {});
    throw error;
  }

  const previousWatcher = ctx.watcher;
  await ctx.mcpBridge.closeAll(3000).catch(() => {});
  await previousWatcher?.close().catch(() => {});
  ctx.workplans.dispose();
  ctx.dispose();

  // Object identity ctx dipertahankan: route Express dan MCP yang sudah terpasang
  // tetap membaca project runtime terbaru tanpa membuat listener/server baru.
  Object.assign(ctx, next);
  ctx.configStamp = undefined;
  ctx.shutdownReason = undefined;
  ctx.watcher = undefined;
  ctx.update = sharedUpdate;
  if (keepWatcher) {
    try { ctx.watcher = startWatcher(resolved, ctx.bus); }
    catch (error) { ctx.activity.record({ source: "system", tool: "project.watcher_start_failed", argsSummary: String((error as Error)?.message ?? error), ok: false, durationMs: 0 }); }
  }
  ctx.oauth.enabled = (ctx.config.oauthEnabled ?? true) && process.env.DEVBRIDGE_OAUTH_DISABLED !== "1";
  if (ctx.host) ctx.host.adoptLegacySwitch(ctx, previousProjectId);
  ctx.activity.record({ source: "system", tool: "project.root_switched", argsSummary: `${projectName} (${resolved})`, ok: true, durationMs: 0 });
  return { root: ctx.root, projectId: ctx.projectId, projectName: ctx.projectName };
}
