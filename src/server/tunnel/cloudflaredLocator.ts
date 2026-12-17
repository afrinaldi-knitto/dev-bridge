import { execFile } from "node:child_process";

export function cloudflaredVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("cloudflared", ["--version"], { timeout: 10_000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

export const INSTALL_HINT =
  "Install cloudflared: Windows `winget install --id Cloudflare.cloudflared`, macOS `brew install cloudflared`, Linux ikuti paket resmi Cloudflare.";
