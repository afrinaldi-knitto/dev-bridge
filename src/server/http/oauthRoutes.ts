import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Ctx } from "../context.js";
import { OAuthError } from "../auth/oauth.js";
import { tokenMatches } from "../auth/bearer.js";
import { isLocalHostHeader, parseCookies } from "./localOnly.js";

/**
 * Mount discovery + OAuth di luar localOnly (harus bisa dijangkau klien cloud
 * seperti Gemini lewat tunnel): /.well-known/* dan /oauth/*.
 * Rute UI/API lain tetap dilindungi localOnly.
 */
export function originOf(req: Request): string {
  const proto = (req.get("x-forwarded-proto") ?? req.protocol ?? "http").split(",")[0]!.trim();
  const host = req.get("host") ?? "127.0.0.1";
  return `${proto}://${host}`;
}

function oauthError(res: Response, e: unknown) {
  if (e instanceof OAuthError) return res.status(e.status).json({ error: e.error, error_description: e.message });
  console.error(e);
  return res.status(500).json({ error: "server_error", error_description: "Terjadi kesalahan internal." });
}

function clientAuth(req: Request): { clientId: string; clientSecret: string } {
  const h = req.get("authorization") ?? "";
  if (h.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i >= 0) return { clientId: decodeURIComponent(decoded.slice(0, i)), clientSecret: decodeURIComponent(decoded.slice(i + 1)) };
    } catch {
      /* lanjut ke body */
    }
  }
  const b: any = req.body ?? {};
  return { clientId: String(b.client_id ?? ""), clientSecret: String(b.client_secret ?? "") };
}

