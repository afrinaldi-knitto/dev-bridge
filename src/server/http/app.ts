import { addSkillArchive, scanSkills } from "../core/skillImport.js";
import { addSkill, createSkill, libraryDir, listLibrary, listSkillFiles, readFileInSkill, removeSkill, saveSkillContent, setTargets } from "../core/skillLibrary.js";
import { listRoles, removeRole, rolesDir, saveRole, setRoleTargets } from "../core/roleLibrary.js";
import { parseFrontMatter } from "../core/projectRules.js";
import { readFile, stat } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, createReadStream, openSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import { decidePendingApproval, persistPolicy, revokeApprovedToolsForProject, updateExecutionMode, persistProjectMcpServer, refreshMcpBridge, refreshProjectTasks, removeProjectMcpServer, switchProjectRoot, type Ctx } from "../context.js";
import { validApprovedToolKey } from "../auth/token.js";
import { ExecutionMode, McpServerDefSchema, McpServerNameSchema } from "../config/schema.js";
import { scanProjectMcpJson } from "../core/mcpRegistry.js";
import {
  discoverHostMcpServers,
  isHostSourceId,
  migrateSecretsToVault,
  readHostMcpEntryBySource,
  type HostMcpSourceDef,
} from "../core/mcpDiscovery.js";
import { freshEnv, refreshFreshPath, resolveCommand } from "../core/commandEnv.js";
import { GuardError, ToolError, relPosix, resolveSafeDetailed } from "../core/pathGuard.js";
import { guessMime } from "../core/fileService.js";
import { detectPackageManager, gitDiff, gitInfo, gitStatus } from "../core/projectInfo.js";
import { analyticsToCsv, buildAnalyticsReport, type AnalyticsRange, type AnalyticsScope } from "../core/analytics.js";
import type { ProjectHost } from "../core/projectHost.js";
import { mountMcp } from "../mcp/route.js";
import { mountOAuth, originOf } from "./oauthRoutes.js";
import { cloudflaredVersion } from "../tunnel/cloudflaredLocator.js";
import { localOnly } from "./localOnly.js";

function sendError(res: Response, e: unknown) {
  if (e instanceof ToolError || e instanceof GuardError) {
    const code = e.code;
    const status =
      code === "NOT_FOUND" ? 404 :
      code === "VERSION_CONFLICT" ? 409 :
      code === "OUTSIDE_ROOT" || code === "DENIED_PATH" || code === "APPROVAL_DENIED" ? 403 :
      code === "APPROVAL_TIMEOUT" ? 408 :
      code === "TASK_NOT_ALLOWED" ? 403 :
      422;
    return res.status(status).json(e instanceof ToolError ? e.toJSON() : { error: code, message: e.message });
  }
  const msg = e instanceof Error ? e.message : String(e);
  if ((e as any)?.code === "ENOENT") return res.status(404).json({ error: "NOT_FOUND", message: msg });
  console.error(e);
  return res.status(500).json({ error: "INTERNAL", message: msg });
}

const ah = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => fn(req, res).catch((e) => sendError(res, e));

