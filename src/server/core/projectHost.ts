import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createContext, type Ctx } from "../context.js";
import { loadProjectConfig } from "../config/loadConfig.js";
import { defaultTasks } from "./projectInfo.js";
import { startWatcher } from "./watcher.js";
import { projectIdOf, type FreezeReason } from "./workplan.js";
import { ToolError } from "./pathGuard.js";
import { ProjectRegistry, isTempProjectPath, type ProjectEntry } from "./projectRegistry.js";
import type { AgentRegistry } from "./agentRegistry.js";
import type { EventBus } from "../util/eventBus.js";
import type { TunnelManager } from "../tunnel/tunnelManager.js";
import type { OAuthService } from "../auth/oauth.js";
import type { VaultStore } from "./vault.js";
import type { McpRegistryStore } from "./mcpRegistry.js";
import type { UpdateManager } from "./updateManager.js";

export interface ProjectHostShared {
  bus: EventBus;
  tunnel: TunnelManager;
  oauth: OAuthService;
  vault: VaultStore;
  mcpRegistry: McpRegistryStore;
  agents: AgentRegistry;
  token: string;
  port: number;
}

export type ProjectAccess = "assigned" | "not_assigned" | "selection_required" | "legacy";

export interface ResolvedProject {
  runtime: Ctx | null;
  access: ProjectAccess;
  projectId?: string;
}

/**
 * Host multi-project dalam satu proses: tunnel/OAuth/vault/bus tetap global,
 * sedangkan runtime project (files/tasks/workplans/locks/watcher/bridge)
 * terisolasi per project dan dibuat lazy.
 */
export class ProjectHost {
  readonly projects: ProjectRegistry;
  readonly mcpInflight = { count: 0 };
  readonly httpInflight = { count: 0 };
  update: UpdateManager | null = null;
  uiProjectId = "";
  defaultProjectId = "";

  private runtimes = new Map<string, Ctx>();

  constructor(
    private shared: ProjectHostShared,
    opts: { projectsFile: string; withWatcher?: boolean; ignoreTempProjects?: boolean },
  ) {
    this.projects = new ProjectRegistry(opts.projectsFile, { ignoreTempProjects: opts.ignoreTempProjects });
    this.withWatcher = opts.withWatcher !== false;
  }

  private withWatcher: boolean;

  get bus() { return this.shared.bus; }
  get agents() { return this.shared.agents; }
  get oauth() { return this.shared.oauth; }

  registerRuntime(ctx: Ctx): Ctx {
    ctx.host = this;
    ctx.mcpInflight = this.mcpInflight;
    ctx.httpInflight = this.httpInflight;
    if (this.update) ctx.update = this.update;
    this.runtimes.set(ctx.projectId, ctx);
    if (!this.defaultProjectId) this.defaultProjectId = ctx.projectId;
    if (!this.uiProjectId) this.uiProjectId = ctx.projectId;
    this.projects.ensure(ctx.root, ctx.projectName);
    return ctx;
  }

  setUpdateManager(m: UpdateManager): void {
    this.update = m;
    for (const rt of this.runtimes.values()) rt.update = m;
  }

  setSharedPort(port: number): void {
    this.shared.port = port;
    for (const rt of this.runtimes.values()) rt.port = port;
  }

  hasRuntime(projectId: string): boolean {
    return this.runtimes.has(projectId);
  }

  runtime(projectId: string): Ctx | null {
    return this.runtimes.get(projectId) ?? null;
  }

  defaultRuntime(): Ctx | null {
    return this.runtimes.get(this.defaultProjectId) ?? [...this.runtimes.values()][0] ?? null;
  }

  uiRuntime(): Ctx | null {
    return this.runtimes.get(this.uiProjectId) ?? this.defaultRuntime();
  }

  runtimeEntries(): { entry: ProjectEntry; runtime: Ctx | null }[] {
    return this.projects.list().map((entry) => ({ entry, runtime: this.runtimes.get(entry.id) ?? null }));
  }

