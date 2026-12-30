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
  .option("--tunnel <mode>", "quick | named | tailscale | off", "off")
  .option("--name <name>", "Nama named tunnel", "devbridge")
  .option("--hostname <host>", "Hostname publik named tunnel, mis. mcp.domainmu.com")
  .option("--launch-key <key>", "Kunci UI yang sudah ditentukan (dipakai saat restart dari UI)")
  .option("--open", "Buka UI di browser")
  .option("--supervised-worker", "Internal: jalankan sebagai worker di bawah master supervisor")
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
    const tunnel = (o.tunnel ?? "off") as "quick" | "named" | "tailscale" | "off";
    if (!["quick", "named", "tailscale", "off"].includes(tunnel)) {
      console.error("[devbridge] --tunnel harus quick|named|tailscale|off");
      process.exit(1);
    }

    const supervisedWorker = !!o.supervisedWorker || process.env.DEVBRIDGE_SUPERVISED === "1";
    if (supervisedWorker) {
      // Mode worker: server HTTP/MCP saja. Tunnel dikelola master agar URL quick tunnel tidak berubah saat update.
      const started = await startDevBridge({ root, port, tunnel: "off", launchKey: o.launchKey, withWatcher: rootGiven ? undefined : false, supervised: true });
      const token = started.ctx.token;
      const uiUrl = `http://127.0.0.1:${started.port}/?k=${started.launchKey}`;
      console.log("\nDevBridge siap (worker supervised).");
      console.log(`  Root        : ${root}${rootGiven ? "" : "   (sementara: pilih folder project di layar Hubungkan)"}`);
      console.log(`  UI (lokal)  : ${uiUrl}${rootGiven ? "" : "&connect=1"}`);
      console.log(`  MCP (lokal) : http://127.0.0.1:${started.port}/mcp`);
      console.log(`  Token MCP   : ${token}   (mask: ${maskToken(token)})`);
      if (o.open || !rootGiven) openBrowser(uiUrl + (rootGiven ? "" : "&connect=1"));
      let shuttingDown = false;
      const shutdown = async (code = 0) => {
        if (shuttingDown) { process.exit(code || 130); }
        shuttingDown = true;
        console.log("\n[devbridge] worker berhenti...");
        const force = setTimeout(() => { process.exit(1); }, 5000);
        try { await started.close(); } catch { /* ignore */ } finally { clearTimeout(force); }
        process.exit(code);
      };
      started.ctx.onShutdownRequest = () => { void shutdown(0); };
      process.on("SIGINT", () => { void shutdown(0); });
      process.on("SIGTERM", () => { void shutdown(0); });
      process.on("message", (msg: any) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "worker.shutdown") void shutdown(0);
        if (msg.type === "worker.restart_now") void shutdown(75);
      });
      try { (process as any).send?.({ type: "worker.ready", port: started.port }); } catch { /* ignore */ }
      return;
    }

    // Mode default: master supervisor. Tunnel tetap hidup di master; worker bisa di-restart untuk Local Build & Apply.
    const token = await loadOrCreateToken();
    const launchKey = (typeof o.launchKey === "string" && o.launchKey.trim()) ? o.launchKey.trim() : (await import("node:crypto")).randomBytes(24).toString("base64url");
    const uiUrl = `http://127.0.0.1:${port}/?k=${launchKey}`;
    console.log("\nDevBridge siap.");
    console.log(`  Root        : ${root}${rootGiven ? "" : "   (sementara: pilih folder project di layar Hubungkan)"}`);
    console.log(`  UI (lokal)  : ${uiUrl}${rootGiven ? "" : "&connect=1"}`);
    console.log(`  MCP (lokal) : http://127.0.0.1:${port}/mcp`);
    console.log(`  Token MCP   : ${token}   (mask: ${maskToken(token)})`);
    console.log("  Di Claude: Customize -> Connectors -> Add custom connector, URL = <url-publik>/mcp, header Authorization: Bearer <token>.");
    console.log("  Di Gemini: Settings -> Connected Apps -> Add a custom app, URL = <url-publik>/mcp (Client ID/Secret boleh kosong = DCR otomatis; setujui di panel OAuth UI lokal). Kredensial manual: devbridge oauth.");
    console.log("  Bila header Authorization ditolak, pakai secret-path: <url-publik>/mcp/<token> tanpa header.\n");
    if (tunnel !== "off") console.log(`  Tunnel '${tunnel}' starting... pantau URL publik di UI (panel Connection).\n`);
    if (o.open || !rootGiven) openBrowser(uiUrl + (rootGiven ? "" : "&connect=1"));

    const { runMaster } = await import("./supervisor/master.js");
    const workerScript = path.resolve(process.argv[1] ?? "");
    const workerArgs = ["start", "--root", root, "--port", String(port), "--tunnel", "off", "--launch-key", launchKey, "--supervised-worker"];
    await runMaster({
      root,
      port,
      tunnel,
      tunnelName: o.name,
      hostname: o.hostname,
      launchKey,
      workerScript,
      workerArgs,
    });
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
