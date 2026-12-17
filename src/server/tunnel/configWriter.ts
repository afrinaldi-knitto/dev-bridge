import { homedir } from "node:os";
import path from "node:path";

/** Hasilkan isi ~/.cloudflared/config.yml dengan ingress HANYA ^/mcp (rencana 6.2). */
export function namedTunnelConfigYaml(opts: { tunnelUuid: string; credentialsFile?: string; hostname: string; port: number }): string {
  const cred = opts.credentialsFile ?? path.join(homedir(), ".cloudflared", `${opts.tunnelUuid}.json`);
  return [
    `tunnel: ${opts.tunnelUuid}`,
    `credentials-file: ${cred}`,
    "",
    "ingress:",
    "  # /mcp (Claude/Gemini) + OAuth Gemini (discovery .well-known + /oauth/*)",
    `  - hostname: ${opts.hostname}`,
    "    path: ^/mcp",
    `    service: http://127.0.0.1:${opts.port}`,
    `  - hostname: ${opts.hostname}`,
    "    path: ^/(oauth|\\.well-known)/",
    `    service: http://127.0.0.1:${opts.port}`,
    "  # semua yang lain → 404 (UI tidak pernah terekspos)",
    "  - service: http_status:404",
    "",
  ].join("\n");
}