export function createApp(ctx: Ctx, opts: { launchKey?: string; mcpHostSources?: HostMcpSourceDef[]; host?: ProjectHost } = {}): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // hanya proxy lokal (cloudflared) yang dipercaya meneruskan X-Forwarded-*
  const host = opts.host;
  const baseCtx = ctx;
  if (host) {
    // Route UI membaca runtime project yang sedang dilihat operator (uiRuntime),
    // bukan runtime default. Field bersama (tunnel/oauth/vault/bus) identik di semua runtime.
    ctx = new Proxy(baseCtx, {
      get(target, prop) {
        const rt = host.uiRuntime() ?? target;
        if (rt === ctx) {
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        }
        const v = Reflect.get(rt, prop, rt);
        return typeof v === "function" ? v.bind(rt) : v;
      },
      set(target, prop, value) {
        const rt = host.uiRuntime() ?? target;
        if (rt === ctx) return Reflect.set(target, prop, value, target);
        return Reflect.set(rt, prop, value, rt);
      },
    }) as Ctx;
  }

  // CORS hanya untuk rute publik (/mcp, /oauth, /.well-known) yang diamankan bearer/PKCE tanpa cookie,
  // sehingga ACAO:* aman. Validator "Add custom connector" di claude.ai memanggil dari browser:
  // tanpa preflight OPTIONS yang sukses + WWW-Authenticate yang di-expose, hasilnya "No response from this URL".
  // Rute UI /api/* sengaja TIDAK diberi CORS.
  app.use((req, res, next) => {
    if (!/^\/(mcp(\/|$)|oauth\/|\.well-known\/)/.test(req.path)) return next();
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
      "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
      "Access-Control-Max-Age": "600",
    });
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  // /mcp dipasang PALING PERTAMA dengan bearer auth-nya sendiri (boleh lewat tunnel).
  // Gate singkat saat root berpindah: drain request MCP/API tanpa mematikan SSE/tunnel.
  let activeProjectRequests = 0;
  let switchingProject = false;
  app.use((req, res, next) => {
    const isMcp = req.path === "/mcp" || req.path.startsWith("/mcp/");
    const isApi = req.path.startsWith("/api/") && req.path !== "/api/events";
    if (!isMcp && !isApi) return next();
    const isSwitch = req.method === "POST" && req.path === "/api/project/switch";
    if (switchingProject && !isSwitch) return res.status(503).json({ error: "PROJECT_SWITCHING", message: "Project sedang berpindah; coba lagi sebentar." });
    if (isSwitch) return next();
    activeProjectRequests++;
    ctx.httpInflight.count++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        activeProjectRequests = Math.max(0, activeProjectRequests - 1);
        ctx.httpInflight.count = Math.max(0, ctx.httpInflight.count - 1);
      }
    };
    res.once("finish", release);
    res.once("close", release);
    next();
  });

  mountMcp(app, baseCtx, host);
  // OAuth discovery/authorize/token juga harus bisa dijangkau klien cloud (Gemini)
  // lewat tunnel; rute UI/API lain tetap diblokir localOnly di bawah.
  mountOAuth(app, ctx, opts.launchKey);

  app.use(localOnly({ port: () => ctx.port, launchKey: opts.launchKey }));
  app.use(express.json({ limit: "4mb" }));

  const recordUi = (tool: string, ok: boolean, started: number, error?: string) =>
    ctx.activity.record({ source: "ui", tool, argsSummary: tool, ok, durationMs: Date.now() - started, error });

  // ---- Projects (multi-project) ----
  app.get("/api/projects", ah(async (_req, res) => {
    if (!host) return res.json({ projects: [{ id: ctx.projectId, root: ctx.root, name: ctx.projectName, active: true, uiSelected: true }], uiProjectId: ctx.projectId });
    const entries = host.runtimeEntries().map(({ entry, runtime }) => ({
      ...entry,
      active: !!runtime,
      uiSelected: entry.id === host.uiProjectId,
      runningJobs: runtime ? runtime.tasks.runningJobs().length : 0,
      agents: host.agents.list().filter((a) => host.isAssigned(a.id, entry.id)).map((a) => a.id),
    }));
    res.json({ projects: entries, uiProjectId: host.uiProjectId, defaultProjectId: host.defaultProjectId });
  }));
  app.post("/api/projects", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const root = String(req.body?.root ?? "");
    const { entry, runtime } = await host.addProjectByRoot(root);
    if (req.body?.selectUi !== false) await host.setUiProject(entry.id);
    ctx.activity.record({ source: "ui", tool: "project.add", argsSummary: entry.root, ok: true, durationMs: 0 });
    res.json({ project: { ...entry, active: true, uiSelected: host.uiProjectId === entry.id }, root: runtime.root, projectId: runtime.projectId, name: runtime.projectName });
  }));
  app.post("/api/projects/select", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const id = String(req.body?.projectId ?? req.body?.id ?? "");
    const runtime = await host.setUiProject(id);
    res.json({ ok: true, uiProjectId: host.uiProjectId, root: runtime.root, projectId: runtime.projectId, name: runtime.projectName });
  }));
  app.delete("/api/projects/:id", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const removed = await host.removeProject(String(req.params.id ?? ""));
    res.json({ ok: true, removed, uiProjectId: host.uiProjectId });
  }));

  // ---- Agents (isolasi per agent) ----
  app.get("/api/agents", (_req, res) => {
    const agents = ctx.agents.list({ includeRevoked: true }).map((a) => {
      const assigned = host ? host.accessibleProjectIds(a.id) : [ctx.projectId];
      const running = host ? host.allRunningJobs(a.id).filter((j) => j.agentId === a.id) : ctx.tasks.runningJobs(a.id).map((j) => ({ ...j, projectId: ctx.projectId, projectName: ctx.projectName }));
      const workplans = host
        ? assigned.flatMap((pid) => {
            const rt = host.runtime(pid);
            return rt ? rt.workplans.activesList(a.id).map((w) => ({ projectId: pid, projectName: rt.projectName, id: w.id, label: w.label, status: w.status, taskId: w.id })) : [];
          })
        : ctx.workplans.activesList(a.id).map((w) => ({ projectId: ctx.projectId, projectName: ctx.projectName, id: w.id, label: w.label, status: w.status, taskId: w.id }));
      return { ...a, assignedProjectIds: assigned, activeProjectId: a.activeProjectId ?? (assigned.length === 1 ? assigned[0] : undefined), runningJobs: running, activeWorkplans: workplans };
    });
    res.json({ agents, currentAgentId: ctx.agents.current().id });
  });
  app.post("/api/agents/:id/alias", ah(async (req, res) => {
    const id = decodeURIComponent(String(req.params.id ?? ""));
    const alias = String(req.body?.alias ?? "");
    const rec = host ? host.agents.setCustomAlias(id, alias) : ctx.agents.setCustomAlias(id, alias);
    if (!rec) return res.status(404).json({ error: "NOT_FOUND", message: "Agent tidak ditemukan" });
    res.json({ ok: true, agent: rec });
  }));
  app.post("/api/agents/:id/assign", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const id = decodeURIComponent(String(req.params.id ?? ""));
    const projectIds = Array.isArray(req.body?.projectIds) ? req.body.projectIds.map((v: any) => String(v)) : [];
    const activeProjectId = req.body?.activeProjectId ? String(req.body.activeProjectId) : undefined;
    const result = host.assignProjects(id, projectIds, activeProjectId, { force: !!req.body?.force });
    res.json({ ok: true, agentId: id, ...result });
  }));
  app.post("/api/agents/:id/revoke", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const id = decodeURIComponent(String(req.params.id ?? ""));
    const result = await host.revokeAgent(id, { force: !!req.body?.force });
    res.json({ ok: true, ...result });
  }));
  app.delete("/api/agents/:id", ah(async (req, res) => {
    if (!host) throw new ToolError("NOT_SUPPORTED", "Mode multi-project belum aktif.");
    const id = decodeURIComponent(String(req.params.id ?? ""));
    if (host.allRunningJobs(id).some((j) => j.agentId === id)) throw new ToolError("AGENT_BUSY", "Agent masih menjalankan task.");
    const removed = host.agents.removeProfile(id);
    res.json({ ok: true, removed });
  }));

  // ---- Project / files ----
  app.get("/api/project", ah(async (_req, res) => {
    await refreshProjectTasks(ctx);
    let pkg: any = {};
    try { pkg = JSON.parse(await readFile(path.join(ctx.root, "package.json"), "utf8")); } catch { /* non-node */ }
    let tsconfig = false;
    try { await stat(path.join(ctx.root, "tsconfig.json")); tsconfig = true; } catch { tsconfig = false; }
    res.json({ root: ctx.root, name: pkg.name ?? path.basename(ctx.root), packageManager: await detectPackageManager(ctx.root), scripts: pkg.scripts ?? {}, tsconfig, git: await gitInfo(ctx.root), tasks: ctx.tasks.listTasks(), policy: ctx.policy.all(), killSwitch: ctx.policy.killSwitch, tunnel: ctx.tunnel.info() });
  }));
  app.get("/api/tree", ah(async (req, res) => res.json(await ctx.files.tree(String(req.query.path ?? ""), Number(req.query.depth ?? 3), req.query.glob ? String(req.query.glob) : undefined))));
  app.get("/api/file", ah(async (req, res) => res.json(await ctx.files.read(String(req.query.path ?? ""), undefined, undefined, "ui"))));
  app.get("/api/file/raw", ah(async (req, res) => {
    const reqPath = String(req.query.path ?? "").trim();
    if (!reqPath) throw new ToolError("NOT_FOUND", "path file kosong");
    const { abs, realRoot } = await resolveSafeDetailed(ctx.root, reqPath, ctx.config.denylist ?? []);
    const rel = relPosix(realRoot, abs);
    const st = await stat(abs);
    if (!st.isFile()) throw new ToolError("NOT_FOUND", `bukan file biasa: ${rel}`);
    const mime = guessMime(rel);
    const total = st.size;
    res.set({
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
    });
    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=/i.test(rangeHeader)) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!m) {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      }
      const startStr = m[1] ?? "";
      const endStr = m[2] ?? "";
      let start: number;
      let end: number;
      if (startStr === "" && endStr === "") {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      } else if (startStr === "") {
        const suffix = Number(endStr);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.set("Content-Range", `bytes */${total}`);
          return res.status(416).end();
        }
        start = Math.max(0, total - suffix);
        end = Math.max(0, total - 1);
      } else {
        start = Number(startStr);
        end = endStr === "" ? total - 1 : Number(endStr);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      }
      end = Math.min(end, total - 1);
      res.status(206).set({
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(end - start + 1),
      });
      createReadStream(abs, { start, end }).on("error", () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); }).pipe(res);
      return;
    }
    res.set("Content-Length", String(total));
    if (total === 0) return res.status(200).end();
    createReadStream(abs).on("error", () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); }).pipe(res);
  }));
  app.put("/api/file", ah(async (req, res) => {
    const t0 = Date.now();
    ctx.agentStatus.setActivity(`Mengedit ${String(req.body.path)} (UI)`, "write_file", "ui");
    try {
      const r = await ctx.files.write(String(req.body.path), String(req.body.content ?? ""), req.body.expectedVersion, false, "ui");
      recordUi("write_file(UI)", true, t0);
      res.json(r);
    } catch (e) { recordUi("write_file(UI)", false, t0, (e as any)?.code); throw e; }
  }));
  app.post("/api/fs/mkdir", ah(async (req, res) => res.json(await ctx.files.makeDir(String(req.body.path), "ui"))));
  app.post("/api/fs/move", ah(async (req, res) => res.json(await ctx.files.move(String(req.body.from), String(req.body.to), "ui"))));
  app.post("/api/fs/delete", ah(async (req, res) => res.json(await ctx.files.deletePath(String(req.body.path), !!req.body.recursive, "ui"))));
  app.get("/api/search", ah(async (req, res) => res.json(await ctx.files.search(String(req.query.q ?? ""), { path: req.query.path ? String(req.query.path) : undefined, glob: req.query.glob ? String(req.query.glob) : undefined }))));

  // ---- Tasks ----
  app.get("/api/tasks", ah(async (_req, res) => { await refreshProjectTasks(ctx); res.json({ tasks: ctx.tasks.listTasks(), diagnostics: ctx.tasks.lastDiagnostics }); }));
  app.post("/api/tasks/:name/run", ah(async (req, res) => {
    await refreshProjectTasks(ctx);
    const name = req.params.name!;
    const def = ctx.config.tasks[name];
    if (!def) return res.status(404).json({ error: "TASK_NOT_ALLOWED", message: `task ${name} tidak ada di allowlist` });
    ctx.agentStatus.setActivity(/render|build/i.test(name) ? `Merender / membangun: ${name} (UI)` : `Menjalankan tugas ${name} (UI)`, "run_task", "ui");
    const result = await ctx.tasks.run(name, req.body?.args ?? {}, req.body?.waitSeconds ?? 55);
    ctx.activity.record({ source: "ui", tool: `run_task:${name}`, argsSummary: JSON.stringify(req.body?.args ?? {}), ok: true, durationMs: 0 });
    res.json(result);
  }));
  app.get("/api/tasks/jobs/:id", ah(async (req, res) => {
    const job = ctx.tasks.getJob(req.params.id!);
    if (!job) return res.status(404).json({ error: "NOT_FOUND", message: "job tidak ditemukan" });
    res.json(ctx.tasks.snapshot(job, Number(req.query.since ?? 0)));
  }));
  app.post("/api/tasks/jobs/:id/cancel", ah(async (req, res) => res.json({ cancelled: ctx.tasks.cancel(req.params.id!) })));
  app.get("/api/diagnostics", (_req, res) => res.json({ diagnostics: ctx.tasks.lastDiagnostics }));

  // ---- Execution mode: satu pusat konfigurasi owner-level ----
  app.get("/api/execution", (_req, res) => res.json({
    projectId: ctx.projectId,
    mode: ctx.executionMode,
    securityProfile: ctx.config.securityProfile,
    warning: ctx.executionWarning ?? null,
    policy: ctx.policy.all(),
    approvedTools: ctx.policy.listApprovedTools(),
  }));
  app.put("/api/execution", ah(async (req, res) => {
    const parsed = ExecutionMode.safeParse(req.body?.mode);
    if (!parsed.success) throw new ToolError("INVALID_ARGS", "mode eksekusi tidak valid");
    const mode = await updateExecutionMode(ctx, parsed.data);
    ctx.activity.record({ source: "ui", tool: "execution.mode", argsSummary: mode, ok: true, durationMs: 0 });
    res.json({ ok: true, projectId: ctx.projectId, mode, securityProfile: ctx.config.securityProfile, policy: ctx.policy.all(), approvedTools: ctx.policy.listApprovedTools() });
  }));

  // ---- Approvals / policy / kill switch ----
  app.get("/api/approvals", (_req, res) => res.json({
    pending: ctx.policy.listPending(),
    approvedTools: ctx.policy.listApprovedTools(),
    policy: ctx.policy.all(),
    killSwitch: ctx.policy.killSwitch,
  }));
  app.post("/api/approvals/clear", ah(async (_req, res) => res.json({ cleared: ctx.policy.clearPendingAll() })));
  app.post("/api/approvals/revoke", ah(async (req, res) => {
    const all = req.body?.all === true;
    const tool = all ? undefined : String(req.body?.tool ?? "").trim();
    if (!all && (!tool || !validApprovedToolKey(tool))) {
      return res.status(400).json({ error: "INVALID_POLICY", message: `nama tool tidak valid: ${JSON.stringify(tool)}` });
    }
    const approvedTools = await revokeApprovedToolsForProject(ctx, tool);
    res.json({ ok: true, approvedTools });
  }));
  app.post("/api/approvals/:id", ah(async (req, res) => {
    const result = await decidePendingApproval(ctx, req.params.id!, req.body?.decision === "approve");
    res.json(result);
  }));
  app.put("/api/policy", ah(async (req, res) => {
    const tool = String(req.body?.tool ?? "");
    const value = String(req.body?.value ?? "");
    if (!/^[a-z][a-z0-9_]*$/.test(tool) || tool.length > 64) {
      return res.status(400).json({ error: "INVALID_POLICY", message: `nama tool tidak valid: ${JSON.stringify(tool)}` });
    }
    if (!["allow", "ask", "deny"].includes(value)) {
      return res.status(400).json({ error: "INVALID_POLICY", message: `nilai policy harus allow|ask|deny: ${JSON.stringify(value)}` });
    }
    // Persist ke devbridge.config.json agar tidak hilang saat restart.
    const policy = await persistPolicy(ctx, tool, value as "allow" | "ask" | "deny");
    res.json({ policy });
  }));
  app.post("/api/killswitch", ah(async (req, res) => {
    ctx.policy.setKillSwitch(!!req.body?.on);
    if (ctx.policy.killSwitch) ctx.tasks.cancelAll();
    ctx.bus.emitEvent({ type: "killswitch", on: ctx.policy.killSwitch });
    res.json({ killSwitch: ctx.policy.killSwitch });
  }));

  // ---- Checkpoints / git ----
  app.get("/api/checkpoints", ah(async (_req, res) => res.json({ checkpoints: await ctx.checkpoints.list() })));
  app.post("/api/checkpoints", ah(async (_req, res) => {
    // Tombol "+ Checkpoint sekarang" = snapshot SELURUH project (sama seperti git_checkpoint agent).
    const snap = await ctx.checkpoints.snapshotAll();
    ctx.bus.emitEvent({ type: "checkpoint.created", id: snap.id });
    res.json({ checkpointId: snap.id, files: snap.files, skippedLarge: snap.skippedLarge });
  }));
  app.post("/api/checkpoints/:id/restore", ah(async (req, res) => {
    const r = await ctx.checkpoints.restore(req.params.id!);
    ctx.analytics.record({ kind: "checkpoint_restore", tool: "ui.checkpoint_restore", ok: true, detail: req.params.id });
    res.json(r);
  }));

  // ---- Vault secret lokal (hanya nama yang terekspos; nilai TIDAK pernah dibaca balik lewat API) ----
  app.get("/api/vault", (_req, res) => res.json({ keys: ctx.vault.names() }));
  app.post("/api/vault", ah(async (req, res) => {
    ctx.vault.set(String(req.body?.name ?? ""), String(req.body?.value ?? ""));
    ctx.activity.record({ source: "ui", tool: "vault.set", argsSummary: String(req.body?.name ?? ""), ok: true, durationMs: 0 });
    res.json({ keys: ctx.vault.names() });
  }));
  app.delete("/api/vault/:name", ah(async (req, res) => {
    const removed = ctx.vault.delete(String(req.params.name ?? ""));
    res.json({ removed, keys: ctx.vault.names() });
  }));
  // ---- Changes (panel kiri UI: dibuat/diubah/dihapus + diff) ----
  app.get("/api/changes", ah(async (_req, res) => res.json(await ctx.changes.listChanges())));
  app.get("/api/changes/diff", ah(async (req, res) => res.json(await ctx.changes.getDiff(String(req.query.path ?? "")))));
  app.post("/api/changes/reset-baseline", ah(async (_req, res) => {
    await ctx.changes.resetBaseline();
    res.json(await ctx.changes.listChanges());
  }));

  app.get("/api/git/status", ah(async (_req, res) => res.json({ status: await gitStatus(ctx.root) })));
  app.get("/api/git/diff", ah(async (req, res) => res.json({ diff: await gitDiff(ctx.root, req.query.path ? String(req.query.path) : undefined, req.query.against ? String(req.query.against) : undefined) })));

  // ---- Activity + status agent live (panel Tasks; mendukung filter ?agentId= untuk isolasi tampilan) ----
  app.get("/api/activity", (req, res) => {
    const agentId = typeof req.query.agentId === "string" && req.query.agentId.trim() ? req.query.agentId.trim() : undefined;
    res.json({ entries: ctx.activity.list(Number(req.query.limit ?? 100), agentId ? { agentId } : undefined) });
  });
  app.get("/api/agent-status", (req, res) => {
    const agentId = typeof req.query.agentId === "string" && req.query.agentId.trim() ? req.query.agentId.trim() : undefined;
    res.json(ctx.agentStatus.snapshot(agentId));
  });
  app.get("/api/file-locks", (_req, res) => res.json({ locks: ctx.fileLocks.list() }));

  // ---- Workplan & handoff per-project (READ-ONLY: hanya agent/lifecycle server yang boleh mengubah) ----
  app.get("/api/workplan", ah(async (req, res) => {
    const agentId = typeof req.query.agentId === "string" && req.query.agentId.trim() ? req.query.agentId.trim() : undefined;
    const snap = ctx.workplans.snapshot(agentId);
    const history = agentId
      ? snap.history.filter((h) => h.assignedAgent === agentId || h.lastAgent === agentId || h.createdByAgent === agentId)
      : snap.history;
    res.json({ ...snap, history: history.slice(-5).reverse() });
  }));

  // ---- AI Analytics (STRICTLY READ-ONLY: agregasi + ekspor JSON/CSV, tanpa mutasi) ----
  const parseAnalyticsQuery = (req: Request) => ({
    scope: (req.query.scope === "all" ? "all" : "project") as AnalyticsScope,
    range: (["session", "24h", "7d", "30d", "all"].includes(String(req.query.range)) ? String(req.query.range) : "7d") as AnalyticsRange,
    agentId: typeof req.query.agentId === "string" && req.query.agentId.trim() ? req.query.agentId.trim() : undefined,
  });
  app.get("/api/analytics", ah(async (req, res) => {
    const report = await buildAnalyticsReport(ctx, host, parseAnalyticsQuery(req));
    res.set("Cache-Control", "no-store");
    res.json(report);
  }));
  app.get("/api/analytics/export", ah(async (req, res) => {
    const q = parseAnalyticsQuery(req);
    const format = String(req.query.format ?? "json").toLowerCase() === "csv" ? "csv" : "json";
    const report = await buildAnalyticsReport(ctx, host, q);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeScope = q.scope === "all" ? "all-projects" : ctx.projectName.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32) || "project";
    res.set("Cache-Control", "no-store");
    if (format === "csv") {
      res.set("Content-Type", "text/csv; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename="devbridge-analytics-${safeScope}-${q.range}-${stamp}.csv"`);
      return res.send(analyticsToCsv(report));
    }
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="devbridge-analytics-${safeScope}-${q.range}-${stamp}.json"`);
    return res.send(JSON.stringify(report, null, 2) + "\n");
  }));

  // ---- Pustaka Skill (khusus pemilik) ----
  app.get("/api/skills", ah(async (_req, res) => {
    const skills = (await listLibrary()).map((s) => ({ name: s.name, target: s.target, description: parseFrontMatter(s.content).description ?? "" }));
    res.json({ dir: libraryDir(), skills });
  }));
  app.post("/api/skills", ah(async (req, res) => {
    const { source, name, description, body, force } = req.body ?? {};
    if (typeof source === "string" && source.trim()) await addSkill(source.trim(), force === true);
    else await createSkill(String(name ?? ""), String(description ?? ""), String(body ?? ""));
    res.json({ ok: true });
  }));
  const skillPath = async (name: unknown) => {
    const found = (await listLibrary()).find((s) => s.name === String(name));
    if (!found) throw new ToolError("NOT_FOUND", "skill tidak ditemukan");
    return path.join(libraryDir(), found.name);
  };
  app.get("/api/skills/scan", ah(async (_req, res) => { res.json({ found: await scanSkills() }); }));
  app.post("/api/skills/upload", express.raw({ type: "application/octet-stream", limit: "20mb" }), ah(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new ToolError("INVALID_ARGS", "file kosong");
    res.json({ name: await addSkillArchive(req.body, String(req.query.name ?? "skill.zip"), req.query.replace === "1") });
  }));
  app.put("/api/skills/:name/content", ah(async (req, res) => {
    await saveSkillContent(String(req.params.name), String(req.body?.content ?? ""));
    res.json({ ok: true });
  }));
  app.get("/api/skills/:name/files", ah(async (req, res) => { res.json({ files: await listSkillFiles(await skillPath(req.params.name)) }); }));
  app.get("/api/skills/:name/file", ah(async (req, res) => { res.json(await readFileInSkill(await skillPath(req.params.name), String(req.query.path ?? ""))); }));
  app.delete("/api/skills/:name", ah(async (req, res) => {
    await skillPath(req.params.name);
    await removeSkill(String(req.params.name));
    res.json({ ok: true });
  }));
  app.put("/api/skills/:name", ah(async (req, res) => {
    const t = req.body?.target;
    if (t !== "*" && !(Array.isArray(t) && t.every((x) => typeof x === "string"))) throw new ToolError("INVALID_ARGS", "target harus '*' atau daftar id project");
    await setTargets(String(req.params.name), t);
    res.json({ ok: true });
  }));

  // ---- Pustaka Role (khusus pemilik) ----
  app.get("/api/roles", ah(async (_req, res) => { res.json({ dir: rolesDir(), roles: await listRoles() }); }));
  app.post("/api/roles", ah(async (req, res) => {
    await saveRole(String(req.body?.name ?? ""), String(req.body?.content ?? ""), true);
    res.json({ ok: true });
  }));
  app.put("/api/roles/:name/content", ah(async (req, res) => {
    await saveRole(String(req.params.name), String(req.body?.content ?? ""), false);
    res.json({ ok: true });
  }));
  app.delete("/api/roles/:name", ah(async (req, res) => {
    await removeRole(String(req.params.name));
    res.json({ ok: true });
  }));
  app.put("/api/roles/:name", ah(async (req, res) => {
    const t = req.body?.target;
    if (t !== "*" && !(Array.isArray(t) && t.every((x) => typeof x === "string"))) throw new ToolError("INVALID_ARGS", "target harus '*' atau daftar id project");
    await setRoleTargets(String(req.params.name), t);
    res.json({ ok: true });
  }));

  // ---- MCP Eksternal Hub (global ~/.devbridge/mcp.json + project devbridge.config.json; lokal saja) ----
  app.get("/api/mcp/servers", ah(async (_req, res) => {
    const importScan = await scanProjectMcpJson(ctx.root, ctx.mcpRegistry.getGlobalServers(), ctx.config.mcpServers ?? {});
    res.json({
      servers: ctx.mcpBridge.listSnapshots(),
      vaultKeys: ctx.vault.names(),
      importScan: importScan.found
        ? { found: true, path: importScan.path, count: importScan.candidates.length, skipped: importScan.skipped, error: importScan.error }
        : { found: false, path: importScan.path, count: 0, skipped: [] },
    });
  }));
  app.post("/api/mcp/servers", ah(async (req, res) => {
    const nameParsed = McpServerNameSchema.safeParse(String(req.body?.name ?? "").trim());
    if (!nameParsed.success) throw new ToolError("INVALID_ARGS", nameParsed.error.issues[0]?.message ?? "nama server MCP tidak valid");
    const defParsed = McpServerDefSchema.safeParse(req.body?.def);
    if (!defParsed.success) {
      throw new ToolError("INVALID_ARGS", `konfigurasi MCP tidak valid: ${defParsed.error.issues.map((i) => `${i.path.join(".") || "def"}: ${i.message}`).join("; ")}`);
    }
    const scope = req.body?.scope === "project" ? "project" : "global";
    const name = nameParsed.data;
    const def = defParsed.data;
    if (scope === "project") {
      await persistProjectMcpServer(ctx, name, def);
      // Ditambahkan eksplisit oleh pemilik dari UI lokal -> langsung setujui trustHash.
      await ctx.mcpRegistry.approveTrust(ctx.projectId, name, def);
      await refreshMcpBridge(ctx);
    } else {
      await ctx.mcpRegistry.setGlobalServer(name, def);
      await refreshMcpBridge(ctx);
    }
    ctx.activity.record({ source: "ui", tool: "mcp.upsert", argsSummary: `${scope}:${name} (${def.transport})`, ok: true, durationMs: 0 });
    res.json({ ok: true, name, scope, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.delete("/api/mcp/servers/:scope/:name", ah(async (req, res) => {
    const scope = req.params.scope === "project" ? "project" : "global";
    const name = String(req.params.name ?? "");
    let removed = false;
    if (scope === "project") {
      removed = await removeProjectMcpServer(ctx, name);
    } else {
      removed = await ctx.mcpRegistry.removeGlobalServer(name);
      await refreshMcpBridge(ctx);
    }
    ctx.activity.record({ source: "ui", tool: "mcp.remove", argsSummary: `${scope}:${name}`, ok: removed, durationMs: 0 });
    res.json({ removed, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/servers/:name/trust", ah(async (req, res) => {
    const name = String(req.params.name ?? "");
    const spec = ctx.mcpBridge.getServer(name);
    if (!spec || spec.scope !== "project") throw new ToolError("NOT_FOUND", `server MCP project tidak ditemukan: ${name}`);
    const approve = req.body?.approve !== false;
    if (approve) await ctx.mcpRegistry.approveTrust(ctx.projectId, name, spec.def);
    else await ctx.mcpRegistry.revokeTrust(ctx.projectId, name);
    await refreshMcpBridge(ctx);
    ctx.activity.record({ source: "ui", tool: approve ? "mcp.trust_approve" : "mcp.trust_revoke", argsSummary: name, ok: true, durationMs: 0 });
    res.json({ ok: true, trusted: approve, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/servers/:name/toggle", ah(async (req, res) => {
    const name = String(req.params.name ?? "");
    const spec = ctx.mcpBridge.getServer(name);
    if (!spec) throw new ToolError("NOT_FOUND", `server MCP tidak ditemukan: ${name}`);
    const enabled = req.body?.enabled !== false;
    const nextDef = { ...spec.def, enabled };
    if (spec.scope === "project") await persistProjectMcpServer(ctx, name, nextDef);
    else await ctx.mcpRegistry.setGlobalServer(name, nextDef);
    await refreshMcpBridge(ctx);
    ctx.activity.record({ source: "ui", tool: "mcp.toggle", argsSummary: `${name}=${enabled}`, ok: true, durationMs: 0 });
    res.json({ ok: true, enabled, servers: ctx.mcpBridge.listSnapshots() });
  }));
  const selfMcpUrls = () => {
    const urls = [`http://127.0.0.1:${ctx.port}/mcp`, `http://localhost:${ctx.port}/mcp`];
    if (ctx.tunnel.publicUrl) urls.push(`${ctx.tunnel.publicUrl}/mcp`);
    return urls;
  };
  app.get("/api/mcp/discover", ah(async (_req, res) => {
    const result = await discoverHostMcpServers({
      root: ctx.root,
      existingGlobal: ctx.mcpRegistry.getGlobalServers(),
      existingProject: ctx.config.mcpServers ?? {},
      vault: ctx.vault,
      selfUrls: selfMcpUrls(),
      sources: opts.mcpHostSources,
    });
    res.json(result);
  }));
  app.post("/api/mcp/import/host", ah(async (req, res) => {
    const sourceId = String(req.body?.sourceId ?? "").trim();
    if (!isHostSourceId(sourceId)) {
      throw new ToolError("INVALID_ARGS", `sourceId tidak valid: ${JSON.stringify(sourceId)}`);
    }
    const nameParsed = McpServerNameSchema.safeParse(String(req.body?.name ?? "").trim());
    if (!nameParsed.success) {
      throw new ToolError("INVALID_ARGS", nameParsed.error.issues[0]?.message ?? "nama server MCP tidak valid");
    }
    const name = nameParsed.data;
    const rawScope = req.body?.scope;
    if (rawScope !== undefined && rawScope !== "project" && rawScope !== "global") {
      throw new ToolError("INVALID_ARGS", "scope harus 'global' atau 'project'.");
    }
    const scope: "global" | "project" = rawScope === "project" || rawScope === "global"
      ? rawScope
      : sourceId === "project"
        ? "project"
        : "global";
    const entryDef = await readHostMcpEntryBySource({
      root: ctx.root,
      sourceId,
      name,
      selfUrls: selfMcpUrls(),
      sources: opts.mcpHostSources,
    });
    const { def: migratedDef, migratedKeys } = migrateSecretsToVault(name, entryDef, ctx.vault);
    // Default selalu nonaktif agar tidak ada auto-spawn / request keluar sebelum pemilik klik Connect.
    const nextDef = { ...migratedDef, enabled: false };
    if (scope === "project") {
      await persistProjectMcpServer(ctx, name, nextDef);
    } else {
      await ctx.mcpRegistry.setGlobalServer(name, nextDef);
    }
    await refreshMcpBridge(ctx);
    ctx.activity.record({
      source: "ui",
      tool: "mcp.import_host",
      argsSummary: `${scope}:${sourceId}:${name} (vault:${migratedKeys.length})`,
      ok: true,
      durationMs: 0,
    });
    res.json({ ok: true, name, scope, sourceId, migratedKeys, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/servers/:name/connect", ah(async (req, res) => {
    const name = String(req.params.name ?? "");
    const spec = ctx.mcpBridge.getServer(name);
    if (!spec) throw new ToolError("NOT_FOUND", `server MCP tidak ditemukan: ${name}`);
    if (spec.scope === "project" && !spec.trusted) {
      throw new ToolError("APPROVAL_DENIED", `Server MCP project '${name}' belum disetujui pemilik.`, {
        hint: "Klik 'Izinkan' terlebih dahulu sebelum menghubungkan server project.",
      });
    }
    if (!spec.enabled) {
      const nextDef = { ...spec.def, enabled: true };
      if (spec.scope === "project") await persistProjectMcpServer(ctx, name, nextDef);
      else await ctx.mcpRegistry.setGlobalServer(name, nextDef);
      await refreshMcpBridge(ctx);
    }
    const snap = await ctx.mcpBridge.connect(name);
    ctx.activity.record({ source: "ui", tool: "mcp.connect", argsSummary: `${name} (${snap.toolCount} tools)`, ok: true, durationMs: 0 });
    res.json({ ok: true, server: snap, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/servers/:name/disconnect", ah(async (req, res) => {
    const name = String(req.params.name ?? "");
    const snap = await ctx.mcpBridge.disconnect(name);
    ctx.activity.record({ source: "ui", tool: "mcp.disconnect", argsSummary: name, ok: true, durationMs: 0 });
    res.json({ ok: true, server: snap, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/servers/:name/reconnect", ah(async (req, res) => {
    const name = String(req.params.name ?? "");
    const snap = await ctx.mcpBridge.reconnect(name);
    ctx.activity.record({ source: "ui", tool: "mcp.reconnect", argsSummary: `${name} (${snap.toolCount} tools)`, ok: true, durationMs: 0 });
    res.json({ ok: true, server: snap, servers: ctx.mcpBridge.listSnapshots() });
  }));
  app.post("/api/mcp/import/preview", ah(async (_req, res) => {
    const scan = await scanProjectMcpJson(ctx.root, ctx.mcpRegistry.getGlobalServers(), ctx.config.mcpServers ?? {});
    res.json(scan);
  }));
  app.post("/api/mcp/import/apply", ah(async (req, res) => {
    const scan = await scanProjectMcpJson(ctx.root, ctx.mcpRegistry.getGlobalServers(), ctx.config.mcpServers ?? {});
    if (!scan.found || scan.error) throw new ToolError("NOT_FOUND", scan.error ?? ".mcp.json tidak ditemukan di root project");
    const wanted = new Set(Array.isArray(req.body?.names) ? req.body.names.map(String) : []);
    const scope = req.body?.scope === "global" ? "global" : "project";
    const imported: string[] = [];
    for (const c of scan.candidates) {
      if (wanted.size && !wanted.has(c.name)) continue;
      // Default nonaktif saat import agar pemilik meninjau sebelum mengaktifkan.
      const def = { ...c.def, enabled: false };
      if (scope === "global") await ctx.mcpRegistry.setGlobalServer(c.name, def);
      else await persistProjectMcpServer(ctx, c.name, def);
      imported.push(c.name);
    }
    await refreshMcpBridge(ctx);
    ctx.activity.record({ source: "ui", tool: "mcp.import", argsSummary: `${scope}: ${imported.join(", ")}`, ok: true, durationMs: 0 });
    res.json({ ok: true, imported, servers: ctx.mcpBridge.listSnapshots() });
  }));

  // ---- Tunnel ----
  app.get("/api/tunnel", ah(async (_req, res) => res.json({ ...ctx.tunnel.info(), cloudflared: await cloudflaredVersion(), tokenMaskedHint: "Lihat token di log CLI / panel Connection (hanya pemilik mesin ini yang bisa membukanya)." })));
  app.post("/api/tunnel/start", ah(async (req, res) => {
    const rawMode = String(req.body?.mode ?? ctx.config.tunnel?.mode ?? "quick");
    if (!["quick", "named", "tailscale", "off"].includes(rawMode)) {
      throw new ToolError("INVALID_ARGS", `mode tunnel tidak valid: ${rawMode} (pilih quick, named, tailscale, atau off)`);
    }
    const mode = rawMode as "quick" | "named" | "tailscale" | "off";
    const name = String(req.body?.name ?? ctx.config.tunnel?.name ?? "").trim();
    const hostname = String(req.body?.hostname ?? ctx.config.tunnel?.hostname ?? "").trim();
    if (mode === "named" && !name) {
      throw new ToolError("INVALID_ARGS", "nama tunnel wajib diisi untuk mode Named Tunnel");
    }
    ctx.tunnel.start({ mode, port: ctx.port, name: name || undefined, hostname: hostname || undefined });
    res.json(ctx.tunnel.info());
  }));
  app.post("/api/tunnel/stop", (_req, res) => { ctx.tunnel.stop(); res.json(ctx.tunnel.info()); });
  app.post("/api/tunnel/test", ah(async (_req, res) => {
    try {
      const base = ctx.tunnel.publicUrl ?? `http://127.0.0.1:${ctx.port}`;
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}`, accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "devbridge-ui-test", version: "0.1.0" } } }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await r.text();
      res.json({ ok: r.ok, status: r.status, via: `${base}/mcp`, bodyPreview: text.slice(0, 400) });
    } catch (e: any) {
      res.json({ ok: false, error: String(e?.message ?? e) });
    }
  }));

  // ---- OAuth pending approvals (lokal saja; yang datang via tunnel menunggu di sini) ----
  app.get("/api/oauth/pending", (_req, res) => res.json({ pending: ctx.oauth.listPending() }));
  app.get("/api/oauth/clients", (_req, res) => res.json({ clients: ctx.oauth.listClients() }));
  app.post("/api/oauth/pending/clear", ah(async (_req, res) => res.json({ cleared: ctx.oauth.denyAllPending() })));
  app.post("/api/oauth/clients/clear", ah(async (_req, res) => res.json({ removed: ctx.oauth.clearDynamicClients() })));
  app.post("/api/oauth/clients/:id/approve", ah(async (req, res) => res.json({ approved: ctx.oauth.approveClient(req.params.id!) })));
  app.post("/api/oauth/pending/:id", ah(async (req, res) => {
    const p = ctx.oauth.decidePending(req.params.id!, req.body?.decision === "approve");
    if (p) ctx.bus.emitEvent({ type: "approval.resolved", id: p.id, decision: p.status });
    res.json({ decided: !!p, status: p?.status ?? "expired" });
  }));

  // Info koneksi untuk pemilik mesin (rute ini hanya lolos bila cookie launch-key valid / tanpa launch-key di mode test).
  app.get("/api/connection", (req, res) => {
    const origin = ctx.tunnel.publicUrl ?? `http://127.0.0.1:${ctx.port}`;
    res.json({
      localMcpUrl: `http://127.0.0.1:${ctx.port}/mcp`,
      secretPathMcpUrl: `http://127.0.0.1:${ctx.port}/mcp/${ctx.token}`,
      publicUrl: ctx.tunnel.publicUrl ?? null,
      publicMcpUrl: ctx.tunnel.publicUrl ? `${ctx.tunnel.publicUrl}/mcp` : null,
      token: ctx.token,
      tunnel: ctx.tunnel.info(),
      // Untuk Gemini: bila field Client ID/Secret dikosongkan, Gemini mendaftar
      // sendiri via DCR. Bila diisi manual, pakai client statis ini.
      oauth: {
        enabled: ctx.oauth.enabled,
        clientId: ctx.oauth.staticClientId,
        clientSecret: ctx.oauth.staticSecret,
        authorizationUrl: `${origin}/oauth/authorize`,
        tokenUrl: `${origin}/oauth/token`,
        registrationUrl: `${origin}/oauth/register`,
        protectedResourceUrl: `${origin}/.well-known/oauth-protected-resource`,
        _originSeen: originOf(req),
      },
    });
  });

  // ---- Dialog folder native (tombol Ubah di Project root) ----
  app.get("/api/fs/pick-folder", ah(async (req, res) => {
    const initialRaw = typeof req.query.initial === "string" && req.query.initial.trim() ? req.query.initial.trim() : ctx.root;
    const initialDir = path.resolve(initialRaw);
    const run = (cmd: string, args: string[], extraEnv?: Record<string, string>) => new Promise<{ ok: boolean; out: string; err?: string }>((resolve) => {
      execFile(
        cmd,
        args,
        { timeout: 600_000, windowsHide: true, maxBuffer: 1_000_000, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
        (err, stdout, stderr) =>
          resolve({ ok: !err, out: String(stdout).trim(), err: err ? String(stderr || err.message).trim() : undefined }),
      );
    });
    let r: { ok: boolean; out: string; err?: string };
    if (process.platform === "win32") {
      // Gunakan OpenFileDialog agar membuka File Explorer modern (bukan dialog pohon lama FolderBrowserDialog).
      // Path awal dikirim lewat env agar aman dari karakter kutip/khusus di PowerShell.
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "[System.Windows.Forms.Application]::EnableVisualStyles();",
        "$owner = New-Object System.Windows.Forms.Form;",
        "$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.FormBorderStyle = 'None'; $owner.Opacity = 0; $owner.Width = 1; $owner.Height = 1; $owner.StartPosition = 'CenterScreen';",
        "$d = New-Object System.Windows.Forms.OpenFileDialog;",
        "$d.Title = 'Pilih folder project untuk DevBridge';",
        "$d.ValidateNames = $false; $d.CheckFileExists = $false; $d.CheckPathExists = $true;",
        "$d.FileName = 'Pilih folder ini';",
        "if ($env:DEVBRIDGE_PICK_INITIAL -and (Test-Path -LiteralPath $env:DEVBRIDGE_PICK_INITIAL -PathType Container)) { $d.InitialDirectory = $env:DEVBRIDGE_PICK_INITIAL }",
        "try { $owner.Show(); $owner.Activate(); $owner.BringToFront(); $res = $d.ShowDialog($owner); if ($res -eq [System.Windows.Forms.DialogResult]::OK) { $p = Split-Path -Parent $d.FileName; if ($p) { Write-Output $p } } } finally { $d.Dispose(); $owner.Close(); $owner.Dispose() }",
      ].join(" ");
      r = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { DEVBRIDGE_PICK_INITIAL: initialDir });
    } else if (process.platform === "darwin") {
      r = await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "Pilih folder project untuk DevBridge")']);
    } else {
      r = await run("zenity", ["--file-selection", "--directory", "--title=Pilih folder project untuk DevBridge"]);
    }
    if (!r.ok) throw new ToolError("INTERNAL", `dialog folder tidak tersedia: ${r.err || "dibatalkan"} (ketik path manual bila perlu)`);
    res.json({ path: r.out || null });
  }));

  // ---- Doctor (kartu Pemeriksaan di layar Hubungkan) ----
  app.get("/api/doctor", ah(async (_req, res) => {
    await refreshFreshPath().catch(() => ""); // deteksi tool yang baru di-install selalu akurat di sini
    const chk = (cmd: string, args: string[]) => new Promise<{ ok: boolean; detail: string }>((resolve) => {
      // PATH segar registry: rg/git yang baru di-install tetap terdeteksi walau server sudah lama jalan.
      const exe = resolveCommand(cmd) ?? cmd;
      execFile(exe, args, { timeout: 10_000, env: freshEnv(), windowsHide: true }, (err, stdout) => resolve({ ok: !err, detail: err ? "tidak ditemukan" : stdout.trim().split("\n")[0]! }));
    });
    const [git, rg] = await Promise.all([chk("git", ["--version"]), chk("rg", ["--version"])]);
    const cf = await cloudflaredVersion();
    const nodeMajor = Number(process.version.slice(1).split(".")[0]);
    res.json({ checks: [
      { name: "node", ok: nodeMajor >= 20, detail: process.version },
      { name: "git", ...git },
      { name: "cloudflared", ok: !!cf, detail: cf ?? "tidak ditemukan" },
      { name: "ripgrep", ...rg },
    ] });
  }));

  // ---- Update lokal (Local Build & Apply; tanpa git pull/push; tunnel tidak ikut restart) ----
  app.get("/api/update/status", ah(async (_req, res) => {
    if (!ctx.update) return res.json({ status: "idle", message: "Update manager tidak aktif.", tunnelPreserved: true });
    res.json(ctx.update.snapshot());
  }));
  app.post("/api/update/check", ah(async (_req, res) => {
    if (!ctx.update) throw new ToolError("NOT_FOUND", "Update manager tidak aktif");
    res.json(await ctx.update.check());
  }));
  app.post("/api/update/build-apply", ah(async (req, res) => {
    if (!ctx.update) throw new ToolError("NOT_FOUND", "Update manager tidak aktif");
    const by = String(req.body?.requestedBy ?? "ui");
    // Jalankan async? Kita tunggu sampai build selesai agar UI dapat hasil; apply bisa pending saat busy.
    const state = await ctx.update.buildAndApply(by);
    res.json(state);
  }));
  app.post("/api/update/apply", ah(async (req, res) => {
    if (!ctx.update) throw new ToolError("NOT_FOUND", "Update manager tidak aktif");
    const by = String(req.body?.requestedBy ?? "ui");
    res.json(await ctx.update.applyReady(by));
  }));
  app.post("/api/update/auto-apply", ah(async (req, res) => {
    if (!ctx.update) throw new ToolError("NOT_FOUND", "Update manager tidak aktif");
    const enabled = !!req.body?.enabled;
    res.json(ctx.update.setAutoApplyWhenIdle(enabled));
  }));

  // ---- Restart dengan root project / mode tunnel baru (layar Hubungkan) ----
  app.post("/api/project/switch", ah(async (req, res) => {
    if (switchingProject) return res.status(409).json({ error: "PROJECT_SWITCHING", message: "Pergantian project lain sedang berlangsung." });
    switchingProject = true;
    ctx.switching = true;
    try {
      const deadline = Date.now() + 5000;
      while (activeProjectRequests > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      if (activeProjectRequests > 0) throw new ToolError("PROJECT_BUSY", "Masih ada request MCP/API yang belum selesai; root belum diubah.", { hint: "Tunggu sebentar lalu ulangi pergantian project." });
      const switched = await switchProjectRoot(ctx, String(req.body?.root ?? ""));
      res.json({ ok: true, ...switched, tunnel: ctx.tunnel.info(), message: "Root project diganti; server dan tunnel tetap berjalan." });
    } finally {
      switchingProject = false;
      ctx.switching = false;
    }
  }));

  app.post("/api/system/relaunch", ah(async (req, res) => {
    const root = path.resolve(String(req.body?.root || ctx.root));
    const st = await stat(root).catch(() => null);
    if (!st?.isDirectory()) throw new ToolError("NOT_FOUND", `folder project tidak ditemukan: ${root}`);
    const tunnel = ["quick", "named", "tailscale", "off"].includes(String(req.body?.tunnel)) ? String(req.body.tunnel) : "off";
    const cliPath = path.resolve(process.argv[1] ?? "");
    if (!cliPath.endsWith(".js")) throw new ToolError("INTERNAL", "entry CLI tidak ditemukan untuk restart", { hint: "Restart dari UI hanya bekerja dari build dist (node bin/devbridge.js start). Di mode dev (tsx watch), restart manual di terminal." });
    const launchKey = randomBytes(24).toString("base64url");
    const args = [cliPath, "start", "--root", root, "--port", String(ctx.port), "--tunnel", tunnel, "--launch-key", launchKey];
    if (tunnel === "named") {
      if (req.body?.name) args.push("--name", String(req.body.name));
      if (req.body?.hostname) args.push("--hostname", String(req.body.hostname));
    }
    // Bersihkan log relaunch lama: simpan hanya 5 terbaru.
    try {
      const logs = readdirSync(tmpdir())
        .filter((f) => f.startsWith("devbridge-relaunch-") && f.endsWith(".log"))
        .map((f) => ({ f, t: statSync(path.join(tmpdir(), f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const old of logs.slice(5)) unlinkSync(path.join(tmpdir(), old.f));
    } catch { /* abaikan */ }
    const logFile = path.join(tmpdir(), `devbridge-relaunch-${Date.now()}.log`);
    const fd = openSync(logFile, "a");
    let child;
    try {
      child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd], cwd: process.cwd(), windowsHide: true, env: freshEnv() });
    } finally {
      closeSync(fd);
    }
    child.unref();
    ctx.activity.record({ source: "ui", tool: "system.relaunch", argsSummary: `${ctx.root} → ${root} (tunnel ${tunnel})`, ok: true, durationMs: 0 });
    // Beri waktu singkat: bila root tidak valid / proses baru langsung mati, jangan matikan yang lama.
    await new Promise((r) => setTimeout(r, 900));
    if (child.exitCode !== null) {
      return res.status(500).json({ error: "RELAUNCH_FAILED", message: "Proses DevBridge baru gagal start.", log: readFileSync(logFile, "utf8").slice(-2000) });
    }
    res.json({ ok: true, url: `http://127.0.0.1:${ctx.port}/?k=${launchKey}`, pid: child.pid, logFile });
    ctx.shutdownReason = "project_switch";
    setTimeout(() => { try { ctx.onShutdownRequest?.(); } catch { /* abaikan */ } }, 400).unref?.();
  }));

  // ---- Shutdown total (tombol Berhenti di UI): tunnel + task + server + proses CLI ----
  app.post("/api/system/shutdown", ah(async (_req, res) => {
    ctx.activity.record({ source: "ui", tool: "system.shutdown", argsSummary: "diminta dari UI", ok: true, durationMs: 0 });
    res.json({ ok: true, message: "DevBridge berhenti: tunnel dimatikan, task dibatalkan, server ditutup." });
    // Beri waktu respons terkirim dulu, baru proses shutdown berjalan.
    setTimeout(() => {
      try { ctx.onShutdownRequest?.(); } catch { /* abaikan */ }
    }, 300).unref?.();
  }));

  // ---- SSE events ----
  app.get("/api/events", (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "hello" })}\n\n`);
    const unsub = ctx.bus.subscribe((e) => {
      try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch { /* client putus */ }
    });
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* abaikan */ } }, 15_000);
    req.on("close", () => { unsub(); clearInterval(hb); });
  });

  // ---- Static UI ----
  const here = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(here, "../../../public");
  app.use(express.static(publicDir));
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));

  return app;
}