  async getOrCreateRuntime(projectId: string): Promise<Ctx> {
    const existing = this.runtimes.get(projectId);
    if (existing) return existing;
    const entry = this.projects.get(projectId);
    if (!entry) throw new ToolError("NOT_FOUND", `Project belum terdaftar: ${projectId}`);
    const root = await realpath(entry.root).catch(() => entry.root);
    const st = await stat(root).catch(() => null);
    if (!st?.isDirectory()) throw new ToolError("NOT_FOUND", `Folder project tidak ditemukan: ${root}`);
    const config = await loadProjectConfig(root);
    config.tasks = { ...(await defaultTasks(root)), ...config.tasks };
    let projectName = entry.name || path.basename(root);
    try {
      const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
      if (typeof pkg?.name === "string" && pkg.name.trim()) projectName = pkg.name.trim();
    } catch { /* project non-node */ }
    const runtime = createContext({
      root,
      config,
      token: this.shared.token,
      port: this.shared.port,
      projectName,
      shared: {
        bus: this.shared.bus,
        tunnel: this.shared.tunnel,
        oauth: this.shared.oauth,
        vault: this.shared.vault,
        mcpRegistry: this.shared.mcpRegistry,
        agents: this.shared.agents,
        host: this,
      },
    });
    runtime.mcpInflight = this.mcpInflight;
    runtime.httpInflight = this.httpInflight;
    if (this.update) runtime.update = this.update;
    await runtime.workplans.load().catch(() => {});
    this.registerRuntime(runtime);
    if (this.withWatcher) {
      try { runtime.watcher = startWatcher(root, this.shared.bus); } catch { /* watcher gagal tidak menggagalkan runtime */ }
    }
    void runtime.changes.captureBaseline().catch(() => {});
    this.projects.touchUsed(projectId);
    return runtime;
  }

  async addProjectByRoot(rootInput: string): Promise<{ entry: ProjectEntry; runtime: Ctx }> {
    const input = String(rootInput ?? "").trim();
    if (!input) throw new ToolError("INVALID_ARGS", "Folder project tidak boleh kosong");
    const resolved = await realpath(path.resolve(input)).catch(() => null);
    if (!resolved) throw new ToolError("NOT_FOUND", `Folder project tidak ditemukan: ${path.resolve(input)}`);
    const st = await stat(resolved).catch(() => null);
    if (!st?.isDirectory()) throw new ToolError("NOT_FOUND", `Path bukan folder project: ${resolved}`);
    if (this.projects.ignoreTempProjects && isTempProjectPath(resolved)) {
      throw new ToolError("INVALID_ARGS", "Folder temp sistem tidak dapat dimuat sebagai project.");
    }
    let name = path.basename(resolved);
    try {
      const pkg = JSON.parse(await readFile(path.join(resolved, "package.json"), "utf8"));
      if (typeof pkg?.name === "string" && pkg.name.trim()) name = pkg.name.trim();
    } catch { /* abaikan */ }
    const entry = this.projects.ensure(resolved, name);
    const runtime = await this.getOrCreateRuntime(entry.id);
    return { entry, runtime };
  }

  async setUiProject(projectId: string): Promise<Ctx> {
    const runtime = await this.getOrCreateRuntime(projectId);
    this.uiProjectId = projectId;
    this.shared.oauth.enabled = (runtime.config.oauthEnabled ?? true) && process.env.DEVBRIDGE_OAUTH_DISABLED !== "1";
    this.projects.touchUsed(projectId);
    return runtime;
  }

  async setUiProjectByRoot(root: string): Promise<Ctx> {
    const { entry } = await this.addProjectByRoot(root);
    return this.setUiProject(entry.id);
  }

  accessibleProjectIds(principalId: string): string[] {
    const profile = this.agents.getProfile(principalId);
    if (profile?.revoked) return [];
    if (profile?.assignmentsExplicit) {
      return profile.projectIds.filter((id) => !!this.projects.get(id));
    }
    // Legacy/implicit: belum pernah di-assign eksplisit -> hanya project default (kompatibilitas sesi lama).
    if (this.defaultProjectId && this.projects.get(this.defaultProjectId)) return [this.defaultProjectId];
    const first = this.projects.list()[0];
    return first ? [first.id] : [];
  }

  isAssigned(principalId: string, projectId: string): boolean {
    return this.accessibleProjectIds(principalId).includes(projectId);
  }

  listForAgent(principalId: string): ProjectEntry[] {
    return this.accessibleProjectIds(principalId)
      .map((id) => this.projects.get(id))
      .filter((p): p is ProjectEntry => !!p);
  }

