import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express } from "express";
import { loadProjectConfig } from "./config/loadConfig.js";
import { defaultTasks } from "./core/projectInfo.js";
import { startWatcher } from "./core/watcher.js";
import { createContext, type Ctx } from "./context.js";
import type { HostMcpSourceDef } from "./core/mcpDiscovery.js";
import { createApp } from "./http/app.js";
import { globalConfigDir, loadOrCreateToken } from "./auth/token.js";
import { ProjectHost } from "./core/projectHost.js";
import { logger } from "./util/logger.js";
import { UpdateManager } from "./core/updateManager.js";
import { installSupervisedTunnelProxy, isSupervisedWorker } from "./supervisor/workerLink.js";

export interface StartedDevBridge {
  ctx: Ctx;
  app: Express;
  server: Server;
  port: number;
  launchKey: string;
  close: () => Promise<void>;
}

export async function startDevBridge(opts: {
  root: string;
  port?: number;
  tunnel?: "quick" | "named" | "tailscale" | "off";
  tunnelName?: string;
  hostname?: string;
  withWatcher?: boolean;
  launchKey?: string;
  mcpGlobalFile?: string;
  mcpTrustFile?: string;
  vaultFile?: string;
  agentsFile?: string;
  projectsFile?: string;
  mcpHostSources?: HostMcpSourceDef[];
  /** Worker dijalankan di bawah master supervisor: tunnel dikelola master, restart update pakai exit code 75. */
  supervised?: boolean;
}): Promise<StartedDevBridge> {
  const port = opts.port ?? 7777;
  // Kanonikalisasi root (realpath) sejak awal: path pendek Windows 8.3 vs path
  // panjang membuat relative-path watcher/tree/search rusak bila tidak disamakan.
  const { realpath, readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const root = await realpath(opts.root).catch(() => opts.root);
  let projectName = path.basename(root);
  try {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    if (typeof pkg?.name === "string" && pkg.name.trim()) projectName = pkg.name.trim();
  } catch { /* project non-node */ }
  const projectConfig = await loadProjectConfig(root);
  const defaults = await defaultTasks(root);
  projectConfig.tasks = { ...defaults, ...projectConfig.tasks };
  const token = await loadOrCreateToken();
  const launchKey = opts.launchKey ?? randomBytes(24).toString("base64url");
  const ctx = createContext({
    root,
    config: projectConfig,
    token,
    port,
    projectName,
    mcpGlobalFile: opts.mcpGlobalFile,
    mcpTrustFile: opts.mcpTrustFile,
    vaultFile: opts.vaultFile,
    agentsFile: opts.agentsFile,
  });
  await ctx.workplans.load().catch(() => {});
  const isVitest = process.env.VITEST === "true" || process.env.VITEST === "1";
  const tempProjectsFile = !opts.projectsFile && isVitest
    ? path.join(tmpdir(), `devbridge-test-projects-${process.pid}-${randomBytes(4).toString("hex")}.json`)
    : null;
  const host = new ProjectHost(
    { bus: ctx.bus, tunnel: ctx.tunnel, oauth: ctx.oauth, vault: ctx.vault, mcpRegistry: ctx.mcpRegistry, agents: ctx.agents, token: ctx.token, port },
    {
      projectsFile: opts.projectsFile ?? tempProjectsFile ?? path.join(globalConfigDir(), "projects.json"),
      ignoreTempProjects: !opts.projectsFile && !isVitest,
      withWatcher: opts.withWatcher !== false,
    },
  );
  host.registerRuntime(ctx);
  const app = createApp(ctx, { launchKey, mcpHostSources: opts.mcpHostSources, host });
  let server: Server = createServer(app);
  // Retry singkat bila port masih dipegang proses lama (restart dari UI):
  // proses baru diluncurkan sebelum proses lama benar-benar keluar.
  // Listener "error" dilepas di semua jalur agar tidak menumpuk antar percobaan.
  let listenErr: unknown = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    server = createServer(app); // instance baru tiap percobaan: listener dalaman Node tidak menumpuk
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (e: NodeJS.ErrnoException) => {
          server.removeListener("error", onErr);
          reject(e);
        };
        server.once("error", onErr);
        server.listen(port, "127.0.0.1", () => { server.removeListener("error", onErr); resolve(); });
      });
      listenErr = null;
      break;
    } catch (e) {
      listenErr = e;
      if ((e as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (listenErr) throw listenErr;
  const actualPort = (server.address() as { port: number }).port;
  ctx.port = actualPort;
  host.setSharedPort(actualPort);
  if (opts.withWatcher !== false) {
    ctx.watcher = startWatcher(root, ctx.bus);
  }
  // Perubahan file dari luar (editor lain) ikut tampil di panel Tasks,
  // kecuali yang baru saja ditulis agent/UI (sudah ada labelnya sendiri).
  ctx.bus.subscribe((e) => {
    if (e.type !== "file.changed" || e.source !== "external") return;
    const rt = (e.projectId && host.runtime(e.projectId)) || ctx;
    const act = rt.agentStatus.snapshot().activity;
    if (act && act.label.includes(e.path) && Date.now() - Date.parse(act.at) < 3000) return;
    rt.agentStatus.setActivity(`File berubah: ${e.path} (eksternal)`, "watcher", "external");
  });
  const supervised = !!opts.supervised || isSupervisedWorker();
  const tunnelMode = supervised ? "off" : (opts.tunnel ?? projectConfig.tunnel?.mode ?? "off");
  if (!supervised && tunnelMode !== "off") {
    ctx.tunnel.start({ mode: tunnelMode, port: actualPort, name: opts.tunnelName ?? projectConfig.tunnel?.name ?? "devbridge", hostname: opts.hostname ?? projectConfig.tunnel?.hostname });
  }

  let supervisedLink: { requestRestart: (reason: string) => void; dispose: () => void } | null = null;
  if (supervised) {
    supervisedLink = installSupervisedTunnelProxy(ctx);
  }

  // Local Build & Apply manager (tanpa git pull/push; tunnel tidak ikut restart).
  // Root build adalah folder instalasi DevBridge sendiri, bukan root project pengguna.
  const installRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const updateManager = new UpdateManager({
    root: installRoot,
    bus: ctx.bus,
    onFailure: (detail) => ctx.analytics.record({ kind: "tool", tool: "update.build_apply", ok: false, error: "UPDATE_FAILED", detail }),
    getGate: () => {
      const reasons: string[] = [];
      const running = host.allRunningJobs();
      if (running.length > 0) reasons.push(`task_berjalan:${running.length}`);
      if (host.mcpInflight.count > 0) reasons.push(`mcp_aktif:${host.mcpInflight.count}`);
      // httpInflight termasuk request update ini sendiri; anggap sibuk hanya bila ada request lain.
      const httpOther = Math.max(0, host.httpInflight.count - 1);
      if (httpOther > 0) reasons.push(`http_aktif:${httpOther}`);
      return { busy: reasons.length > 0, reasons };
    },
    requestRestart: async (reason) => {
      if (supervised && supervisedLink) {
        logger.info({ reason }, "Update siap diterapkan: restart worker (tunnel tetap aktif)");
        supervisedLink.requestRestart(reason);
        // Tutup server worker secara graceful lalu exit code 75 agar master spawn ulang.
        setTimeout(() => {
          void (async () => {
            try { await (started as any).closeForUpdate?.(); } catch { /* ignore */ }
            process.exit(75);
          })();
        }, 350);
        return;
      }
      logger.warn({ reason }, "Update diterapkan via relaunch penuh (mode non-supervised)");
      setTimeout(() => { void started.close().then(() => process.exit(0)); }, 350);
    },
  });
  host.setUpdateManager(updateManager);
  updateManager.start();
  // Baseline panel Perubahan diambil di awal sesi (mode non-git); mode git tidak membutuhkannya.
  void ctx.changes.captureBaseline().catch(() => {});
  ctx.activity.record({ source: "system", tool: "server.start", argsSummary: root, ok: true, durationMs: 0 });
  logger.info({ root, port: actualPort, tunnel: tunnelMode }, "DevBridge berjalan");
  const closeHttpServer = () => new Promise<void>((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    server.close(() => finish());
    (server as any).closeAllConnections?.();
    setTimeout(finish, 3000).unref?.();
  });
  const started: StartedDevBridge & { closeForUpdate: () => Promise<void> } = {
    ctx, app, server, port: actualPort, launchKey,
    close: async () => {
      // Tiap langkah diisolasi: satu kegagalan tidak boleh membatalkan langkah lain.
      try { supervisedLink?.dispose(); } catch { /* abaikan */ }
      try { if (!supervised) ctx.tunnel.stop(); } catch { /* abaikan */ }
      try {
        await Promise.race([
          host.disposeAll({ freezeReason: ctx.shutdownReason ?? "server_shutdown" }),
          new Promise((r) => setTimeout(r, 6000).unref?.()),
        ]);
      } catch { /* abaikan */ }
      try { updateManager.dispose(); } catch { /* abaikan */ }
      if (tempProjectsFile) {
        try { const { rm } = await import("node:fs/promises"); await rm(tempProjectsFile, { force: true }); } catch { /* abaikan */ }
      }
      await closeHttpServer();
    },
    // Close untuk update: jangan stop tunnel, jangan freeze workplan sebagai shutdown, jangan cancel task.
    closeForUpdate: async () => {
      try { supervisedLink?.dispose(); } catch { /* abaikan */ }
      try { await host.disposeAll({ freezeReason: null }); } catch { /* abaikan */ }
      await closeHttpServer();
    },
  };
  // Default shutdown UI = close saja (CLI menimpanya dengan close + process.exit).
  ctx.onShutdownRequest = () => {
    void started.close();
  };
  return started;
}
