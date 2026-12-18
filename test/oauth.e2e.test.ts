import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSrc = path.join(here, "fixtures", "ts-sample");

let started: StartedDevBridge;
let base = "";
let launchKey = "";

const CF = { "cf-ray": "test-DFW", "cf-connecting-ip": "203.0.113.9" };

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function mcpWith(token: string) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return r;
}

beforeAll(async () => {
  const fakeHome = path.join(tmpdir(), `devbridge-oauth-home-${Date.now()}`);
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  delete process.env.DEVBRIDGE_OAUTH_CLIENT_SECRET;
  const workRoot = path.join(tmpdir(), `devbridge-oauth-e2e-${Date.now()}`);
  await mkdir(workRoot, { recursive: true });
  await cp(fixtureSrc, workRoot, { recursive: true });
  started = await startDevBridge({ root: workRoot, port: 0, tunnel: "off", withWatcher: false });
  base = `http://127.0.0.1:${started.port}`;
  launchKey = started.launchKey;
});

afterAll(async () => {
  await started?.close();
});

describe("CORS untuk validator connector claude.ai", () => {
  it("preflight OPTIONS di /mcp, /oauth, /.well-known sukses; 401 meng-expose WWW-Authenticate", async () => {
    for (const p of ["/mcp", "/oauth/register", "/oauth/token", "/.well-known/oauth-authorization-server"]) {
      const r = await fetch(`${base}${p}`, {
        method: "OPTIONS",
        headers: { origin: "https://claude.ai", "access-control-request-method": "POST", "access-control-request-headers": "content-type,authorization,mcp-protocol-version" },
      });
      expect(r.status, p).toBe(204);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(r.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
    }
    const r401 = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { origin: "https://claude.ai", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{}",
    });
    expect(r401.status).toBe(401);
    expect(r401.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("rute UI /api/* TIDAK diberi CORS", async () => {
    const r = await fetch(`${base}/api/project`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("OAuth untuk Gemini (discovery + DCR + code/PKCE)", () => {
  it("PRM RFC9728 dan AS metadata RFC8414 tersedia (juga via header CF)", async () => {
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`, { headers: CF })).json();
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers).toEqual([base]);

    const prm2 = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm2.resource).toBe(`${base}/mcp`);

    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: CF })).json();
    expect(as.authorization_endpoint).toBe(`${base}/oauth/authorize`);
    expect(as.token_endpoint).toBe(`${base}/oauth/token`);
    expect(as.registration_endpoint).toBe(`${base}/oauth/register`);
    expect(as.code_challenge_methods_supported).toContain("S256");
    expect(as.grant_types_supported).toContain("refresh_token");
  });

  it("401 di /mcp membawa WWW-Authenticate resource_metadata", async () => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(r.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");
  });

  it("alur penuh: DCR -> authorize via tunnel (pending) -> approve lokal -> token -> /mcp -> refresh tidak berotasi", async () => {
    // 1. Dynamic Client Registration (Gemini tanpa Client ID/Secret)
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", ...CF },
      body: JSON.stringify({
        redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/devbridge-test"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = await regRes.json();
    expect(reg.client_id).toBeTruthy();
    expect(reg.client_secret).toBeTruthy();

    // 2. Authorize datang dari tunnel (redirect browser Google) -> halaman pending
    const { verifier, challenge } = pkce();
    const authUrl = `${base}/oauth/authorize?response_type=code&client_id=${reg.client_id}` +
      `&redirect_uri=${encodeURIComponent("https://oauth-redirect.googleusercontent.com/r/devbridge-test")}` +
      `&state=keadaan-acak-123&code_challenge=${challenge}&code_challenge_method=S256&scope=mcp%20offline_access`;
    const pageRes = await fetch(authUrl, { headers: CF });
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("menunggu persetujuan");

    // Token BELUM bisa dipakai sebelum approve lokal: belum ada code sama sekali,
    // dan daftar pending harus memuat permintaan ini.
    const pendingRes = await fetch(`${base}/api/oauth/pending`, { headers: { "x-devbridge-key": launchKey } });
    const pending = (await pendingRes.json()).pending;
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(pending[0].clientId).toBe(reg.client_id);
    const pendingId = pending[0].id;

    // Status masih pending
    const st1 = await (await fetch(`${base}/oauth/authorize/status?id=${pendingId}`)).json();
    expect(st1.status).toBe("pending");

    // 3. Pemilik mesin menyetujui di UI lokal
    const decRes = await fetch(`${base}/api/oauth/pending/${pendingId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-devbridge-key": launchKey },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect((await decRes.json()).status).toBe("approved");

    const st2 = await (await fetch(`${base}/oauth/authorize/status?id=${pendingId}`)).json();
    expect(st2.status).toBe("approved");
    const redirectUrl = new URL(st2.redirect);
    expect(redirectUrl.origin).toBe("https://oauth-redirect.googleusercontent.com");
    expect(redirectUrl.searchParams.get("state")).toBe("keadaan-acak-123");
    const code = redirectUrl.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 4. Token exchange (client_secret_basic + PKCE verifier)
    const basic = Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString("base64");
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://oauth-redirect.googleusercontent.com/r/devbridge-test",
        code_verifier: verifier,
      }).toString(),
    });
    const tok = await tokRes.json();
    expect(tok.access_token).toBeTruthy();
    expect(tok.refresh_token).toBeTruthy();
    expect(tok.token_type).toBe("Bearer");

    // code single-use
    const reuse = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "https://oauth-redirect.googleusercontent.com/r/devbridge-test", code_verifier: verifier }).toString(),
    });
    expect(reuse.status).toBe(400);

    // 5. Access token OAuth diterima di /mcp
    expect((await mcpWith(tok.access_token)).status).toBe(200);

    // 6. Refresh: access baru, refresh token SAMA (tidak berotasi)
    const refRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    const ref = await refRes.json();
    expect(ref.access_token).toBeTruthy();
    expect(ref.access_token).not.toBe(tok.access_token);
    expect(ref.refresh_token).toBe(tok.refresh_token);
    expect((await mcpWith(ref.access_token)).status).toBe(200);
  });

  it("authorize dari localhost TANPA sesi UI menunggu approval; DENGAN sesi launch-key langsung redirect, client statis + secret salah ditolak", async () => {
    const secret = started.ctx.oauth.staticSecret;
    const clientId = started.ctx.oauth.staticClientId;
    const { verifier, challenge } = pkce();
    const authUrl = `${base}/oauth/authorize?response_type=code&client_id=${clientId}` +
      `&redirect_uri=${encodeURIComponent("https://oauth-redirect.googleusercontent.com/r/devbridge-static")}` +
      `&state=st&code_challenge=${challenge}&code_challenge_method=S256`;
    // Tanpa cookie/header sesi pemilik mesin: JANGAN auto-approve (anti CSRF dari web berbahaya).
    const noSession = await fetch(authUrl, { redirect: "manual" });
    expect(noSession.status).toBe(200);
    expect(await noSession.text()).toContain("menunggu persetujuan");
    // Dengan sesi UI lokal (cookie devbridge_session dari ?k=...): auto-approve.
    const r = await fetch(authUrl, { redirect: "manual", headers: { cookie: `devbridge_session=${launchKey}` } });
    expect(r.status).toBe(302);
    const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const bad = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, client_secret: "salah-total", code_verifier: verifier }).toString(),
    });
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as any).error).toBe("invalid_client");

    // Code yang sama tidak hangus hanya karena percobaan dengan secret salah.
    const good = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, client_secret: secret, code_verifier: verifier }).toString(),
    });
    expect(good.status).toBe(200);
    const tok = await good.json();
    expect((await mcpWith(tok.access_token)).status).toBe(200);
  });

  it("DCR menolak redirect_uri http non-localhost dan >16 URI", async () => {
    const bad = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://jahat.example.com/cb"] }),
    });
    expect(bad.status).toBe(400);
    const many = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: Array.from({ length: 17 }, (_, i) => `https://x${i}.example.com/cb`) }),
    });
    expect(many.status).toBe(400);
  });
});
