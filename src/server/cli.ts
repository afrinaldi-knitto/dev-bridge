#!/usr/bin/env node
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { loadOrCreateToken, maskToken, rotateToken } from "./auth/token.js";
import { loadOrCreateOAuthSecretSync } from "./auth/oauth.js";
import { startDevBridge } from "./index.js";
import { cloudflaredVersion, INSTALL_HINT } from "./tunnel/cloudflaredLocator.js";
import { freshEnv } from "./core/commandEnv.js";

const program = new Command();
program.name("devbridge").description("MCP workbench lokal + Cloudflare Tunnel untuk Claude.").version("0.1.0");

program
  .command("start")
  .description("Mulai server (MCP + UI lokal) untuk sebuah root project")
  .option("--root <path>", "Folder project yang diekspos (bila kosong: folder saat ini, lalu pilih dari layar Hubungkan)")
  .option("--port <number>", "Port lokal (bind 127.0.0.1)", "7777")
  .option("--tunnel <mode>", "quick | named | off", "off")
  .option("--name <name>", "Nama named tunnel", "devbridge")
  .option("--hostname <host>", "Hostname publik named tunnel, mis. mcp.domainmu.com")
  .option("--launch-key <key>", "Kunci UI yang sudah ditentukan (dipakai saat restart dari UI)")
  .option("--open", "Buka UI di browser")
  .action(async (o: any) => {
    const rootGiven = typeof o.root === "string" && o.root.trim().length > 0;
    const root = path.resolve(rootGiven ? o.root : process.cwd());
    try {
      const st = await stat(root);
      if (!st.isDirectory()) throw new Error(`root bukan direktori: ${root}`);
    } catch (e: any) {
      console.error(`[devbridge] root tidak valid: ${e?.message ?? e}`);
      process.exit(1);
    }
    const port = Number(o.port);
    const tunnel = (o.tunnel ?? "off") as "quick" | "named" | "off";
    if (!["quick", "named", "off"].includes(tunnel)) {
      console.error("[devbridge] --tunnel harus quick|named|off");
      process.exit(1);
    }
    const started = await startDevBridge({ root, port, tunnel, tunnelName: o.name, hostname: o.hostname, launchKey: o.launchKey, withWatcher: rootGiven ? undefined : false });
    const token = started.ctx.token;
    const uiUrl = `http://127.0.0.1:${started.port}/?k=${started.launchKey}`;
    console.log("\nDevBridge siap.");
    console.log(`  Root        : ${root}${rootGiven ? "" : "   (sementara: pilih folder project di layar Hubungkan)"}`);
    console.log(`  UI (lokal)  : ${uiUrl}${rootGiven ? "" : "&connect=1"}`);
    console.log(`  MCP (lokal) : http://127.0.0.1:${started.port}/mcp`);
    console.log(`  Token MCP   : ${token}   (mask: ${maskToken(token)})`);
    console.log("  Di Claude: Customize -> Connectors -> Add custom connector, URL = <url-publik>/mcp, header Authorization: Bearer <token>.");
    console.log("  Di Gemini: Settings -> Connected Apps -> Add a custom app, URL = <url-publik>/mcp (Client ID/Secret boleh kosong = DCR otomatis; setujui di panel OAuth UI lokal). Kredensial manual: devbridge oauth.");
    console.log("  Bila header Authorization ditolak, pakai secret-path: <url-publik>/mcp/<token> tanpa header.\n");
    if (tunnel !== "off") console.log(`  Tunnel '${tunnel}' starting… pantau URL publik di UI (panel Connection).\n`);
    // Tanpa --root: langsung buka layar Hubungkan agar folder project bisa dipilih dari UI.
    if (o.open || !rootGiven) openBrowser(uiUrl + (rootGiven ? "" : "&connect=1"));
    // Shutdown guarded: Ctrl+C berulang TIDAK lagi mencetak "berhenti…" tanpa henti.
    // Tekanan kedua = keluar paksa; buntu >5 dtk juga dipaksa. Tombol Berhenti di UI
    // memanggil fungsi yang sama lewat ctx.onShutdownRequest.
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) {
        console.log("\n[devbridge] ditekan lagi — memaksa berhenti…");
        process.exit(130);
      }
      shuttingDown = true;
      console.log("\n[devbridge] berhenti… (tunnel & task dimatikan)");
      // JANGAN unref: timer ini jaminan terakhir proses selalu keluar walau close() macet.
      const force = setTimeout(() => {
        console.log("[devbridge] tidak merespons dalam 5 dtk, memaksa berhenti…");
        process.exit(1);
      }, 5000);
      try {
        await started.close();
      } catch (e) {
        // Error di close() TIDAK boleh membatalkan keluar proses — dulu process.exit
        // terlewati bila close() throw, menyisakan proses hidup memegang port.
        console.log(`[devbridge] close() error: ${(e as Error)?.message ?? e} — tetap keluar`);
      } finally {
        clearTimeout(force);
      }
      process.exit(0);
    };
    started.ctx.onShutdownRequest = () => { void shutdown(); };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

