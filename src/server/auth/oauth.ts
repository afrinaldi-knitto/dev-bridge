import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { redactSecrets } from "../util/redact.js";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { globalConfigDir } from "./token.js";

/**
 * Authorization server OAuth 2.1 minimal untuk MCP — agar klien yang TIDAK bisa
 * mengirim header kustom (Gemini di gemini.google.com) tetap bisa terhubung:
 *
 *   1. Discovery RFC 9728 (/.well-known/oauth-protected-resource) + RFC 8414
 *      (/.well-known/oauth-authorization-server), dipicu header WWW-Authenticate.
 *   2. Dynamic Client Registration RFC 7591 (POST /oauth/register) — Gemini
 *      mendaftarkan dirinya sendiri bila field Client ID/Secret dikosongkan.
 *   3. Authorization-code + PKCE S256. Request authorize yang datang DARI TUNNEL
 *      (browser pengguna hasil redirect Google) masuk antrean pending dan hanya
 *      diteruskan setelah pemilik mesin menyetujui di UI lokal — pendaftar dari
 *      internet tidak bisa menyetujui dirinya sendiri.
 *   4. Refresh token TIDAK berotasi (persyaratan keras Gemini: rotasi membuat
 *      koneksi putus dan meminta re-link berulang).
 *
 * Semua secret/token disimpan sebagai hash sha256 di ~/.devbridge/ (0600).
 */

export class OAuthError extends Error {
  constructor(
    public error: string,
    public status: number,
    desc: string,
  ) {
    super(desc);
    this.name = "OAuthError";
  }
}

export interface OAuthClient {
  clientId: string;
  secretHash: string;
  redirectUris: string[];
  source: "static" | "dynamic";
  createdAt: string;
  clientName?: string;
  /** Client dinamis hanya boleh client_credentials bila pemilik mesin menyetujuinya di UI. */
  approved?: boolean;
}

export interface PendingAuth {
  id: string;
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  createdAt: string;
  expiresAt: number;
  status: "pending" | "approved" | "denied";
  code?: string;
}

interface CodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  scope: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scope: string;
  expiresAt?: number;
  createdAt: string;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const rand = (n = 32) => randomBytes(n).toString("base64url");
const ACCESS_TTL_MS = 3600_000;
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000;
const CODE_TTL_MS = 120_000;
const PENDING_TTL_MS = 600_000;
const GOOGLE_REDIRECT_HOSTS = new Set(["oauth-redirect.googleusercontent.com"]);

function atomicWriteJsonSync(file: string, data: unknown): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${randomUUID()}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* Windows ACL profil pengguna berlaku */ }
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* abaikan cleanup */ }
    throw error;
  }
}

export class OAuthService {
  enabled: boolean;
  readonly staticClientId: string;
  /** Hanya untuk ditampilkan ke pemilik mesin di UI lokal / CLI (in-memory; di disk hanya hash-nya yang dipakai verifikasi selain file config lama). */
  readonly staticSecret: string;
  private staticSecretHash: string;
  private clients = new Map<string, OAuthClient>();
  private codes = new Map<string, CodeRecord>();
  private pending = new Map<string, PendingAuth>();
  private accessTokens = new Map<string, TokenRecord>();
  private refreshTokens = new Map<string, TokenRecord>();

  constructor(opts: { enabled?: boolean; staticClientId?: string; staticSecret?: string }) {
    this.enabled = opts.enabled ?? process.env.DEVBRIDGE_OAUTH_DISABLED !== "1";
    this.staticClientId = opts.staticClientId ?? process.env.DEVBRIDGE_OAUTH_CLIENT_ID ?? "devbridge";
    const secret = opts.staticSecret ?? process.env.DEVBRIDGE_OAUTH_CLIENT_SECRET ?? rand(32);
    this.staticSecret = secret;
    this.staticSecretHash = hash(secret);
    this.loadPersisted();
  }