  async resolveForAgent(principalId: string): Promise<ResolvedProject> {
    const ids = this.accessibleProjectIds(principalId);
    if (ids.length === 0) return { runtime: null, access: "not_assigned" };
    const profile = this.agents.getProfile(principalId);
    const activeId = profile?.activeProjectId && ids.includes(profile.activeProjectId) ? profile.activeProjectId : undefined;
    if (activeId) {
      return { runtime: await this.getOrCreateRuntime(activeId), access: "assigned", projectId: activeId };
    }
    if (ids.length === 1) {
      const id = ids[0]!;
      return { runtime: await this.getOrCreateRuntime(id), access: "assigned", projectId: id };
    }
    const first = ids[0]!;
    return { runtime: await this.getOrCreateRuntime(first), access: "selection_required", projectId: first };
  }

  setActiveProject(principalId: string, projectId: string): void {
    if (!this.isAssigned(principalId, projectId)) {
      throw new ToolError("PROJECT_NOT_ASSIGNED", `Project ${projectId} tidak di-assign ke agent ini. Pemilik mesin dapat mengaturnya di UI DevBridge (kartu Agents & Akses).`, { projectId: principalId, hint: "Panggil list_projects untuk melihat project yang boleh diakses." });
    }
    const profile = this.agents.ensureProfile({ id: principalId, label: principalId });
    if (!profile.assignmentsExplicit) {
      this.agents.assignProjects(principalId, this.accessibleProjectIds(principalId), projectId);
    } else if (!this.agents.setActiveProject(principalId, projectId)) {
      this.agents.assignProjects(principalId, this.accessibleProjectIds(principalId), projectId);
    }
    this.projects.touchUsed(projectId);
  }

  assignProjects(principalId: string, projectIds: string[], activeProjectId?: string, opts: { force?: boolean } = {}): { projectIds: string[]; activeProjectId?: string } {
    for (const id of projectIds) {
      if (!this.projects.get(id)) throw new ToolError("NOT_FOUND", `Project tidak terdaftar: ${id}`);
    }
    if (!opts.force) {
      for (const currentId of this.accessibleProjectIds(principalId)) {
        if (projectIds.includes(currentId)) continue;
        const rt = this.runtimes.get(currentId);
        const running = rt?.tasks.runningJobs(principalId) ?? [];
        if (running.length > 0) {
          throw new ToolError("AGENT_BUSY", `Agent masih menjalankan ${running.length} task pada project yang akan dicabut dari assignment-nya. Tunggu selesai atau paksa dengan force.`, { projectId: currentId, jobs: running.map((j) => j.id) });
        }
      }
    }
    this.agents.assignProjects(principalId, projectIds, activeProjectId);
    const profile = this.agents.getProfile(principalId);
    return { projectIds: profile?.projectIds ?? [...projectIds], activeProjectId: profile?.activeProjectId };
  }

  allRunningJobs(agentId?: string): { projectId: string; projectName: string; id: string; task: string; agentId?: string; agentLabel?: string }[] {
    const out: ReturnType<ProjectHost["allRunningJobs"]> = [];
    for (const rt of this.runtimes.values()) {
      for (const j of rt.tasks.runningJobs(agentId)) out.push({ projectId: rt.projectId, projectName: rt.projectName, ...j });
    }
    return out;
  }

  async revokeAgent(principalId: string, opts: { force?: boolean } = {}): Promise<{
    principalId: string; cancelledJobs: number; deniedApprovals: number; removedAssignments: number;
  }> {
    if (principalId === "static:shared") {
      throw new ToolError("INVALID_ARGS", "Static bearer bersama tidak dapat dicabut per agent. Terbitkan named token per model, cabut tokennya, lalu nonaktifkan static bearer bila tidak dipakai lagi.");
    }
    const accessibleBefore = this.accessibleProjectIds(principalId);
    const running = this.allRunningJobs(principalId).filter((j) => j.agentId === principalId);
    if (running.length > 0 && !opts.force) {
      throw new ToolError("AGENT_BUSY", `Agent masih menjalankan ${running.length} task. Tunggu selesai, batalkan tasknya, atau cabut paksa.`, { jobs: running.map((j) => j.id) });
    }
    let cancelledJobs = 0;
    for (const j of running) {
      const rt = this.runtimes.get(j.projectId);
      if (rt?.tasks.cancel(j.id)) cancelledJobs++;
    }
    let deniedApprovals = 0;
    for (const rt of this.runtimes.values()) {
      for (const p of rt.policy.listPending()) {
        if (p.requesterPrincipal === principalId && rt.policy.decide(p.id, false)) deniedApprovals++;
      }
    }
    if (principalId.startsWith("oauth:")) {
      try { this.shared.oauth.revokeClient(principalId.slice("oauth:".length)); } catch { /* credential sudah hilang tidak memblokir revoke profil */ }
    }
    this.agents.revoke(principalId);
    for (const pid of accessibleBefore) {
      const rt = this.runtimes.get(pid);
      try { rt?.activity.record({ source: "system", tool: "agent.revoke", argsSummary: principalId, ok: true, durationMs: 0 }); } catch { /* abaikan */ }
    }
    return { principalId, cancelledJobs, deniedApprovals, removedAssignments: accessibleBefore.length };
  }