export function mountOAuth(app: Express, ctx: Ctx, launchKey?: string) {
  const oauth = ctx.oauth;

  // Rate limit endpoint OAuth publik (terekspos lewat tunnel): register paling ketat
  // (mencegah banjir DCR yang mengusir client sah lewat prune), token/authorize moderat.
  const oauthRateLimit = (maxPerMin: number) => {
    const hits = new Map<string, number[]>();
    let lastPrune = 0;
    return (req: Request, res: Response, next: NextFunction) => {
      const ip = req.get("cf-connecting-ip") ?? req.ip ?? "unknown";
      const now = Date.now();
      const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
      arr.push(now);
      hits.set(ip, arr);
      if (now - lastPrune > 60_000) {
        lastPrune = now;
        for (const [k, v] of hits) {
          const live = v.filter((t) => now - t < 60_000);
          if (live.length) hits.set(k, live);
          else hits.delete(k);
        }
      }
      if (arr.length > maxPerMin) return res.status(429).json({ error: "rate_limited", error_description: "Terlalu banyak request OAuth; tunggu sebentar." });
      next();
    };
  };

  /**
   * Auto-approve dari localhost HANYA bila request membawa bukti sesi lokal pemilik mesin:
   * cookie `devbridge_session` (SameSite=Strict — tidak ikut pada navigasi lintas situs,
   * sehingga halaman web berbahaya tidak bisa memicu approve), header x-devbridge-key,
   * atau query ?k=<launchKey>. Host lokal saja TIDAK cukup (anti CSRF/pencurian code).
   */
  const hasLocalSession = (req: Request): boolean => {
    if (!launchKey) return false;
    const cookie = parseCookies(req.get("cookie") ?? "").devbridge_session;
    if (cookie && tokenMatches(cookie, launchKey)) return true;
    const headerKey = req.get("x-devbridge-key") ?? "";
    if (headerKey && tokenMatches(headerKey, launchKey)) return true;
    const qk = typeof req.query.k === "string" ? req.query.k : "";
    return !!qk && tokenMatches(qk, launchKey);
  };

  const prm = (req: Request, res: Response) => {
    const origin = originOf(req);
    res.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["mcp"] });
  };
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get("/.well-known/oauth-protected-resource/mcp", prm);

  const asMeta = (req: Request, res: Response) => {
    const origin = originOf(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp", "offline_access"],
      token_endpoint_auth_signing_alg_values_supported: ["HS256"],
    });
  };
  app.get("/.well-known/oauth-authorization-server", asMeta);
  app.get("/.well-known/openid-configuration", asMeta);

  // Dynamic Client Registration (RFC 7591)
  app.post("/oauth/register", oauthRateLimit(10), express.json({ limit: "64kb" }), (req, res) => {
    try {
      const meta = { redirect_uris: (req.body as any)?.redirect_uris, scope: (req.body as any)?.scope, client_name: (req.body as any)?.client_name };
      const reg = oauth.registerClient(meta);
      res.status(201).json({
        ...reg,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_basic",
        scope: "mcp offline_access",
      });
    } catch (e) {
      oauthError(res, e);
    }
  });

  // Authorization endpoint: dari tunnel ATAU localhost tanpa sesi UI -> halaman pending (polling);
  // hanya localhost DENGAN sesi launch-key -> redirect langsung dengan code.
  app.get("/oauth/authorize", oauthRateLimit(30), (req, res) => {
    try {
      const q = req.query as Record<string, string | string[]>;
      const get = (k: string) => (Array.isArray(q[k]) ? String(q[k]![0]) : (q[k] as string | undefined)) ?? undefined;
      const params = {
        response_type: get("response_type"),
        client_id: get("client_id"),
        redirect_uri: get("redirect_uri"),
        state: get("state"),
        code_challenge: get("code_challenge"),
        code_challenge_method: get("code_challenge_method"),
        scope: get("scope"),
      };
      const viaTunnel = !!req.get("cf-ray") || !!req.get("cf-connecting-ip");
      const isLocalHost = isLocalHostHeader(req.get("host"));
      if (!viaTunnel && isLocalHost && hasLocalSession(req)) {
        // Validasi dulu (melempar OAuthError bila tidak sah), lalu approve langsung.
        oauth.validateAuthorizeParams(params);
        const url = oauth.approveImmediately({
          clientId: params.client_id!, redirectUri: params.redirect_uri!,
          state: params.state, codeChallenge: params.code_challenge, scope: params.scope,
        });
        return res.redirect(302, url);
      }
      const p = oauth.createAuthorizeRequest(params);
      ctx.bus.emitEvent({ type: "approval.requested", id: p.id, tool: "oauth", detail: `Koneksi MCP baru: ${p.clientId}` });
      return res.status(200).type("html").send(`<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>DevBridge — Persetujuan OAuth</title>
<style>body{font-family:system-ui;background:#121418;color:#d6dde8;display:flex;justify-content:center;padding:48px 16px}main{max-width:520px;background:#1a1e24;border:1px solid #2a2f38;border-radius:10px;padding:24px}code{word-break:break-all}</style></head>
<body><main><h2>DevBridge — koneksi MCP baru</h2>
<p>Aplikasi <b>${escapeHtml(p.clientId)}</b> meminta akses ke DevBridge di mesin ini.</p>
<p>Untuk keamanan, buka UI DevBridge lokal (<code>http://127.0.0.1:${ctx.port}</code>), bagian <b>OAuth</b>, lalu klik <b>Setujui</b> untuk permintaan ini. Halaman ini otomatis melanjutkan begitu disetujui. Permintaan kedaluwarsa dalam 10 menit.</p>
<p id="s">Status: menunggu persetujuan…</p></main>
<script>
const id=${JSON.stringify(p.id)};
const t=setInterval(async()=>{try{const r=await fetch("/oauth/authorize/status?id="+id);const j=await r.json();
if(j.status==="approved"&&j.redirect){clearInterval(t);location.href=j.redirect;}
if(j.status==="denied"){clearInterval(t);document.getElementById("s").textContent="Ditolak oleh pemilik mesin.";}
if(j.status==="expired"){clearInterval(t);document.getElementById("s").textContent="Permintaan kedaluwarsa — ulangi dari aplikasi.";}
}catch(e){}},2000);
</script></body></html>`);
    } catch (e) {
      return oauthError(res, e);
    }
  });

  app.get("/oauth/authorize/status", (req, res) => {
    const id = String(req.query.id ?? "");
    const p = oauth.getPending(id);
    if (!p) return res.json({ status: "expired" });
    if (p.status === "approved") return res.json({ status: "approved", redirect: oauth.redirectForApproved(p) });
    return res.json({ status: p.status });
  });

  // Token endpoint
  app.post("/oauth/token", oauthRateLimit(30), express.urlencoded({ extended: false, limit: "64kb" }), express.json({ limit: "64kb" }), (req, res) => {
    try {
      const b: any = req.body ?? {};
      const { clientId, clientSecret } = clientAuth(req);
      const grant = String(b.grant_type ?? "");
      if (grant === "authorization_code") {
        return res.json(oauth.exchangeCode({
          code: String(b.code ?? ""),
          clientId, clientSecret,
          redirectUri: b.redirect_uri ? String(b.redirect_uri) : undefined,
          codeVerifier: b.code_verifier ? String(b.code_verifier) : undefined,
        }));
      }
      if (grant === "refresh_token") {
        return res.json(oauth.refreshAccess({ refreshToken: String(b.refresh_token ?? ""), clientId, clientSecret }));
      }
      if (grant === "client_credentials") {
        return res.json(oauth.clientCredentials({ clientId, clientSecret, scope: b.scope ? String(b.scope) : undefined }));
      }
      return res.status(400).json({ error: "unsupported_grant_type", error_description: `grant_type tidak didukung: ${grant}` });
    } catch (e) {
      return oauthError(res, e);
    }
  });

  app.post("/oauth/revoke", oauthRateLimit(30), express.urlencoded({ extended: false, limit: "64kb" }), express.json({ limit: "64kb" }), (req, res) => {
    const token = String((req.body as any)?.token ?? "");
    if (token) oauth.revoke(token);
    res.status(200).end();
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
