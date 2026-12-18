import { execFile } from "node:child_process";
import { freshEnv, resolveCommand } from "../core/commandEnv.js";

export function cloudflaredVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    const exe = resolveCommand("cloudflared") ?? "cloudflared";
    execFile(exe, ["--version"], { timeout: 10_000, env: freshEnv(), windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

export const INSTALL_HINT =
  "Install cloudflared: Windows `winget install --id Cloudflare.cloudflared`, macOS `brew install cloudflared`, Linux ikuti paket resmi Cloudflare.";
