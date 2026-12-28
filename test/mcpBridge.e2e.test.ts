import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostMcpSourceDef } from "../src/server/core/mcpDiscovery.js";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

function parseToolPayload(rpcJson: any): any {
  const txt = rpcJson?.result?.content?.[0]?.text ?? "{}";
  return JSON.parse(txt);
}

describe("MCP Hub E2E (isolasi project, trust gate, full & compact, REST API)", () => {
  let tmp: string;
  let projA: string;
  let projB: string;
  let globalFile: string;
  let trustFile: string;
  let vaultFile: string;
  let remoteServer: Server;
  let remoteUrl: string;
  let appA: StartedDevBridge | null = null;
  let appB: StartedDevBridge | null = null;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "devbridge-mcphub-e2e-"));
    projA = path.join(tmp, "proj-a");
    projB = path.join(tmp, "proj-b");
    globalFile = path.join(tmp, "global-mcp.json");
    trustFile = path.join(tmp, "mcp-trust.json");
    vaultFile = path.join(tmp, "vault.json");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });

    remoteServer = createServer(async (req, res) => {
      const remote = new McpServer({ name: "hub-remote", version: "1.0.0" });
      remote.registerTool("hello_remote", {
        description: "Sapa dari server remote",
        inputSchema: { name: z.string() },
        annotations: { readOnlyHint: true },
      }, async ({ name }) => ({ content: [{ type: "text", text: `hi ${name}` }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void remote.close(); });
      await remote.connect(transport);
      let body = "";
      for await (const c of req) body += c;
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    });
    await new Promise<void>((r) => remoteServer.listen(0, "127.0.0.1", r));
    remoteUrl = `http://127.0.0.1:${(remoteServer.address() as { port: number }).port}/mcp`;
  });

  afterEach(async () => {
    if (appA) { await appA.close(); appA = null; }
    if (appB) { await appB.close(); appB = null; }
    await new Promise<void>((r) => remoteServer.close(() => r()));
    await rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  async function mcpRpc(srv: StartedDevBridge, method: string, params: Record<string, unknown> = {}) {
    const r = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${srv.ctx.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await r.text();
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice(6) : text);
  }

  async function uiFetch(srv: StartedDevBridge, urlPath: string, init: RequestInit = {}) {
    return fetch(`http://127.0.0.1:${srv.port}${urlPath}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        cookie: `devbridge_session=${srv.launchKey}`,
        ...(init.headers ?? {}),
      },
    });
  }

  it("full mode: server project wajib trust, setelah disetujui bisa discover/describe/invoke; project B terisolasi", async () => {
    await writeFile(
      path.join(projA, "devbridge.config.json"),
      JSON.stringify({
        mcpToolMode: "full",
        mcpServers: {
          projonly: { transport: "http", url: remoteUrl, headers: { "X-Secret-Key": "plain-never-leak" }, readOnlyPolicy: "allow" },
        },
      }),
      "utf8",
    );
    await writeFile(path.join(projB, "devbridge.config.json"), JSON.stringify({ mcpToolMode: "full" }), "utf8");
    appA = await startDevBridge({
      root: projA, port: 0, tunnel: "off", withWatcher: false,
      mcpGlobalFile: globalFile, mcpTrustFile: trustFile, vaultFile,
    });

    // REST API tanpa launch key ditolak
    const unauth = await fetch(`http://127.0.0.1:${appA.port}/api/mcp/servers`);
    expect(unauth.status).toBe(401);

    // Header sensitif polos dimasking di REST API
    const listRes = await uiFetch(appA, "/api/mcp/servers");
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(JSON.stringify(listJson)).not.toContain("plain-never-leak");
    expect(listJson.servers[0]).toMatchObject({ name: "projonly", scope: "project", trusted: false, status: "untrusted" });

    // Sebelum di-trust, discover_tools mengembalikan error untrusted
    const before = parseToolPayload(await mcpRpc(appA, "tools/call", { name: "discover_tools", arguments: { server: "projonly" } }));
    expect(before.errors?.[0]?.error).toMatch(/belum disetujui/);

    // Pemilik menyetujui lewat UI API
    const trustRes = await uiFetch(appA, "/api/mcp/servers/projonly/trust", {
      method: "POST",
      body: JSON.stringify({ approve: true }),
    });
    expect(trustRes.status).toBe(200);

    // Tambah server global juga lewat UI API
    const addGlobal = await uiFetch(appA, "/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify({ name: "shared", scope: "global", def: { transport: "http", url: remoteUrl } }),
    });
    expect(addGlobal.status).toBe(200);

    const disc = parseToolPayload(await mcpRpc(appA, "tools/call", { name: "discover_tools", arguments: { server: "projonly" } }));
    expect(disc.tools.map((t: any) => t.name)).toContain("ext__projonly__hello_remote");

    const desc = parseToolPayload(await mcpRpc(appA, "tools/call", { name: "describe_tool", arguments: { name: "ext__projonly__hello_remote" } }));
    expect(desc.readOnlyHint).toBe(true);

    const invoked = parseToolPayload(await mcpRpc(appA, "tools/call", {
      name: "invoke_tool",
      arguments: { name: "ext__projonly__hello_remote", arguments: { name: "DevBridge" } },
    }));
    expect(invoked.ok).toBe(true);
    expect(invoked.result.content[0].text).toBe("hi DevBridge");

    // Project B: hanya melihat 'shared' (global), TIDAK melihat 'projonly'
    appB = await startDevBridge({
      root: projB, port: 0, tunnel: "off", withWatcher: false,
      mcpGlobalFile: globalFile, mcpTrustFile: trustFile, vaultFile,
    });
    const serversB = parseToolPayload(await mcpRpc(appB, "tools/call", { name: "list_mcp_servers", arguments: {} }));
    expect(serversB.servers.map((s: any) => s.name)).toEqual(["shared"]);
  });

  it("compact mode tetap expose 4 tool, dan import .mcp.json default nonaktif", async () => {
    await writeFile(path.join(projA, "devbridge.config.json"), JSON.stringify({ mcpToolMode: "compact" }), "utf8");
    await writeFile(path.join(projA, ".mcp.json"), JSON.stringify({ mcpServers: { fromFile: { type: "http", url: remoteUrl } } }), "utf8");
    appA = await startDevBridge({
      root: projA, port: 0, tunnel: "off", withWatcher: false,
      mcpGlobalFile: globalFile, mcpTrustFile: trustFile, vaultFile,
    });

    const metrics = parseToolPayload(await mcpRpc(appA, "tools/call", { name: "get_optimization_metrics", arguments: {} }));
    expect(metrics.schema.exposedToolCount).toBe(4);

    // Import opt-in -> masuk sebagai disabled & untrusted
    const imp = await uiFetch(appA, "/api/mcp/import/apply", {
      method: "POST",
      body: JSON.stringify({ names: ["fromFile"], scope: "project" }),
    });
    expect(imp.status).toBe(200);
    const impJson = await imp.json();
    expect(impJson.imported).toEqual(["fromFile"]);
    const s = impJson.servers.find((x: any) => x.name === "fromFile");
    expect(s).toMatchObject({ enabled: false, trusted: false, status: "disabled" });

    // Sanity UI: kartu MCP ada di public/index.html
    const html = await readFile(path.resolve("public/index.html"), "utf8");
    expect(html).toContain('id="mcpCard"');
    expect(html).toContain('id="mcpDlg"');
    expect(html).toContain('id="executionCard"');
    expect(html).toContain('/api/execution');
  });

  it("smart discovery -> import 1-klik (vault) -> connect -> invoke -> disconnect -> blokir agent", async () => {
    const hostClaude = path.join(tmp, "claude-host.json");
    const hostDesktop = path.join(tmp, "desktop-host.json");
    await writeFile(hostClaude, JSON.stringify({
      mcpServers: {
        extgw: {
          type: "http",
          url: remoteUrl,
          headers: { Authorization: "Bearer secret-e2e-token-987" },
        },
      },
    }), "utf8");
    await writeFile(hostDesktop, JSON.stringify({
      mcpServers: {
        extgw: { command: "node", args: ["fallback-stdio.js"] },
      },
    }), "utf8");
    const mcpHostSources: HostMcpSourceDef[] = [
      { id: "claude-code", label: "Claude Code", format: "json", resolvePath: () => hostClaude },
      { id: "claude-desktop", label: "Claude Desktop", format: "json", resolvePath: () => hostDesktop },
    ];

    appA = await startDevBridge({
      root: projA, port: 0, tunnel: "off", withWatcher: false,
      mcpGlobalFile: globalFile, mcpTrustFile: trustFile, vaultFile,
      mcpHostSources,
    });

    // Tanpa launch key ditolak (localOnly)
    const unauth = await fetch(`http://127.0.0.1:${appA.port}/api/mcp/discover`);
    expect(unauth.status).toBe(401);

    // Discover menampilkan 1 grup dedup (http default), tanpa membocorkan secret
    const discRes = await uiFetch(appA, "/api/mcp/discover");
    expect(discRes.status).toBe(200);
    const discJson = await discRes.json();
    expect(JSON.stringify(discJson)).not.toContain("secret-e2e-token-987");
    const cand = discJson.candidates.find((c: any) => c.name === "extgw");
    expect(cand).toMatchObject({ status: "new", defaultScope: "global", defaultVariantIndex: 0 });
    expect(cand.variants[0]).toMatchObject({ sourceId: "claude-code", transport: "http", secretFieldCount: 1 });
    expect(cand.variants[1]).toMatchObject({ sourceId: "claude-desktop", transport: "stdio" });

    // Tolak sourceId di luar allowlist
    const badSrc = await uiFetch(appA, "/api/mcp/import/host", {
      method: "POST",
      body: JSON.stringify({ sourceId: "../../etc/passwd", name: "extgw" }),
    });
    expect(badSrc.status).toBe(422);
    const badScope = await uiFetch(appA, "/api/mcp/import/host", {
      method: "POST",
      body: JSON.stringify({ sourceId: "claude-code", name: "extgw", scope: "invalid" }),
    });
    expect(badScope.status).toBe(422);

    // Import 1-klik -> enabled: false, secret pindah ke vault & tidak bocor di global mcp.json
    const impRes = await uiFetch(appA, "/api/mcp/import/host", {
      method: "POST",
      body: JSON.stringify({ sourceId: "claude-code", name: "extgw" }),
    });
    expect(impRes.status).toBe(200);
    const impJson = await impRes.json();
    expect(impJson.migratedKeys).toEqual(["MCP_EXTGW_AUTHORIZATION"]);
    expect(JSON.stringify(impJson)).not.toContain("secret-e2e-token-987");
    expect(impJson.servers.find((s: any) => s.name === "extgw")).toMatchObject({
      enabled: false,
      status: "disabled",
    });
    const savedGlobal = await readFile(globalFile, "utf8");
    expect(savedGlobal).not.toContain("secret-e2e-token-987");
    expect(savedGlobal).toContain("vault:MCP_EXTGW_AUTHORIZATION");

    // Re-scan sekarang mendeteksi sebagai "installed" (bukan false-positive "changed")
    const discAfter = await (await uiFetch(appA, "/api/mcp/discover")).json();
    expect(discAfter.candidates.find((c: any) => c.name === "extgw")?.status).toBe("installed");

    // Pemilik secara eksplisit mempercayai hint read-only server ini; hint remote sendiri bukan izin.
    const explicitPolicy = await uiFetch(appA, "/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify({
        name: "extgw",
        scope: "global",
        def: {
          transport: "http",
          url: remoteUrl,
          headers: { Authorization: "vault:MCP_EXTGW_AUTHORIZATION" },
          readOnlyPolicy: "allow",
        },
      }),
    });
    expect(explicitPolicy.status).toBe(200);

    // Connect -> otomatis enable & load tool
    const connRes = await uiFetch(appA, "/api/mcp/servers/extgw/connect", { method: "POST" });
    expect(connRes.status).toBe(200);
    const connJson = await connRes.json();
    expect(connJson.server).toMatchObject({ status: "connected", enabled: true, toolCount: 1 });

    // Agent bisa memanggil tool
    const invoked = parseToolPayload(await mcpRpc(appA, "tools/call", {
      name: "invoke_tool",
      arguments: { name: "ext__extgw__hello_remote", arguments: { name: "Hub" } },
    }));
    expect(invoked.ok).toBe(true);
    expect(invoked.result.content[0].text).toBe("hi Hub");

    // Disconnect -> status disconnected, panggilan agent ditolak sampai Connect lagi
    const disRes = await uiFetch(appA, "/api/mcp/servers/extgw/disconnect", { method: "POST" });
    expect(disRes.status).toBe(200);
    const disJson = await disRes.json();
    expect(disJson.server).toMatchObject({ status: "disconnected", toolCount: 0 });

    const blocked = await mcpRpc(appA, "tools/call", {
      name: "invoke_tool",
      arguments: { name: "ext__extgw__hello_remote", arguments: { name: "Hub" } },
    });
    expect(blocked?.result?.isError).toBe(true);
    expect(JSON.stringify(blocked)).toMatch(/diputus/);

    // Sanity UI: elemen discovery & tombol Connect/Disconnect ada
    const html = await readFile(path.resolve("public/index.html"), "utf8");
    expect(html).toContain('id="mcpScanBtn"');
    expect(html).toContain('id="mcpDiscoverList"');
    expect(html).toContain("/api/mcp/discover");
    expect(html).toContain("/api/mcp/import/host");
    expect(html).toContain("Disconnect");
    expect(html).toContain("Connect");
  });
});
