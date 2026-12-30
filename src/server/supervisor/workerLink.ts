import type { TunnelManager, TunnelStatus, TunnelMode } from "../tunnel/tunnelManager.js";
import type { Ctx } from "../context.js";

export interface TunnelInfo {
  status: TunnelStatus;
  mode: TunnelMode;
  publicUrl: string | null;
  urlMcp: string | null;
  lastError: string | null;
}

/** Pasang proxy tunnel agar worker supervised memakai tunnel milik master (tanpa restart tunnel). */
export function installSupervisedTunnelProxy(ctx: Ctx) {
  let last: TunnelInfo = { status: "off", mode: "off", publicUrl: null, urlMcp: null, lastError: null };

  const send = (msg: any) => {
    try { (process as any).send?.(msg); } catch { /* ignore */ }
  };

  // Ganti perilaku tunnel manager in-process (tunnel nyata dimiliki master).
  const t = ctx.tunnel as any;
  t.info = () => ({ ...last });
  t.start = (opts: { mode: TunnelMode; port: number; name?: string; hostname?: string }) => {
    last = { ...last, status: "starting", mode: opts.mode, lastError: null };
    ctx.bus.emitEvent({ type: "tunnel.status", status: "starting", url: last.publicUrl ?? undefined });
    send({ type: "tunnel.start", mode: opts.mode, name: opts.name, hostname: opts.hostname });
  };
  t.stop = () => {
    send({ type: "tunnel.stop" });
  };

  const onMessage = (msg: any) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "tunnel.status" && msg.info) {
      last = {
        status: msg.info.status ?? "off",
        mode: msg.info.mode ?? "off",
        publicUrl: msg.info.publicUrl ?? null,
        urlMcp: msg.info.urlMcp ?? null,
        lastError: msg.info.lastError ?? null,
      };
      // /api/connection & /api/tunnel/test membaca properti ini, bukan info().
      t.publicUrl = last.publicUrl ?? undefined;
      // Emit ke bus agar UI SSE ikut update.
      ctx.bus.emitEvent({ type: "tunnel.status", status: last.status, url: last.publicUrl ?? undefined });
    }
    if (msg.type === "worker.restart_now") {
      // master minta restart sekarang; worker sudah set flag exit via update manager.
    }
    if (msg.type === "worker.shutdown") {
      try { ctx.onShutdownRequest?.(); } catch { /* ignore */ }
    }
  };

  process.on("message", onMessage);
  // minta status awal
  send({ type: "tunnel.get" });
  send({ type: "worker.ready" });

  return {
    requestRestart: (reason: string) => send({ type: "worker.restart_requested", reason }),
    dispose: () => { process.off("message", onMessage); },
  };
}

export function isSupervisedWorker(): boolean {
  return process.env.DEVBRIDGE_SUPERVISED === "1" || process.argv.includes("--supervised-worker");
}


