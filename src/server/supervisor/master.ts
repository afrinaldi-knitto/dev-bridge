import { fork, type ChildProcess } from "node:child_process";
import { TunnelManager } from "../tunnel/tunnelManager.js";
import { EventBus } from "../util/eventBus.js";
import { logger } from "../util/logger.js";

export interface MasterOptions {
  root: string;
  port: number;
  tunnel: "quick" | "named" | "tailscale" | "off";
  tunnelName?: string;
  hostname?: string;
  launchKey: string;
  /** Argv untuk worker: [script, ...args] */
  workerScript: string;
  workerArgs: string[];
}

export async function runMaster(opts: MasterOptions): Promise<void> {
  const bus = new EventBus();
  const tunnel = new TunnelManager(bus);
  let worker: ChildProcess | null = null;
  let shuttingDown = false;
  let restartRequested = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const sendTunnel = () => {
    const info = tunnel.info();
    try { worker?.send?.({ type: "tunnel.status", info }); } catch { /* ignore */ }
  };
  bus.subscribe((e) => {
    if (e.type === "tunnel.status") sendTunnel();
  });

  const startTunnel = () => {
    if (opts.tunnel === "off") return;
    tunnel.start({ mode: opts.tunnel, port: opts.port, name: opts.tunnelName, hostname: opts.hostname });
  };

  const spawnWorker = () => {
    const child = fork(opts.workerScript, opts.workerArgs, {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env: { ...process.env, DEVBRIDGE_SUPERVISED: "1" },
      windowsHide: true,
    });
    worker = child;

    child.on("message", (msg: any) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "worker.ready" || msg.type === "tunnel.get") {
        sendTunnel();
      }
      if (msg.type === "tunnel.start") {
        const mode = (msg.mode === "quick" || msg.mode === "named" || msg.mode === "tailscale" || msg.mode === "off") ? msg.mode : "off";
        tunnel.start({ mode, port: opts.port, name: msg.name || opts.tunnelName, hostname: msg.hostname || opts.hostname });
        sendTunnel();
      }
      if (msg.type === "tunnel.stop") {
        tunnel.stop();
        sendTunnel();
      }
      if (msg.type === "worker.restart_requested") {
        restartRequested = true;
        logger.info({ reason: msg.reason }, "Worker meminta restart (Local Build & Apply)");
        try { child.send?.({ type: "worker.restart_now" }); } catch { /* ignore */ }
      }
    });

    child.on("exit", (code, signal) => {
      if (worker === child) worker = null;
      if (shuttingDown) return;
      if (restartRequested || code === 75) {
        restartRequested = false;
        logger.info({ code, signal }, "Worker keluar untuk apply update — restart worker (tunnel tetap aktif)");
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = setTimeout(() => { spawnWorker(); }, 800);
        return;
      }
      if (code === 0) {
        logger.info("Worker keluar normal.");
        shutdown("worker_exit");
        return;
      }
      logger.error({ code, signal }, "Worker keluar tak terduga; restart dalam 2 detik (tunnel tetap aktif)");
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = setTimeout(() => { if (!shuttingDown) spawnWorker(); }, 2000);
    });

    child.on("error", (err) => {
      logger.error({ err }, "Worker process error");
    });
  };

  const shutdown = (reason = "signal") => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, "Master shutdown");
    if (restartTimer) clearTimeout(restartTimer);
    try { tunnel.stop(); } catch { /* ignore */ }
    const w = worker;
    worker = null;
    if (w) {
      try { w.send?.({ type: "worker.shutdown" }); } catch { /* ignore */ }
      try { w.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => { try { w.kill("SIGKILL"); } catch { /* ignore */ } }, 5000).unref?.();
    }
    setTimeout(() => process.exit(0), 800).unref?.();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  startTunnel();
  spawnWorker();
}