  // ---------- persistensi (hash saja) ----------
  private clientsFile() {
    return path.join(globalConfigDir(), "oauth-clients.json");
  }
  private tokensFile() {
    return path.join(globalConfigDir(), "oauth-tokens.json");
  }
  private readJson<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      return fallback;
    }
  }
  private writeJson(file: string, data: unknown) {
    // Token/client persistence must fail loudly; silent write failure can make revoked or unapproved state reappear after restart.
    atomicWriteJsonSync(file, data);
  }

  /** Pangkas token kedaluwarsa, code, pending lama, dan client DCR berlebih (endpoint register terbuka ke internet). */
  prune() {
    const now = Date.now();
    let tokensChanged = false;
    for (const [h, r] of this.accessTokens) {
      if (r.expiresAt && r.expiresAt < now) { this.accessTokens.delete(h); tokensChanged = true; }
    }
    for (const [h, r] of this.refreshTokens) {
      if (!r.expiresAt) { r.expiresAt = now + REFRESH_TTL_MS; tokensChanged = true; } // token lama: grandfather 90 hari dari sekarang
      else if (r.expiresAt < now) { this.refreshTokens.delete(h); tokensChanged = true; }
    }
    for (const [code, r] of this.codes) {
      if (r.expiresAt < now) this.codes.delete(code);
    }
    this.prunePending();
    const activeClientIds = new Set<string>();
    for (const r of this.accessTokens.values()) activeClientIds.add(r.clientId);
    for (const r of this.refreshTokens.values()) activeClientIds.add(r.clientId);
    // Client dinamis yang sudah disetujui pemilik ATAU memiliki token aktif tidak boleh tergeser oleh prune().
    // Hanya client dinamis sementara (belum disetujui & tanpa token aktif) yang dibatasi maks 100.
    const removableDyn = [...this.clients.values()]
      .filter((c) => c.source === "dynamic" && c.approved !== true && !activeClientIds.has(c.clientId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let clientsChanged = false;
    while (removableDyn.length > 100) {
      const old = removableDyn.shift()!;
      this.clients.delete(old.clientId);
      clientsChanged = true;
    }
    if (tokensChanged) this.persistTokens();
    if (clientsChanged) this.persistClients();
  }
  private loadPersisted() {
    const cj = this.readJson<{ clients?: OAuthClient[] }>(this.clientsFile(), {});
    for (const c of cj.clients ?? []) this.clients.set(c.clientId, c);
    const tj = this.readJson<{ access?: Record<string, TokenRecord>; refresh?: Record<string, TokenRecord> }>(this.tokensFile(), {});
    for (const [h, r] of Object.entries(tj.access ?? {})) this.accessTokens.set(h, r);
    for (const [h, r] of Object.entries(tj.refresh ?? {})) this.refreshTokens.set(h, r);
  }
  private persistClients() {
    this.writeJson(this.clientsFile(), { clients: [...this.clients.values()] });
  }
  private persistTokens() {
    this.writeJson(this.tokensFile(), {
      access: Object.fromEntries(this.accessTokens),
      refresh: Object.fromEntries(this.refreshTokens),
    });
  }

  // ---------- clients ----------
  findClient(clientId: string): OAuthClient | null {
    if (clientId === this.staticClientId) {
      return { clientId, secretHash: this.staticSecretHash, redirectUris: [], source: "static", createdAt: "" };
    }
    return this.clients.get(clientId) ?? null;
  }

  verifyClient(clientId: string, secret: string): boolean {
    const c = this.findClient(clientId);
    if (!c || !secret) return false;
    const a = Buffer.from(hash(secret));
    const b = Buffer.from(c.secretHash);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  registerClient(meta: { redirect_uris?: unknown; scope?: unknown; client_name?: unknown }): { client_id: string; client_secret: string; redirect_uris: string[]; client_name?: string } {
    const urisRaw = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((x): x is string => typeof x === "string") : [];
    if (urisRaw.length === 0) throw new OAuthError("invalid_redirect_uri", 400, "redirect_uris wajib diisi (maks 16).");
    if (urisRaw.length > 16) throw new OAuthError("invalid_redirect_uri", 400, "redirect_uris maks 16.");
    for (const u of urisRaw) {
      let url: URL;
      try {
        url = new URL(u);
      } catch {
        throw new OAuthError("invalid_redirect_uri", 400, `redirect_uri tidak valid: ${u}`);
      }
      if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
        throw new OAuthError("invalid_redirect_uri", 400, `redirect_uri harus https (atau localhost untuk dev): ${u}`);
      }
    }
    this.prune();
    const clientId = `dyn_${rand(12)}`;
    const clientSecret = rand(32);
    const clientName = typeof meta.client_name === "string"
      ? redactSecrets(meta.client_name).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 80) || undefined
      : undefined;
    this.clients.set(clientId, {
      clientId,
      secretHash: hash(clientSecret),
      redirectUris: urisRaw,
      source: "dynamic",
      createdAt: new Date().toISOString(),
      clientName,
      approved: false,
    });
    this.persistClients();
    return { client_id: clientId, client_secret: clientSecret, redirect_uris: urisRaw, ...(clientName ? { client_name: clientName } : {}) };
  }

  /** Daftar client untuk panel UI lokal (tanpa secret/hash). */
  listClients(): { clientId: string; source: "static" | "dynamic"; redirectUris: string[]; createdAt: string; approved: boolean }[] {
    const dyn = [...this.clients.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => ({ clientId: c.clientId, source: c.source, redirectUris: c.redirectUris, createdAt: c.createdAt, approved: c.approved === true }));
    return [{ clientId: this.staticClientId, source: "static", redirectUris: [], createdAt: "", approved: true }, ...dyn];
  }

  /** Pemilik mesin menyetujui satu client dinamis (mis. backend connector) di UI lokal. */
  approveClient(clientId: string): boolean {
    const c = this.clients.get(clientId);
    if (!c || c.source !== "dynamic") return false;
    c.approved = true;
    this.persistClients();
    return true;
  }

  isAllowedRedirect(clientId: string, redirectUri: string): boolean {
    let url: URL;
    try {
      url = new URL(redirectUri);
    } catch {
      return false;
    }
    if (GOOGLE_REDIRECT_HOSTS.has(url.hostname)) return url.protocol === "https:";
    const isLoopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    const c = this.findClient(clientId);
    if (!c) return false;
    if (isLoopback(url.hostname)) {
      // Loopback: wajib terdaftar untuk client ini; port boleh berbeda (RFC 8252),
      // protokol + pathname harus sama persis.
      return c.redirectUris.some((r) => {
        try {
          const u = new URL(r);
          return u.protocol === url.protocol && isLoopback(u.hostname) && u.pathname === url.pathname;
        } catch {
          return false;
        }
      });
    }
    return c.redirectUris.includes(redirectUri);
  }

  // ---------- authorize (pending approval) ----------
  private prunePending() {
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expiresAt < now) this.pending.delete(id);
  }

  validateAuthorizeParams(params: {
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    code_challenge?: string;
    code_challenge_method?: string;
  }): void {
    if (!this.enabled) throw new OAuthError("server_error", 503, "OAuth dinonaktifkan (DEVBRIDGE_OAUTH_DISABLED).");
    if (params.response_type !== "code") throw new OAuthError("unsupported_response_type", 400, "response_type harus 'code'.");
    const clientId = params.client_id ?? "";
    if (!this.findClient(clientId)) throw new OAuthError("invalid_client", 400, "client_id tidak dikenal. Daftarkan via /oauth/register atau gunakan client statis.");
    const redirectUri = params.redirect_uri ?? "";
    if (!redirectUri || !this.isAllowedRedirect(clientId, redirectUri)) {
      throw new OAuthError("invalid_redirect_uri", 400, "redirect_uri tidak diizinkan untuk client ini.");
    }
    if (params.code_challenge_method && params.code_challenge_method !== "S256") {
      throw new OAuthError("invalid_request", 400, "code_challenge_method harus S256.");
    }
    if (!params.code_challenge) {
      throw new OAuthError("invalid_request", 400, "PKCE wajib: code_challenge (S256) tidak boleh kosong.");
    }
  }

  createAuthorizeRequest(params: {
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    state?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    scope?: string;
  }): PendingAuth {
    this.validateAuthorizeParams(params);
    const clientId = params.client_id!;
    const redirectUri = params.redirect_uri!;
    this.prunePending();
    const p: PendingAuth = {
      id: randomUUID(),
      clientId,
      redirectUri,
      state: params.state,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: params.code_challenge_method,
      scope: params.scope || "mcp",
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + PENDING_TTL_MS,
      status: "pending",
    };
    this.pending.set(p.id, p);
    return p;
  }

  getPending(id: string): PendingAuth | null {
    this.prunePending();
    return this.pending.get(id) ?? null;
  }

  listPending() {
    this.prunePending();
    return [...this.pending.values()]
      .filter((p) => p.status === "pending")
      .map((p) => ({ id: p.id, clientId: p.clientId, redirectUri: p.redirectUri, scope: p.scope, hasPkce: !!p.codeChallenge, createdAt: p.createdAt }));
  }

  /** Tolak semua permintaan authorize yang sedang menunggu (tombol Bersihkan di UI). */
  denyAllPending(): number {
    let n = 0;
    for (const p of this.pending.values()) {
      if (p.status === "pending") {
        p.status = "denied";
        n++;
      }
    }
    return n;
  }

  /** Cabut satu client dinamis: hapus client, semua token/code/pending miliknya, lalu persist. Client statis pemilik tidak dapat dicabut lewat jalur ini. */
  revokeClient(clientId: string): boolean {
    if (!clientId || clientId === this.staticClientId) return false;
    const c = this.clients.get(clientId);
    if (!c || c.source !== "dynamic") return false;
    this.clients.delete(clientId);
    for (const [h, r] of this.accessTokens) if (r.clientId === clientId) this.accessTokens.delete(h);
    for (const [h, r] of this.refreshTokens) if (r.clientId === clientId) this.refreshTokens.delete(h);
    for (const [code, r] of this.codes) if (r.clientId === clientId) this.codes.delete(code);
    for (const [id, p] of this.pending) if (p.clientId === clientId) this.pending.delete(id);
    this.persistClients();
    this.persistTokens();
    return true;
  }

  /** Hapus semua client dinamis beserta token-tokennya (tombol Bersihkan di UI). Client statis tidak disentuh. */
  clearDynamicClients(): number {
    const dynIds = [...this.clients.values()].filter((c) => c.source === "dynamic").map((c) => c.clientId);
    if (!dynIds.length) return 0;
    const dynSet = new Set(dynIds);
    for (const id of dynIds) this.clients.delete(id);
    for (const [h, r] of this.accessTokens) if (dynSet.has(r.clientId)) this.accessTokens.delete(h);
    for (const [h, r] of this.refreshTokens) if (dynSet.has(r.clientId)) this.refreshTokens.delete(h);
    this.persistClients();
    this.persistTokens();
    return dynIds.length;
  }

  private buildRedirect(p: PendingAuth, code: string): string {
    const u = new URL(p.redirectUri);
    u.searchParams.set("code", code);
    if (p.state !== undefined) u.searchParams.set("state", p.state);
    return u.toString();
  }

  /** Dipanggil UI lokal (pemilik mesin): approve -> code diterbitkan; deny -> pending gagal. */
  decidePending(id: string, approve: boolean): PendingAuth | null {
    const p = this.pending.get(id);
    if (!p || p.status !== "pending") return null;
    if (p.expiresAt < Date.now()) {
      this.pending.delete(id);
      return null;
    }
    if (!approve) {
      p.status = "denied";
      return p;
    }
    const code = rand(32);
    this.codes.set(code, {
      clientId: p.clientId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scope: p.scope,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    p.status = "approved";
    p.code = code;
    return p;
  }

  /** Untuk authorize dari localhost (tanpa tunnel): setujui langsung, PKCE/state tetap diteruskan. */
  approveImmediately(params: { clientId: string; redirectUri: string; state?: string; codeChallenge?: string; scope?: string }): string {
    const p: PendingAuth = {
      id: randomUUID(), clientId: params.clientId, redirectUri: params.redirectUri,
      state: params.state, codeChallenge: params.codeChallenge, scope: params.scope || "mcp",
      createdAt: new Date().toISOString(), expiresAt: Date.now() + PENDING_TTL_MS, status: "pending",
    };
    this.pending.set(p.id, p);
    const done = this.decidePending(p.id, true)!;
    return this.buildRedirect(done, done.code!);
  }

  redirectForApproved(p: PendingAuth): string | null {
    return p.status === "approved" && p.code ? this.buildRedirect(p, p.code) : null;
  }

  // ---------- token endpoint ----------
  private mintTokens(clientId: string, scope: string, withRefresh: boolean, existingRefresh?: string) {
    const access = rand(32);
    const now = new Date().toISOString();
    this.accessTokens.set(hash(access), { clientId, scope, expiresAt: Date.now() + ACCESS_TTL_MS, createdAt: now });
    let refresh = existingRefresh;
    if (withRefresh && !refresh) {
      refresh = rand(32);
      this.refreshTokens.set(hash(refresh), { clientId, scope, createdAt: now, expiresAt: Date.now() + REFRESH_TTL_MS });
    }
    this.persistTokens();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      scope,
      ...(refresh ? { refresh_token: refresh } : {}),
    };
  }

  private requireClient(clientId: string, secret: string) {
    if (!clientId || !this.verifyClient(clientId, secret)) {
      throw new OAuthError("invalid_client", 401, "Autentikasi client gagal (client_id/client_secret salah).");
    }
  }

  exchangeCode(args: { code: string; clientId: string; clientSecret: string; redirectUri?: string; codeVerifier?: string }) {
    if (!this.enabled) throw new OAuthError("server_error", 503, "OAuth dinonaktifkan.");
    this.requireClient(args.clientId, args.clientSecret);
    const rec = this.codes.get(args.code);
    if (!rec) throw new OAuthError("invalid_grant", 400, "code tidak ditemukan / sudah dipakai.");
    this.codes.delete(args.code); // single-use, juga saat validasi gagal
    if (rec.expiresAt < Date.now()) throw new OAuthError("invalid_grant", 400, "code kedaluwarsa.");
    if (rec.clientId !== args.clientId) throw new OAuthError("invalid_grant", 400, "code diterbitkan untuk client lain.");
    if (args.redirectUri && args.redirectUri !== rec.redirectUri) throw new OAuthError("invalid_grant", 400, "redirect_uri tidak cocok dengan yang diminta saat authorize.");
    if (rec.codeChallenge) {
      const verifier = args.codeVerifier ?? "";
      if (!verifier || verifier.length < 43 || verifier.length > 128) throw new OAuthError("invalid_grant", 400, "code_verifier wajib (43-128 karakter) untuk PKCE.");
      const computed = createHash("sha256").update(verifier).digest("base64url");
      const a = Buffer.from(computed);
      const b = Buffer.from(rec.codeChallenge);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new OAuthError("invalid_grant", 400, "PKCE code_verifier tidak cocok.");
    }
    return this.mintTokens(args.clientId, rec.scope, true);
  }

  refreshAccess(args: { refreshToken: string; clientId: string; clientSecret: string }) {
    if (!this.enabled) throw new OAuthError("server_error", 503, "OAuth dinonaktifkan.");
    this.requireClient(args.clientId, args.clientSecret);
    const rec = this.refreshTokens.get(hash(args.refreshToken));
    if (!rec || rec.clientId !== args.clientId) throw new OAuthError("invalid_grant", 400, "refresh_token tidak valid.");
    if (rec.expiresAt && rec.expiresAt < Date.now()) {
      this.refreshTokens.delete(hash(args.refreshToken));
      this.persistTokens();
      throw new OAuthError("invalid_grant", 400, "refresh_token kedaluwarsa — lakukan persetujuan ulang.");
    }
    // TIDAK BEROTASI: refresh token yang sama dikembalikan apa adanya (syarat Gemini).
    return this.mintTokens(args.clientId, rec.scope, true, args.refreshToken);
  }

  clientCredentials(args: { clientId: string; clientSecret: string; scope?: string }) {
    if (!this.enabled) throw new OAuthError("server_error", 503, "OAuth dinonaktifkan.");
    this.requireClient(args.clientId, args.clientSecret);
    // KRITIS: client dinamis hasil DCR (siapa pun di internet bisa mendaftar) TIDAK
    // BOLEH menukar client_credentials sendiri — itu bypass persetujuan pemilik.
    // Boleh hanya bila: client statis milik pemilik, ATAU client dinamis yang sudah
    // disetujui eksplisit pemilik di UI (mis. backend connector Claude yang memakai
    // client_credentials setelah pendaftaran awalnya disetujui manusia).
    const client = this.findClient(args.clientId);
    if (!client || !(client.source === "static" || client.approved === true)) {
      throw new OAuthError("unauthorized_client", 401, "grant_type client_credentials hanya untuk client statis atau client dinamis yang sudah disetujui pemilik di UI DevBridge.");
    }
    return this.mintTokens(args.clientId, args.scope || "mcp", false);
  }

  isAccessTokenValid(token: string): boolean {
    if (!this.enabled) return false;
    const rec = this.accessTokens.get(hash(token));
    if (!rec) return false;
    if (rec.expiresAt && rec.expiresAt < Date.now()) {
      this.accessTokens.delete(hash(token));
      this.persistTokens();
      return false;
    }
    return true;
  }

  /** Principal stabil untuk request MCP; hanya dipanggil setelah token lolos validasi. */
  agentIdentityForAccessToken(token: string): { id: string; label: string } | null {
    if (!this.isAccessTokenValid(token)) return null;
    const rec = this.accessTokens.get(hash(token));
    if (!rec) return null;
    const client = this.findClient(rec.clientId);
    return { id: `oauth:${rec.clientId}`, label: client?.clientName || `OAuth client ${rec.clientId}` };
  }

  revoke(token: string) {
    if (this.accessTokens.delete(hash(token))) this.persistTokens();
    if (this.refreshTokens.delete(hash(token))) this.persistTokens();
  }
}

export function loadOrCreateOAuthSecretSync(): string {
  // Secret client statis dipersistenkan di config global yang sama dengan token MCP.
  const dir = globalConfigDir();
  const file = path.join(dir, "config.json");
  try {
    const cur = JSON.parse(readFileSync(file, "utf8"));
    if (typeof cur.oauthClientSecret === "string" && cur.oauthClientSecret.length >= 16) return cur.oauthClientSecret;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return rand(32);
  }
  const secret = rand(32);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let cur: Record<string, unknown> = {};
    try {
      cur = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return secret;
    }
    atomicWriteJsonSync(file, { ...cur, oauthClientSecret: secret });
  } catch {
    /* fallback: secret ephemeral sesi ini */
  }
  return secret;
}