program
  .command("token")
  .description("Tampilkan token MCP (rotasi dengan --rotate)")
  .option("--rotate", "Buat token baru (connector Claude harus diperbarui)")
  .action(async (o: any) => {
    const t = o.rotate ? await rotateToken() : await loadOrCreateToken();
    console.log(t);
    if (o.rotate) console.log("[devbridge] token dirotasi — perbarui header Authorization di Claude.");
  });

program
  .command("oauth")
  .description("Tampilkan kredensial OAuth statis (untuk Gemini: isi manual Client ID/Secret, atau kosongkan agar Gemini mendaftar sendiri via DCR)")
  .option("--rotate-secret", "Buat ulang client secret statis (koneksi OAuth lama dengan client ini harus dibuat ulang)")
  .action(async (o: any) => {
    let secret = loadOrCreateOAuthSecretSync();
    if (o.rotateSecret) {
      const { persistGlobal } = await import("./auth/token.js");
      const { randomBytes } = await import("node:crypto");
      secret = randomBytes(32).toString("base64url");
      await persistGlobal({ oauthClientSecret: secret });
    }
    const clientId = process.env.DEVBRIDGE_OAUTH_CLIENT_ID ?? "devbridge";
    console.log(`OAuth Client ID     : ${clientId}`);
    console.log(`OAuth Client Secret : ${secret}`);
    console.log("Endpoint (ganti host dengan domain publik tunnel-mu untuk Gemini):");
    console.log("  MCP Server URL    : https://mcp.domainmu.com/mcp");
    console.log("  Authorization URL : https://mcp.domainmu.com/oauth/authorize");
    console.log("  Token URL         : https://mcp.domainmu.com/oauth/token");
    console.log("Di Gemini: kosongkan Client ID/Secret agar mendaftar otomatis (DCR), lalu SETUJUI permintaan koneksi di UI DevBridge lokal (panel OAuth) saat halaman persetujuan muncul.");
  });

program
  .command("doctor")
  .description("Cek prasyarat: node, git, cloudflared, ripgrep")
  .action(async () => {
    const chk = (cmd: string, args: string[]) =>
      new Promise<string>((resolve) => execFile(cmd, args, { timeout: 10_000, windowsHide: true, env: freshEnv() }, (err, stdout) => resolve(err ? "✗ tidak ditemukan" : `✓ ${stdout.trim().split("\n")[0]}`)));
    console.log(`node        : ${process.version} ${Number(process.version.slice(1).split(".")[0]) >= 20 ? "✓" : "✗ butuh >= 20"}`);
    console.log(`git         : ${await chk("git", ["--version"])}`);
    const cf = await cloudflaredVersion();
    console.log(`cloudflared : ${cf ? `✓ ${cf}` : `✗ tidak ditemukan — ${INSTALL_HINT}`}`);
    console.log(`ripgrep (rg): ${await chk("rg", ["--version"])} (opsional, fallback JS tersedia)`);
  });

function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] :
    process.platform === "darwin" ? ["open", [url]] :
    ["xdg-open", [url]];
  execFile(cmd, args, { windowsHide: true }, () => {});
}

program.parseAsync(process.argv).catch((e) => {
  console.error(e);
  process.exit(1);
});
