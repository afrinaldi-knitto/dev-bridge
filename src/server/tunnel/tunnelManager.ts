import { spawn, type ChildProcess } from "node:child_process";
import type { EventBus } from "../util/eventBus.js";

export type TunnelStatus = "off" | "starting" | "connected" | "failed";
export type TunnelMode = "quick" | "named" | "off";

export class TunnelManager {
  status: TunnelStatus = "off";
  publicUrl?: string;
  mode: TunnelMode = "off";
  private proc?: ChildProcess;
  private restartCount = 0;
  private intentionallyStopped = false;
  private startArgs?: { mode: TunnelMode; port: number; name?: string; hostname?: string };
  private restartTimer?: ReturnType<typeof setTimeout>;

  constructor(private bus: EventBus) {}

  private set(s: TunnelStatus) {
    this.status = s;
    this.bus.emitEvent({ type: "tunnel.status", status: s, url: this.publicUrl });
  }

  info() {
    return { status: this.status, mode: this.mode, publicUrl: this.publicUrl ?? null, urlMcp: this.publicUrl ? `${this.publicUrl}/mcp` : null };
  }

  start(opts: { mode: TunnelMode; port: number; name?: string; hostname?: string }) {
    if (opts.mode === "off") return this.stop();
    this.startArgs = opts;
    this.mode = opts.mode;
    this.intentionallyStopped = false;
    if (this.proc) {
      try { this.proc.kill("SIGTERM"); } catch { /* abaikan */ }
      this.proc = undefined;
    }
    const args =
      opts.mode === "quick"
        ? ["tunnel", "--url", `http://127.0.0.1:${opts.port}`, "--no-autoupdate"]
        : ["tunnel", "--no-autoupdate", "run", opts.name!];
    this.set("starting");
    this.bus.emitEvent({ type: "activity", entry: { tool: "tunnel.start", detail: opts.mode } } as never);
    const proc = spawn("cloudflared", args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    this.proc = proc;

    const onLine = (line: string) => {
      const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        this.publicUrl = m[0];
        this.restartCount = 0;
        this.set("connected");
      }
      if (opts.mode === "named" && /Registered tunnel connection/i.test(line)) {
        this.publicUrl = opts.hostname ? `https://${opts.hostname}` : this.publicUrl;
        this.restartCount = 0;
        this.set("connected");
      }
    };
    for (const s of [proc.stdout!, proc.stderr!]) {
      let buf = "";
      s.on("data", (d: Buffer) => {
        buf += d.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        lines.forEach(onLine);
      });
    }
    const startTimeout = setTimeout(() => {
      if (this.status === "starting") this.set("failed");
    }, 30_000);
    proc.on("error", () => {
      clearTimeout(startTimeout);
      if (!this.intentionallyStopped) this.set("failed");
    });
    proc.on("exit", () => {
      clearTimeout(startTimeout);
      if (this.intentionallyStopped) return;
      this.set("failed");
      this.scheduleRestart();
    });
  }

  private scheduleRestart() {
    if (this.intentionallyStopped || !this.startArgs) return;
    const backoff = Math.min(30_000, 1000 * 2 ** this.restartCount);
    this.restartCount++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (!this.intentionallyStopped && this.startArgs) this.start(this.startArgs);
    }, backoff);
  }

  stop() {
    this.intentionallyStopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.set("off");
    this.mode = "off";
    this.publicUrl = undefined;
    const proc = this.proc;
    this.proc = undefined;
    if (proc && proc.exitCode === null) {
      try { proc.kill("SIGTERM"); } catch { /* abaikan */ }
      // cloudflared yang tidak mau mati dalam 2 detik dibunuh paksa —
      // tanpa ini proses CLI bisa menggantung menunggu child.
      const killer = setTimeout(() => {
        if (proc.exitCode === null) {
          try { proc.kill("SIGKILL"); } catch { /* abaikan */ }
        }
      }, 2000);
      killer.unref?.();
    }
  }
}