  cleanupStaleAgents(olderThanDays = 30): { removed: number; ids: string[] } {
    const cutoff = new Date(Date.now() - Math.max(1, olderThanDays) * 86_400_000).toISOString();
    const ids: string[] = [];
    for (const profile of this.agents.list({ includeRevoked: true })) {
      if (profile.id === "static:shared") continue;
      if (profile.lastSeenAt >= cutoff) continue;
      if (this.allRunningJobs(profile.id).some((j) => j.agentId === profile.id)) continue;
      if (profile.id.startsWith("oauth:")) {
        try { this.shared.oauth.revokeClient(profile.id.slice("oauth:".length)); } catch { /* abaikan */ }
      }
      if (this.agents.removeProfile(profile.id)) ids.push(profile.id);
    }
    return { removed: ids.length, ids };
  }

  async freezeAllWorkplans(reason: FreezeReason): Promise<void> {
    for (const rt of this.runtimes.values()) {
      try { await rt.freezeWorkplan(reason); } catch { /* abaikan per runtime */ }
    }
  }

  private async disposeRuntimeInstance(runtime: Ctx, freezeReason: FreezeReason | null): Promise<void> {
    this.runtimes.delete(runtime.projectId);
    if (freezeReason) {
      try { await runtime.freezeWorkplan(freezeReason); } catch { /* abaikan */ }
    }
    try { runtime.workplans.dispose(); } catch { /* abaikan */ }
    try { await runtime.watcher?.close(); } catch { /* abaikan */ }
    try { await runtime.mcpBridge.closeAll(3000); } catch { /* abaikan */ }
    const upd = runtime.update;
    runtime.update = null;
    try { runtime.dispose(); } catch { /* abaikan */ }
    if (upd && upd !== this.update) {
      try { upd.dispose(); } catch { /* abaikan */ }
    }
  }

  async disposeRuntime(projectId: string, opts: { freeze?: boolean } = {}): Promise<void> {
    const runtime = this.runtimes.get(projectId);
    if (!runtime) return;
    await this.disposeRuntimeInstance(runtime, opts.freeze ? "project_switch" : null);
  }

  async removeProject(projectId: string): Promise<ProjectEntry> {
    const entry = this.projects.get(projectId);
    if (!entry) throw new ToolError("NOT_FOUND", `Project tidak terdaftar: ${projectId}`);
    if (this.projects.list().length <= 1) {
      throw new ToolError("INVALID_ARGS", "Project terakhir tidak dapat dihapus dari registry. Tambahkan project lain terlebih dahulu.");
    }
    await this.disposeRuntime(projectId, { freeze: true });
    this.projects.remove(projectId);
    this.agents.removeProjectFromAssignments(projectId);
    if (this.defaultProjectId === projectId) {
      this.defaultProjectId = this.projects.list()[0]?.id ?? "";
    }
    if (this.uiProjectId === projectId) {
      const fallback = this.projects.list()[0];
      if (fallback) await this.setUiProject(fallback.id);
    }
    return entry;
  }

  async disposeAll(opts: { freezeReason?: FreezeReason | null } = {}): Promise<void> {
    const freezeReason = opts.freezeReason === undefined ? "server_shutdown" : opts.freezeReason;
    for (const runtime of [...this.runtimes.values()]) {
      await this.disposeRuntimeInstance(runtime, freezeReason);
    }
  }

  /** Dipakai jalur legacy switchProjectRoot: ctx default yang berubah project menjadi runtime project barunya. */
  adoptLegacySwitch(ctx: Ctx, previousProjectId: string): void {
    if (previousProjectId && previousProjectId !== ctx.projectId && this.runtimes.get(previousProjectId) === ctx) {
      this.runtimes.delete(previousProjectId);
    }
    if (this.defaultProjectId === previousProjectId) this.defaultProjectId = ctx.projectId;
    this.uiProjectId = ctx.projectId;
    this.registerRuntime(ctx);
  }
}
