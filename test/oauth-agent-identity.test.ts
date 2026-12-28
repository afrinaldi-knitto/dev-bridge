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
});
