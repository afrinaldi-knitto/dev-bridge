import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import type { Express } from "express";
import { loadProjectConfig } from "./config/loadConfig.js";
import { defaultTasks } from "./core/projectInfo.js";
import { startWatcher } from "./core/watcher.js";
import { createContext, type Ctx } from "./context.js";
import type { HostMcpSourceDef } from "./core/mcpDiscovery.js";
import { createApp } from "./http/app.js";
import { loadOrCreateToken } from "./auth/token.js";
import { logger } from "./util/logger.js";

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
  tunnel?: "quick" | "named" | "off";
  tunnelName?: string;
  hostname?: string;
  withWatcher?: boolean;
  launchKey?: string;
  mcpGlobalFile?: string;
  mcpTrustFile?: string;
  vaultFile?: string;
  mcpHostSources?: HostMcpSourceDef[];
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
  });
  await ctx.workplans.load().catch(() => {});
  const app = createApp(ctx, { launchKey, mcpHostSources: opts.mcpHostSources });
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
  if (opts.withWatcher !== false) {
    ctx.watcher = startWatcher(root, ctx.bus);
  }
  // Perubahan file dari luar (editor lain) ikut tampil di panel Tasks,
  // kecuali yang baru saja ditulis agent/UI (sudah ada labelnya sendiri).
  ctx.bus.subscribe((e) => {
    if (e.type !== "file.changed" || e.source !== "external") return;
    const act = ctx.agentStatus.snapshot().activity;
    if (act && act.label.includes(e.path) && Date.now() - Date.parse(act.at) < 3000) return;
    ctx.agentStatus.setActivity(`File berubah: ${e.path} (eksternal)`, "watcher", "external");
  });
  const tunnelMode = opts.tunnel ?? projectConfig.tunnel?.mode ?? "off";
  if (tunnelMode !== "off") {
    ctx.tunnel.start({ mode: tunnelMode, port: actualPort, name: opts.tunnelName ?? projectConfig.tunnel?.name ?? "devbridge", hostname: opts.hostname ?? projectConfig.tunnel?.hostname });
  }
  // Baseline panel Perubahan diambil di awal sesi (mode non-git); mode git tidak membutuhkannya.
  void ctx.changes.captureBaseline().catch(() => {});
  ctx.activity.record({ source: "system", tool: "server.start", argsSummary: root, ok: true, durationMs: 0 });
  logger.info({ root, port: actualPort, tunnel: tunnelMode }, "DevBridge berjalan");
  const started: StartedDevBridge = {
    ctx, app, server, port: actualPort, launchKey,
    close: async () => {
      // Tiap langkah diisolasi: satu kegagalan tidak boleh membatalkan langkah lain
      // (dan tidak boleh membuat pemanggil melewatkan process.exit).
      try {
        await Promise.race([
          ctx.freezeWorkplan(ctx.shutdownReason ?? "server_shutdown"),
          new Promise((r) => setTimeout(r, 3000).unref?.()),
        ]);
      } catch { /* abaikan */ }
      try { ctx.workplans.dispose(); } catch { /* abaikan */ }
      try { ctx.tunnel.stop(); } catch { /* abaikan */ }
      try { ctx.tasks.cancelAll(); } catch { /* abaikan */ }
      try {
        await Promise.race([
          ctx.mcpBridge.closeAll(3000),
          new Promise((r) => setTimeout(r, 3200).unref?.()),
        ]);
      } catch { /* abaikan */ }
      try {
        await Promise.race([
          ctx.watcher?.close() ?? Promise.resolve(),
          new Promise((r) => setTimeout(r, 2000).unref?.()),
        ]);
      } catch { /* abaikan */ }
      try { ctx.dispose(); } catch { /* abaikan */ }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        server.close(() => finish());
        // KUNCI perbaikan hang: server.close() menunggu SEMUA koneksi selesai —
        // koneksi SSE /api/events dari browser tidak pernah selesai sendiri.
        // closeAllConnections memutusnya sehingga callback close benar-benar terpanggil.
        (server as any).closeAllConnections?.();
        setTimeout(finish, 3000).unref?.();
      });
    },
  };
  // Default shutdown UI = close saja (CLI menimpanya dengan close + process.exit).
  ctx.onShutdownRequest = () => {
    void started.close();
  };
  return started;
}
