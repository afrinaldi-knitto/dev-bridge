import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { EventBus } from "../util/eventBus.js";
import { freshEnv, resolveCommand } from "../core/commandEnv.js";

export type TunnelStatus = "off" | "starting" | "connected" | "failed";
export type TunnelMode = "quick" | "named" | "off";

const MAX_RESTARTS = 10;

export class TunnelManager {
  status: TunnelStatus = "off";
  publicUrl?: string;
  mode: TunnelMode = "off";
  lastError: string | null = null;
  private proc?: ChildProcess;
  private restartCount = 0;
  private intentionallyStopped = false;
  private startArgs?: { mode: TunnelMode; port: number; name?: string; hostname?: string };
  private restartTimer?: ReturnType<typeof setTimeout>;
  private errorTail: string[] = [];

  constructor(private bus: EventBus) {}

  private set(s: TunnelStatus) {
    this.status = s;
    this.bus.emitEvent({ type: "tunnel.status", status: s, url: this.publicUrl });
  }

  info() {
    return { status: this.status, mode: this.mode, publicUrl: this.publicUrl ?? null, urlMcp: this.publicUrl ? `${this.publicUrl}/mcp` : null, lastError: this.lastError };
  }

  start(opts: { mode: TunnelMode; port: number; name?: string; hostname?: string }, internalRestart = false) {
    if (opts.mode === "off") return this.stop();
    if (!internalRestart) this.restartCount = 0; // start manual oleh pengguna me-reset budget restart
    this.startArgs = opts;
    this.mode = opts.mode;
    // Lepas proses lama DULU dari this.proc agar handler exit-nya (guard identitas
    // di bawah) tidak merusak status proses baru.
    const old = this.proc;
    this.proc = undefined;
    if (old) {
      if (process.platform === "win32" && old.pid) {
        execFile("taskkill", ["/pid", String(old.pid), "/T", "/F"], { windowsHide: true }, () => {});
      } else {
        try { old.kill("SIGTERM"); } catch { /* abaikan */ }
      }
    }
    this.intentionallyStopped = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.lastError = null;
    this.errorTail = [];
    if (opts.mode === "named") {
      const tunnelName = (opts.name ?? "").trim();
      if (!tunnelName) {
        this.lastError = "Named Tunnel membutuhkan nama tunnel. Untuk langsung jalan tanpa konfigurasi/cert.pem, pilih Quick Tunnel.";
        this.set("failed");
        return;
      }
      const envCert = process.env.TUNNEL_ORIGIN_CERT?.trim();
      const certCandidates = envCert
        ? [envCert]
        : [
            path.join(homedir(), ".cloudflared", "cert.pem"),
            path.join(homedir(), ".cloudflare-warp", "cert.pem"),
            path.join(homedir(), "cloudflare-warp", "cert.pem"),
          ];
      if (!certCandidates.some((c) => existsSync(c))) {
        this.lastError = "Named Tunnel membutuhkan cert.pem (jalankan `cloudflared tunnel login` terlebih dulu). Untuk langsung jalan tanpa login/cert.pem, pilih Quick Tunnel.";
        this.set("failed");
        return;
      }
    }
    const args =
      opts.mode === "quick"
        ? ["tunnel", "--url", `http://127.0.0.1:${opts.port}`, "--no-autoupdate"]
        : ["tunnel", "--no-autoupdate", "run", opts.name!.trim()];
    this.set("starting");
    this.bus.emitEvent({ type: "activity", entry: { tool: "tunnel.start", detail: opts.mode } } as never);
    const proc = spawn(resolveCommand("cloudflared") ?? "cloudflared", args, { stdio: ["ignore", "pipe", "pipe"], shell: false, env: freshEnv(), windowsHide: true });
    this.proc = proc;

    let startTimeout: ReturnType<typeof setTimeout> | undefined;
    const noteError = (line: string) => {
      const t = line.trim();
      if (!t) return;
      this.errorTail.push(t.slice(0, 300));
      if (this.errorTail.length > 5) this.errorTail.shift();
    };
    const captureLastError = () => {
      this.lastError = this.errorTail.slice(-3).join(" | ") || null;
    };
    const onLine = (line: string) => {
      if (this.proc !== proc) return;
      noteError(line);
      const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        this.publicUrl = m[0];
        this.restartCount = 0;
        if (startTimeout) clearTimeout(startTimeout);
        this.set("connected");
      }
      if (opts.mode === "named" && /Registered tunnel connection/i.test(line)) {
        this.publicUrl = opts.hostname ? `https://${opts.hostname}` : this.publicUrl;
        this.restartCount = 0;
        if (startTimeout) clearTimeout(startTimeout);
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
    startTimeout = setTimeout(() => {
      if (this.proc === proc && this.status === "starting") {
        captureLastError();
        this.set("failed");
      }
    }, 30_000);
    startTimeout.unref?.();
    proc.on("error", () => {
      if (startTimeout) clearTimeout(startTimeout);
      if (this.proc !== proc || this.intentionallyStopped) return;
      captureLastError();
      this.set("failed");
    });
    proc.on("exit", (code, signal) => {
      if (startTimeout) clearTimeout(startTimeout);
      if (this.proc !== proc || this.intentionallyStopped) return;
      captureLastError();
      if (!this.lastError) this.lastError = `cloudflared keluar (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.set("failed");
      // Error sertifikat / konfigurasi fatal tidak akan membaik dengan retry otomatis.
      if (this.lastError && /origin cert|cert\.pem|origincert/i.test(this.lastError)) return;
      this.scheduleRestart();
    });
  }

  private scheduleRestart() {
    if (this.intentionallyStopped || !this.startArgs) return;
    if (this.restartCount >= MAX_RESTARTS) {
      this.set("failed");
      return;
    }
    const backoff = Math.min(30_000, 1000 * 2 ** this.restartCount);
    this.restartCount++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (!this.intentionallyStopped && this.startArgs) this.start(this.startArgs, true);
    }, backoff);
    this.restartTimer.unref?.();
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
      if (process.platform === "win32" && proc.pid) {
        // SIGTERM di Windows tidak membunuh pohon proses secara andal — taskkill /T /F.
        execFile("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => {});
        return;
      }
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
