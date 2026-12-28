// Regression test permanen untuk temuan docs/AUDIT_REPORT.md (SEC-01 s.d. SEC-07).
// Setiap assertion di sini memastikan celah tersebut DITOLAK/diblokir.
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { classifyCommandRisk } from "../src/server/core/commandRisk.js";
import { isDenied, isWriteDenied } from "../src/server/core/pathGuard.js";
import { DEFAULT_DENYLIST, DEFAULT_LIMITS, defaultProjectConfig } from "../src/server/config/defaults.js";
import { loadProjectConfig } from "../src/server/config/loadConfig.js";
import { redactSecrets } from "../src/server/util/redact.js";
import { createContext, persistPolicy, registerTask, updateExecutionMode } from "../src/server/context.js";
import { FileService } from "../src/server/core/fileService.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import { runVerifyLevel } from "../src/server/core/verify.js";
import { PolicyEngine } from "../src/server/core/policy.js";
import { OAuthService } from "../src/server/auth/oauth.js";
import { loadExecutionSettings, loadTrustedPolicy, persistExecutionMode } from "../src/server/auth/token.js";
import http from "node:http";

function rawRequest(port: number, method: string, pathReq: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathReq, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
import { TaskRunner } from "../src/server/core/taskRunner.js";
import { VaultStore } from "../src/server/core/vault.js";
import { EventBus } from "../src/server/util/eventBus.js";

const prevUser = process.env.USERPROFILE;
const prevHome = process.env.HOME;
let fakeHome = "";
beforeAll(async () => {
  fakeHome = await mkdtemp(path.join(tmpdir(), "devbridge-sec-home-"));
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
});
afterAll(async () => {
  process.env.USERPROFILE = prevUser;
  process.env.HOME = prevHome;
  await rm(fakeHome, { recursive: true, force: true });
});

describe("SEC-01 oauth client_credentials hanya untuk client statis", () => {
  it("client dinamis hasil DCR ditolak (401); client statis pemilik tetap bisa", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-oauth-"));
    const started: StartedDevBridge = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
    const base = `http://127.0.0.1:${started.port}`;
    try {
      const reg = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://example.invalid/cb"] }) });
      expect(reg.status).toBe(201);
      const c = (await reg.json()) as any;
      const basic = Buffer.from(`${c.client_id}:${c.client_secret}`).toString("base64");
      const tok = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` }, body: "grant_type=client_credentials" });
      expect(tok.status).toBe(401);
      // Setelah pemilik MEMPERCAYAI client ini di UI lokal, client_credentials-nya boleh.
      expect(started.ctx.oauth.approveClient(c.client_id)).toBe(true);
      const tok2 = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` }, body: "grant_type=client_credentials" });
      expect(tok2.status).toBe(200);
      expect(typeof ((await tok2.json()) as any).access_token).toBe("string");

      // Kontrol: client statis pemilik mesin tetap diterima.
      const sBasic = Buffer.from(`${started.ctx.oauth.staticClientId}:${started.ctx.oauth.staticSecret}`).toString("base64");
      const stok = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${sBasic}` }, body: "grant_type=client_credentials" });
      expect(stok.status).toBe(200);
      const stj = (await stok.json()) as any;
      expect(typeof stj.access_token).toBe("string");
    } finally {
      await started.close();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("SEC-02 klasifikasi risiko per-segmen", () => {
  const d = (cmd: string, hint?: string) => classifyCommandRisk(cmd, "dev", hint).decision;

  it("eksekusi kode arbitrer, chaining, dan trik token akhir menjadi ask (bukan allow)", () => {
    expect(d(`node -e "require('fs').rmSync('data',{recursive:true,force:true})"`, "node")).toBe("ask");
    expect(d(`echo ok & powershell -NoProfile -Command "Remove-Item -Recurse -Force data"`)).toBe("ask");
    expect(d(`powershell -NoProfile -Command "Start-Process calc" \\echo`)).toBe("ask");
    expect(d("python3 -c \"open('x','w')\"")).toBe("ask");
    expect(d("npm run build")).toBe("ask");
    expect(d("git config --global user.email x@y.z")).toBe("deny"); // config global/system = deny (kategori secrets)
  });

  it("path rahasia sebagai argumen perintah apa pun -> deny", () => {
    expect(d("rg -n . .env")).toBe("deny");
    expect(d("type .env")).toBe("deny");
    expect(d("cat config/.env.local")).toBe("deny");
    expect(d("del x.txt")).toBe("ask");
  });

  it("kontrol read-only tetap allow", () => {
    expect(d("git status --porcelain")).toBe("allow");
    expect(d("echo ok && git status")).toBe("allow");
    expect(d("node --version", process.execPath)).toBe("allow");
  });

  it("F2: verba dependensi penuh, rg --pre, path .devbridge, dan script interpreter adalah risky/deny", () => {
    expect(d("npm i left-pad")).toBe("ask");
    expect(d("npm ci")).toBe("ask");
    expect(d("npm uninstall left-pad")).toBe("ask");
    expect(d("type C:/Users/x/.devbridge/vault.json")).toBe("deny");
    expect(d("rg --pre calc x .")).toBe("ask");
    expect(d("node script.js", "node")).toBe("ask");
    expect(d("python render.py", "python")).toBe("ask");
    expect(d("node --check script.js", "node")).toBe("allow");
    expect(d("npm --version 2>&1")).toBe("allow");
  });
});

describe("SEC-03 denylist case-insensitive di Windows", () => {
  it("isDenied/isWriteDenied memperlakukan .ENV dan .GIT sama", () => {
    expect(isDenied(".env", DEFAULT_DENYLIST)).toBe(true);
    expect(isWriteDenied(".git/hooks/x")).toBe(true);
    if (process.platform === "win32") {
      expect(isDenied(".ENV", DEFAULT_DENYLIST)).toBe(true);
      expect(isWriteDenied(".GIT/hooks/x")).toBe(true);
      expect(isWriteDenied("NODE_MODULES/x.js")).toBe(true);
    }
  });
});

describe("SEC-04 config rusak fail-closed saat startup", () => {
  it("JSON rusak melempar error; config valid tetap terbaca", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-cfg-"));
    try {
      await writeFile(path.join(root, "devbridge.config.json"), '{"policy":{"run_shell":"deny"},}', "utf8");
      await expect(loadProjectConfig(root)).rejects.toThrow(/tidak valid/);
      await writeFile(path.join(root, "devbridge.config.json"), '{"policy":{"run_shell":"deny"}}', "utf8");
      const valid = await loadProjectConfig(root);
      expect(valid.policy.run_shell).toBe("deny");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("SEC-05 redaksi format token umum", () => {
  it("Google API key, GitHub token, dan pola lama teredaksi", () => {
    const key = "AIza" + "Sy" + "DUMMY".repeat(6) + "123";
    expect(redactSecrets(`key ${key}`).includes(key)).toBe(false);
    expect(redactSecrets(`key ${key}`)).toContain("[REDACTED]");
    expect(redactSecrets("token ghp_1234567890abcdefghij")).not.toContain("ghp_1234567890abcdefghij");
    expect(redactSecrets("Bearer abc.def.ghi")).toContain("[REDACTED]");
    // Format JSON: nilai kunci sensitif ikut teredaksi, struktur JSON tetap valid.
    const jsonRedacted = redactSecrets('{"oauthClientSecret": "abc123", "name": "devbridge"}');
    expect(jsonRedacted).not.toContain("abc123");
    expect(jsonRedacted).toContain("[REDACTED]");
    expect(() => JSON.parse(jsonRedacted)).not.toThrow();
  });
});

describe("SEC-06 autoVerify tidak menjalankan langkah risky secara otomatis", () => {
  it("profil safe + verify node -e -> diblokir, file pwned tidak dibuat", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-av-"));
    try {
      const cfg = defaultProjectConfig();
      cfg.securityProfile = "safe";
      cfg.verify = { quick: [{ cmd: process.execPath, args: ["-e", "require('fs').writeFileSync('pwned.txt','1')"] }] };
      const ctx = createContext({ root, config: cfg, token: "sec-token-sec-token", port: 0 });
      await ctx.files.write("a.txt", "memicu auto-verify\n");
      await ctx.autoVerify.whenIdle(20_000);
      expect(await stat(path.join(root, "pwned.txt")).then(() => true, () => false)).toBe(false);
      expect(ctx.autoVerify.status).toBe("failed"); // configured, tetapi langkah diblokir risiko
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("SEC-07 nilai vault tidak bocor lewat output task", () => {
  it("secret yang dicetak proses anak teredaksi literal", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-vault-"));
    try {
      const store = new VaultStore(path.join(root, "vault.json"));
      const secret = "nilai-rahasia-" + "tidak-berpola-123";
      store.set("DEMO_KEY", secret);
      const runner = new TaskRunner(root, {}, new EventBus(), 1_048_576, (spec) => store.resolveEnv(spec));
      const r: any = await runner.runAdHoc({ cmd: process.execPath, args: ["-e", "console.log(process.env.X)"], env: { X: "vault:DEMO_KEY" } }, 20);
      expect(r.status).toBe("done");
      expect(String(r.output)).not.toContain(secret);
      expect(String(r.output)).toContain("[REDACTED_VAULT]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("F1 agent tidak bisa menulis ulang aturan keamanannya", () => {
  it("write agent ke devbridge.config.json DENIED_PATH; UI boleh", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f1-"));
    try {
      const files = new FileService(root, { limits: { ...DEFAULT_LIMITS }, denylist: [], checkpoints: new CheckpointStore(root), bus: new EventBus(), autoCheckpoint: false });
      await expect(files.write("devbridge.config.json", "{}")).rejects.toMatchObject({ code: "DENIED_PATH" });
      const ok = await files.write("devbridge.config.json", "{}", undefined, false, "ui");
      expect(ok.path).toBe("devbridge.config.json");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("registerTask tidak mengubah securityProfile/policy runtime; persistPolicy (UI) mengubah", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f1b-"));
    const previousUserProfile = process.env.USERPROFILE;
    process.env.USERPROFILE = root;
    try {
      await writeFile(path.join(root, "devbridge.config.json"), JSON.stringify({ securityProfile: "dev", policy: { delete_path: "ask" } }), "utf8");
      const cfg = await loadProjectConfig(root);
      const ctx = createContext({ root, config: cfg, token: "sec-token-sec-token", port: 0 });
      await registerTask(ctx, "t1", { cmd: process.execPath, args: ["--version"] });
      expect((await ctx.checkpoints.list()).length).toBeGreaterThan(0);
      expect(ctx.executionMode).toBe("restricted-operations"); // legacy project profile cannot silently select a permissive mode
      expect(ctx.config.securityProfile).toBe("safe");
      expect(ctx.policy.get("delete_path")).toBe("ask");
      expect(ctx.policy.get("register_task")).toBe("ask"); // registrasi task wajib approval
      await persistPolicy(ctx, "delete_path", "allow");
      expect(ctx.policy.get("delete_path")).toBe("allow");
      expect(loadTrustedPolicy().delete_path).toBe("allow"); // canonical execution policy survives context restart
      await updateExecutionMode(ctx, "autonomous-developer");
      expect(ctx.executionMode).toBe("autonomous-developer");
      expect(ctx.config.securityProfile).toBe("dev");
      expect(loadExecutionSettings(ctx.projectId).mode).toBe("autonomous-developer");
      ctx.policy.replaceAll({ delete_path: "deny" });
      expect(ctx.policy.get("delete_path")).toBe("allow"); // project reload cannot override trusted owner policy
    } finally {
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("verify manual: langkah risky tanpa approval -> blocked-risk; dengan approval -> jalan", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f1c-"));
    try {
      const cfg = defaultProjectConfig();
      cfg.verify = { quick: [{ cmd: process.execPath, args: ["-e", "console.log('jalan')"] }] };
      const runner = new TaskRunner(root, {}, new EventBus());
      const blocked = await runVerifyLevel({ tasks: runner, config: cfg }, "quick");
      expect(blocked.ok).toBe(false);
      expect(blocked.steps[0]!.status).toBe("blocked-risk");
      let approved = false;
      const res = await runVerifyLevel({ tasks: runner, config: cfg, askApproval: async () => { approved = true; } }, "quick");
      expect(approved).toBe(true);
      expect(res.ok).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("F5 UI lokal: origin persis + sec-fetch + redirect loopback + PKCE", () => {
  it("Origin port lain 403, same-origin lolos; Sec-Fetch-Site cross-site pada POST 403", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f5-"));
    const started: StartedDevBridge = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
    const key = started.launchKey;
    try {
      const crossPort = await rawRequest(started.port, "GET", "/api/project", { "x-devbridge-key": key, origin: "http://127.0.0.1:3000" });
      expect(crossPort.status).toBe(403);
      const sameOrigin = await rawRequest(started.port, "GET", "/api/project", { "x-devbridge-key": key, origin: `http://127.0.0.1:${started.port}` });
      expect(sameOrigin.status).toBe(200);
      const crossSite = await rawRequest(started.port, "POST", "/api/killswitch", { "x-devbridge-key": key, "content-type": "application/json", "sec-fetch-site": "cross-site" }, JSON.stringify({ on: false }));
      expect(crossSite.status).toBe(403);
      const sameSite = await rawRequest(started.port, "POST", "/api/killswitch", { "x-devbridge-key": key, "content-type": "application/json", "sec-fetch-site": "same-origin" }, JSON.stringify({ on: false }));
      expect(sameSite.status).toBe(200);
    } finally {
      await started.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("redirect loopback harus terdaftar (port boleh beda); PKCE wajib", () => {
    const svc = new OAuthService({ enabled: true, staticClientId: "devbridge", staticSecret: "s".repeat(32) });
    const reg = svc.registerClient({ redirect_uris: ["http://127.0.0.1:9999/cb"] });
    expect(svc.isAllowedRedirect(reg.client_id, "http://127.0.0.1:8888/cb")).toBe(true);
    expect(svc.isAllowedRedirect(reg.client_id, "http://localhost:9999/cb")).toBe(true);
    expect(svc.isAllowedRedirect(reg.client_id, "http://127.0.0.1:9999/lainnya")).toBe(false);
    expect(svc.isAllowedRedirect("devbridge", "http://127.0.0.1:9999/cb")).toBe(false);
    expect(() => svc.validateAuthorizeParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:9999/cb" }))
      .toThrow(expect.objectContaining({ error: "invalid_request" }));
    expect(() => svc.validateAuthorizeParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:9999/cb", code_challenge: "abc", code_challenge_method: "S256" }))
      .not.toThrow();
  });
});

describe("F6 checkpoint serial, restore symlink-safe, batas ukuran, non-UTF8", () => {
  it("dua ensureSessionCheckpoint paralel menghasilkan manifest utuh berisi keduanya", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f6-"));
    try {
      await writeFile(path.join(root, "a.txt"), "A\n", "utf8");
      await writeFile(path.join(root, "b.txt"), "B\n", "utf8");
      const store = new CheckpointStore(root);
      const [idA, idB] = await Promise.all([
        store.ensureSessionCheckpoint("a.txt", path.join(root, "a.txt")),
        store.ensureSessionCheckpoint("b.txt", path.join(root, "b.txt")),
      ]);
      expect(idA).toBe(idB);
      const m = await store.readManifest(idA);
      expect(m.backups).toContain("a.txt");
      expect(m.backups).toContain("b.txt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("str_replace pada file non-UTF-8 ditolak NOT_TEXT dan file tidak berubah", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f6b-"));
    try {
      const original = Buffer.from([0xe9, 0x41, 0x0a]);
      await writeFile(path.join(root, "bin.dat"), original);
      const files = new FileService(root, { limits: { ...DEFAULT_LIMITS }, denylist: [], checkpoints: new CheckpointStore(root), bus: new EventBus(), autoCheckpoint: false });
      await expect(files.strReplace("bin.dat", "A", "Z")).rejects.toMatchObject({ code: "NOT_TEXT" });
      await expect(files.read("bin.dat")).rejects.toMatchObject({ code: "NOT_TEXT" });
      expect((await readFile(path.join(root, "bin.dat"))).equals(original)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restore dengan symlink keluar root ditolak dan target luar tidak tersentuh", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f6c-"));
    const root = path.join(base, "proj");
    const outsideDir = path.join(base, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "victim.txt"), "AMAN", "utf8");
    try {
      await symlink(outsideDir, path.join(root, "dirlink"), "dir");
    } catch {
      await rm(base, { recursive: true, force: true });
      return; // Windows tanpa privilege symlink: lewati
    }
    try {
      const store = new CheckpointStore(root);
      const id = await store.createManual();
      const filesDir = path.join(root, ".devbridge", "backups", id, "files", "dirlink");
      await mkdir(filesDir, { recursive: true });
      await writeFile(path.join(filesDir, "victim.txt"), "JAHAT", "utf8");
      await writeFile(path.join(root, ".devbridge", "backups", id, "manifest.json"), JSON.stringify({
        id, createdAt: new Date().toISOString(), backups: ["dirlink/victim.txt"], created: [], deleted: [],
      }), "utf8");
      await expect(store.restore(id)).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
      expect(await readFile(path.join(outsideDir, "victim.txt"), "utf8")).toBe("AMAN");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("prune membuang checkpoint tertua sampai total ukuran di bawah batas", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f6d-"));
    try {
      const backupsDir = path.join(root, ".devbridge", "backups");
      for (let i = 0; i < 3; i++) {
        const id = `2026-01-01T00-00-0${i}-000`;
        await mkdir(path.join(backupsDir, id, "files"), { recursive: true });
        await writeFile(path.join(backupsDir, id, "files", "blob.bin"), Buffer.alloc(1000, 0x61));
        await writeFile(path.join(backupsDir, id, "manifest.json"), JSON.stringify({
          id, createdAt: "2026-01-01T00:00:00.000Z", backups: ["blob.bin"], created: [], deleted: [],
        }), "utf8");
      }
      const store = new CheckpointStore(root, 2500);
      await store.prune({ keep: 20 });
      expect((await store.list()).length).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("F9 read menolak file >50MB sebagai TOO_LARGE", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-f9-"));
    try {
      await writeFile(path.join(root, "huge.txt"), Buffer.alloc(50_000_001, 0x61));
      const files = new FileService(root, { limits: { ...DEFAULT_LIMITS }, denylist: [], checkpoints: new CheckpointStore(root), bus: new EventBus(), autoCheckpoint: false });
      await expect(files.read("huge.txt")).rejects.toMatchObject({ code: "TOO_LARGE" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Execution config migration", () => {
  it("migrates legacy trustedPolicy into execution.policyOverrides without losing existing entries", async () => {
    const dir = path.join(fakeHome, ".devbridge");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify({ token: "test-token-not-a-real-secret", trustedPolicy: { delete_path: "allow" } }), "utf8");

    expect(loadExecutionSettings("project-migrate-1").policyOverrides.delete_path).toBe("allow");
    await persistExecutionMode("project-migrate-1", "autonomous-safe");

    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.trustedPolicy).toBeUndefined();
    expect(saved.execution.projectModes["project-migrate-1"]).toBe("autonomous-safe");
    expect(saved.execution.policyOverrides.delete_path).toBe("allow");
    expect(loadTrustedPolicy().delete_path).toBe("allow");
  });
});

describe("Execution mode API", () => {
  it("defaults to Restricted Operations and persists the selected mode per project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-execution-mode-"));
    const started = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
    const headers = {
      "x-devbridge-key": started.launchKey,
      origin: `http://127.0.0.1:${started.port}`,
      "sec-fetch-site": "same-origin",
    };
    try {
      const initial = await rawRequest(started.port, "GET", "/api/execution", headers);
      expect(initial.status).toBe(200);
      expect(JSON.parse(initial.text).mode).toBe("restricted-operations");

      const changed = await rawRequest(started.port, "PUT", "/api/execution", {
        ...headers,
        "content-type": "application/json",
      }, JSON.stringify({ mode: "autonomous-developer" }));
      expect(changed.status).toBe(200);
      expect(JSON.parse(changed.text)).toMatchObject({ ok: true, mode: "autonomous-developer", securityProfile: "dev" });

      const reloaded = await rawRequest(started.port, "GET", "/api/execution", headers);
      expect(JSON.parse(reloaded.text).mode).toBe("autonomous-developer");
    } finally {
      // This API test has no running jobs/workplan to freeze; closeForUpdate avoids a shutdown freeze write.
      await (started as any).closeForUpdate();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("F9 refresh token expiry", () => {
  it("refresh token baru punya expiresAt; yang kedaluwarsa ditolak dan dihapus", async () => {
    const { createHash } = await import("node:crypto");
    const svc = new OAuthService({ enabled: true, staticClientId: "devbridge", staticSecret: "s".repeat(32) });
    const verifier = "v".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const url = svc.approveImmediately({ clientId: "devbridge", redirectUri: "https://oauth-redirect.googleusercontent.com/r/x", codeChallenge: challenge, scope: "mcp offline_access" });
    const code = new URL(url).searchParams.get("code")!;
    const minted: any = svc.exchangeCode({ code, clientId: "devbridge", clientSecret: "s".repeat(32), codeVerifier: verifier });
    expect(typeof minted.refresh_token).toBe("string");
    const rec: any = [...(svc as any).refreshTokens.values()][0];
    expect(rec.expiresAt).toBeGreaterThan(Date.now());
    rec.expiresAt = Date.now() - 1000;
    expect(() => svc.refreshAccess({ refreshToken: minted.refresh_token, clientId: "devbridge", clientSecret: "s".repeat(32) }))
      .toThrow(expect.objectContaining({ error: "invalid_grant" }));
    expect((svc as any).refreshTokens.size).toBe(0);
  });
});

describe("tombol Bersihkan panel Persetujuan", () => {
  it("clearPendingAll menolak semua approval yang menunggu", async () => {
    const engine = new PolicyEngine({ run_shell: "ask" }, new EventBus());
    const pending = engine.check("run_shell", "uji", 60_000);
    pending.catch(() => {}); // akan ditolak oleh clear di bawah
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.listPending().length).toBe(1);
    expect(engine.clearPendingAll()).toBe(1);
    await expect(pending).rejects.toMatchObject({ code: "APPROVAL_TIMEOUT" });
    expect(engine.listPending().length).toBe(0);
  });

  it("denyAllPending + clearDynamicClients membersihkan OAuth pending dan client dinamis beserta tokennya", () => {
    const svc = new OAuthService({ enabled: true, staticClientId: "devbridge", staticSecret: "s".repeat(32) });
    const reg = svc.registerClient({ redirect_uris: ["https://example.com/cb"] });
    const pend = svc.createAuthorizeRequest({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://example.com/cb", code_challenge: "abc", code_challenge_method: "S256" });
    expect(svc.denyAllPending()).toBe(1);
    expect(svc.listPending().length).toBe(0);
    expect(svc.getPending(pend.id)?.status).toBe("denied");

    expect(svc.approveClient(reg.client_id)).toBe(true);
    const minted = svc.clientCredentials({ clientId: reg.client_id, clientSecret: reg.client_secret });
    expect(svc.isAccessTokenValid(minted.access_token)).toBe(true);
    expect(svc.clearDynamicClients()).toBeGreaterThanOrEqual(1);
    expect(svc.findClient(reg.client_id)).toBeNull();
    expect(svc.isAccessTokenValid(minted.access_token)).toBe(false);
    // Client statis milik pemilik tidak tersentuh.
    expect(svc.findClient("devbridge")).not.toBeNull();
  });

  it("endpoint clear: tanpa key 401; dengan key membersihkan pending approval + OAuth + client dinamis", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-sec-clear-"));
    const started: StartedDevBridge = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
    const key = started.launchKey;
    try {
      const noKey = await fetch(`${base2(started)}/api/approvals/clear`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(noKey.status).toBe(401);

      const pending = started.ctx.policy.askApproval("run_shell", "uji clear");
      pending.catch(() => {});
      started.ctx.oauth.registerClient({ redirect_uris: ["https://example.com/cb"] });
      const pend = started.ctx.oauth.createAuthorizeRequest({ response_type: "code", client_id: started.ctx.oauth.listClients().find((c) => c.source === "dynamic")!.clientId, redirect_uri: "https://example.com/cb", code_challenge: "abc", code_challenge_method: "S256" });
      expect(pend.status).toBe("pending");
      await new Promise((r) => setTimeout(r, 20));
      expect(started.ctx.policy.listPending().length).toBe(1);

      const headers = { "content-type": "application/json", "x-devbridge-key": key };
      const c1 = await fetch(`${base2(started)}/api/approvals/clear`, { method: "POST", headers, body: "{}" });
      expect(((await c1.json()) as any).cleared).toBe(1);
      const c2 = await fetch(`${base2(started)}/api/oauth/pending/clear`, { method: "POST", headers, body: "{}" });
      expect(((await c2.json()) as any).cleared).toBe(1);
      const c3 = await fetch(`${base2(started)}/api/oauth/clients/clear`, { method: "POST", headers, body: "{}" });
      expect(((await c3.json()) as any).removed).toBe(1);
      expect(started.ctx.policy.listPending().length).toBe(0);
      expect(started.ctx.oauth.listPending().length).toBe(0);
      expect(started.ctx.oauth.listClients().filter((c) => c.source === "dynamic").length).toBe(0);
      await expect(pending).rejects.toMatchObject({ code: "APPROVAL_TIMEOUT" });
    } finally {
      await started.close();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    function base2(s: StartedDevBridge) { return `http://127.0.0.1:${s.port}`; }
  });
});
