import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthService } from "../src/server/auth/oauth.js";

const origHome = process.env.HOME;
const origUserProfile = process.env.USERPROFILE;
let tempHome: string | null = null;

afterEach(() => {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = origUserProfile;
  if (tempHome) {
    rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
});

describe("OAuth MCP agent identity", () => {
  it("memetakan setiap OAuth client ke principal unik dan menolak token tidak valid", () => {
    tempHome = mkdtempSync(path.join(tmpdir(), "devbridge-oauth-id-"));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    const oauth = new OAuthService({ enabled: true, staticClientId: "owner", staticSecret: "owner-secret-value-long-enough" });
    const a = oauth.registerClient({ redirect_uris: ["https://claude.example/callback"], scope: "mcp", client_name: "Claude Desktop" });
    const b = oauth.registerClient({ redirect_uris: ["https://gemini.example/callback"], scope: "mcp", client_name: "Gemini CLI" });
    expect(oauth.approveClient(a.client_id)).toBe(true);
    expect(oauth.approveClient(b.client_id)).toBe(true);

    const tokenA = oauth.clientCredentials({ clientId: a.client_id, clientSecret: a.client_secret }).access_token;
    const tokenB = oauth.clientCredentials({ clientId: b.client_id, clientSecret: b.client_secret }).access_token;
    const identityA = oauth.agentIdentityForAccessToken(tokenA);
    const identityB = oauth.agentIdentityForAccessToken(tokenB);

    expect(identityA?.id).toBe(`oauth:${a.client_id}`);
    expect(identityA?.label).toBe("Claude Desktop");
    expect(identityB?.id).toBe(`oauth:${b.client_id}`);
    expect(identityB?.label).toBe("Gemini CLI");
    expect(identityA?.id).not.toBe(identityB?.id);
    expect(oauth.agentIdentityForAccessToken("not-a-token")).toBeNull();
  });

  it("prune tidak pernah menggeser client yang sudah disetujui atau memiliki token aktif meski ada >100 pendaftaran DCR baru", () => {
    tempHome = mkdtempSync(path.join(tmpdir(), "devbridge-oauth-prune-"));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    const oauth = new OAuthService({ enabled: true, staticClientId: "owner", staticSecret: "owner-secret-value-long-enough" });

    // 1. Client yang disetujui pemilik (alur client_credentials / backend connector).
    const approved = oauth.registerClient({ redirect_uris: ["https://claude.example/callback"], scope: "mcp", client_name: "Claude" });
    expect(oauth.approveClient(approved.client_id)).toBe(true);
    const approvedToken = oauth.clientCredentials({ clientId: approved.client_id, clientSecret: approved.client_secret }).access_token;

    // 2. Client dengan token aktif tanpa flag approved (alur OAuth browser authorization_code).
    const connected = oauth.registerClient({ redirect_uris: ["https://gemini.example/callback"], scope: "mcp", client_name: "Gemini" });
    const pending = oauth.createAuthorizeRequest({
      response_type: "code",
      client_id: connected.client_id,
      redirect_uri: "https://gemini.example/callback",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
    const approvedPending = oauth.decidePending(pending.id, true)!;
    const connectedToken = oauth.exchangeCode({
      code: approvedPending.code!,
      clientId: connected.client_id,
      clientSecret: connected.client_secret,
      redirectUri: "https://gemini.example/callback",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    }).access_token;

    // 3. Banjiri dengan 120 pendaftaran DCR baru yang belum disetujui.
    for (let i = 0; i < 120; i++) {
      oauth.registerClient({ redirect_uris: [`https://spam-${i}.example/cb`], scope: "mcp" });
    }
    oauth.prune();

    // Kedua client yang sudah terkoneksi & tokennya tetap utuh; client sementara dipangkas ke maks 100.
    expect(oauth.findClient(approved.client_id)).not.toBeNull();
    expect(oauth.isAccessTokenValid(approvedToken)).toBe(true);
    expect(oauth.findClient(connected.client_id)).not.toBeNull();
    expect(oauth.isAccessTokenValid(connectedToken)).toBe(true);
    const unapprovedLeft = oauth.listClients().filter((c) => c.source === "dynamic" && !c.approved && c.clientId !== connected.client_id);
    expect(unapprovedLeft.length).toBeLessThanOrEqual(100);
  });
});
