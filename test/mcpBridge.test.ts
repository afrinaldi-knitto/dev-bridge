import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpBridgeManager } from "../src/server/core/mcpBridge.js";
import { computeTrustHash, type ResolvedMcpServer } from "../src/server/core/mcpRegistry.js";
import { PolicyEngine } from "../src/server/core/policy.js";
import { VaultStore } from "../src/server/core/vault.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { McpServerDefSchema } from "../src/server/config/schema.js";

function sdkUrl(rel: string): string {
  return pathToFileURL(path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm", rel)).href;
}

describe("McpBridgeManager (stdio + http + policy + redaction)", () => {
  let tmp: string;
  let bus: EventBus;
  let vault: VaultStore;
  let httpServer: Server | null = null;
  let redirectServer: Server | null = null;
  let bridge: McpBridgeManager;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "devbridge-mcpbridge-"));
    bus = new EventBus();
    vault = new VaultStore(path.join(tmp, "vault.json"));
    bridge = new McpBridgeManager({ root: tmp, vault, bus });
  });

  afterEach(async () => {
    await bridge.closeAll(2000);
    await new Promise<void>((r) => (httpServer ? httpServer.close(() => r()) : r()));
    await new Promise<void>((r) => (redirectServer ? redirectServer.close(() => r()) : r()));
    httpServer = null;
    redirectServer = null;
    await rm(tmp, { recursive: true, force: true });
  });

  it("stdio: lazy connect, dedup paralel, vault env, cleanEnv, redaksi output/stderr, dan list_changed", async () => {
    const mockScript = path.join(tmp, "mock-stdio.mjs");
    await writeFile(
      mockScript,
      `
import { McpServer } from ${JSON.stringify(sdkUrl("server/mcp.js"))};
import { StdioServerTransport } from ${JSON.stringify(sdkUrl("server/stdio.js"))};
import { z } from ${JSON.stringify(pathToFileURL(path.resolve("node_modules/zod/index.js")).href)};

const server = new McpServer({ name: "mock-stdio", version: "1.0.0" });
server.registerTool("echo_env", {
  description: "Baca env dan uji redaksi",
  inputSchema: { msg: z.string() },
  annotations: { readOnlyHint: true },
}, async ({ msg }) => {
  console.error("stderr Bearer secret-stderr-token-123");
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        msg,
        hasVaultEnv: process.env.EXT_API_KEY === "vault-val-999",
        leakedHostToken: Boolean(process.env.DEVBRIDGE_TEST_HOST_SECRET_TOKEN),
        rawLeak: "Bearer abcdefghijklmnop",
      }),
    }],
  };
});

server.registerTool("add_dynamic_tool", {
  description: "Tambah tool baru dan kirim tools/list_changed",
  inputSchema: {},
  annotations: { readOnlyHint: false },
}, async () => {
  server.registerTool("dynamic_ping", {
    description: "Tool hasil list_changed",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => ({ content: [{ type: "text", text: "pong" }] }));
  server.sendToolListChanged();
  return { content: [{ type: "text", text: "added" }] };
});

await server.connect(new StdioServerTransport());
      `.trim(),
      "utf8",
    );

    process.env.DEVBRIDGE_TEST_HOST_SECRET_TOKEN = "should-not-leak";
    try {
      vault.set("STDIO_KEY", "vault-val-999");
      const def = McpServerDefSchema.parse({
        transport: "stdio",
        command: process.execPath,
        args: [mockScript],
        env: { EXT_API_KEY: "vault:STDIO_KEY" },
      });
      const spec: ResolvedMcpServer = {
        name: "localmock",
        scope: "project",
        override: false,
        trusted: true,
        enabled: true,
        trustHash: computeTrustHash(def),
        def,
      };
      await bridge.updateServers([spec]);

      // Dua discover paralel harus ter-dedup menjadi 1 koneksi
      const [d1, d2] = await Promise.all([
        bridge.discoverTools({ server: "localmock" }),
        bridge.discoverTools({ server: "localmock" }),
      ]);
      expect(d1.tools.map((t) => t.qualifiedName)).toContain("ext__localmock__echo_env");
      expect(d2.tools.length).toBe(d1.tools.length);

      const res = await bridge.callTool("localmock", "echo_env", { msg: "halo" });
      expect(res.ok).toBe(true);
      const rawText = (res.content as any).content[0].text;
      const parsed = JSON.parse(rawText);
      expect(parsed.hasVaultEnv).toBe(true);
      expect(parsed.leakedHostToken).toBe(false);
      expect(rawText).not.toContain("abcdefghijklmnop");
      expect(rawText).toContain("[REDACTED]");

      // Redaksi stderr
      await new Promise((r) => setTimeout(r, 80));
      const snap = bridge.listSnapshots().find((s) => s.name === "localmock")!;
      expect(snap.stderrTail).not.toContain("secret-stderr-token-123");

      // Guard dijalankan setelah koneksi siap dan tepat sebelum remote call dikirim.
      await expect(
        bridge.callTool("localmock", "add_dynamic_tool", {}, () => { throw new Error("security epoch changed"); }),
      ).rejects.toThrow("security epoch changed");

      // Invalidasi tools/list_changed
      await bridge.callTool("localmock", "add_dynamic_tool", {});
      await new Promise((r) => setTimeout(r, 120));
      const after = await bridge.discoverTools({ server: "localmock" });
      expect(after.tools.map((t) => t.qualifiedName)).toContain("ext__localmock__dynamic_ping");
    } finally {
      delete process.env.DEVBRIDGE_TEST_HOST_SECRET_TOKEN;
    }
  });

  it("http: mengirim header Authorization dari vault dan menolak redirect lintas origin", async () => {
    vault.set("HTTP_TOK", "remote-bearer-secret-42");
    const seenAuth: string[] = [];

    httpServer = createServer(async (req, res) => {
      seenAuth.push(String(req.headers.authorization ?? ""));
      if (req.headers.authorization !== "Bearer remote-bearer-secret-42") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const remote = new McpServer({ name: "mock-http", version: "1.0.0" });
      remote.registerTool("ping_remote", {
        description: "Ping remote MCP",
        inputSchema: { value: z.string() },
        annotations: { readOnlyHint: true },
      }, async ({ value }) => ({ content: [{ type: "text", text: `ok:${value}` }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void remote.close(); });
      await remote.connect(transport);
      let body = "";
      for await (const chunk of req) body += chunk;
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    });
    await new Promise<void>((r) => httpServer!.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as { port: number }).port;

    const def = McpServerDefSchema.parse({
      transport: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: "Bearer vault:HTTP_TOK" },
    });
    await bridge.updateServers([{
      name: "remotehttp",
      scope: "global",
      override: false,
      trusted: true,
      enabled: true,
      trustHash: computeTrustHash(def),
      def,
    }]);

    const discovered = await bridge.discoverTools({ server: "remotehttp" });
    expect(discovered.tools.map((t) => t.qualifiedName)).toEqual(["ext__remotehttp__ping_remote"]);
    const called = await bridge.callTool("remotehttp", "ping_remote", { value: "uji" });
    expect(called.ok).toBe(true);
    expect((called.content as any).content[0].text).toBe("ok:uji");
    expect(seenAuth.every((h) => h === "Bearer remote-bearer-secret-42")).toBe(true);

    // Uji penolakan redirect lintas origin (same-origin policy)
    redirectServer = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${port}/mcp` });
      res.end();
    });
    await new Promise<void>((r) => redirectServer!.listen(0, "127.0.0.1", r));
    const rPort = (redirectServer.address() as { port: number }).port;
    const redirDef = McpServerDefSchema.parse({
      transport: "http",
      url: `http://localhost:${rPort}/mcp`,
      headers: { Authorization: "Bearer vault:HTTP_TOK" },
    });
    await bridge.updateServers([{
      name: "redir",
      scope: "global",
      override: false,
      trusted: true,
      enabled: true,
      trustHash: computeTrustHash(redirDef),
      def: redirDef,
    }]);
    await expect(bridge.ensureConnected("redir")).rejects.toThrow(/Gagal menghubungkan|redirect/i);
  });

  it("policy: external readOnlyHint is advisory, default ask, and killSwitch blocks all external calls", async () => {
    const policy = new PolicyEngine({}, bus);
    // readOnlyHint dari server remote tidak cukup untuk auto-allow; default tetap ask.
    let requestedId = "";
    const unsub = bus.subscribe((e) => {
      if (e.type === "approval.requested") {
        requestedId = e.id;
        queueMicrotask(() => policy.decide(e.id, true));
      }
    });
    await expect(
      policy.checkExternalMcp({ server: "s", tool: "read_x", readOnlyHint: true, detail: "read", timeoutMs: 2000 }),
    ).resolves.toBeUndefined();
    expect(requestedId).toBeTruthy();

    // Tool yang dinyatakan read-only hanya auto-allow bila pemilik mengonfigurasikannya eksplisit.
    await expect(
      policy.checkExternalMcp({ server: "s", tool: "trusted_read", readOnlyHint: true, readOnlyPolicy: "allow", detail: "trusted read" }),
    ).resolves.toBeUndefined();

    // Mutasi juga default ask -> tunggu keputusan UI.
    requestedId = "";
    await expect(
      policy.checkExternalMcp({ server: "s", tool: "write_x", readOnlyHint: false, detail: "write", timeoutMs: 2000 }),
    ).resolves.toBeUndefined();
    expect(requestedId).toBeTruthy();
    unsub();

    // Kill switch memblokir semua panggilan eksternal; metadata read-only tidak dapat mengecualikannya.
    policy.setKillSwitch(true);
    await expect(
      policy.checkExternalMcp({ server: "s", tool: "read_x", readOnlyHint: true, readOnlyPolicy: "allow", detail: "read" }),
    ).rejects.toThrow(/Kill switch/);
    await expect(
      policy.checkExternalMcp({ server: "s", tool: "write_x", readOnlyHint: false, detail: "write" }),
    ).rejects.toThrow(/Kill switch/);
  });

  it("disconnect menutup transport, menahan auto-reconnect dari agent, dan connect menyambungkan ulang", async () => {
    const mockScript = path.join(tmp, "mock-disc.mjs");
    await writeFile(
      mockScript,
      `
import { McpServer } from ${JSON.stringify(sdkUrl("server/mcp.js"))};
import { StdioServerTransport } from ${JSON.stringify(sdkUrl("server/stdio.js"))};
const server = new McpServer({ name: "mock-disc", version: "1.0.0" });
server.registerTool("ping", {
  description: "Ping sederhana",
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => ({ content: [{ type: "text", text: "pong" }] }));
await server.connect(new StdioServerTransport());
      `.trim(),
      "utf8",
    );
    const def = McpServerDefSchema.parse({
      transport: "stdio",
      command: process.execPath,
      args: [mockScript],
    });
    await bridge.updateServers([{
      name: "manualsrv",
      scope: "global",
      override: false,
      trusted: true,
      enabled: true,
      trustHash: computeTrustHash(def),
      def,
    }]);

    const connected = await bridge.connect("manualsrv");
    expect(connected.status).toBe("connected");
    expect(connected.toolCount).toBe(1);

    const disconnected = await bridge.disconnect("manualsrv");
    expect(disconnected.status).toBe("disconnected");
    expect(disconnected.toolCount).toBe(0);

    // discoverTools() tanpa server harus melewati server yang sedang disconnected
    const allDisc = await bridge.discoverTools({});
    expect(allDisc.tools).toEqual([]);
    expect(allDisc.errors).toEqual([]);

    // Panggilan langsung ke server disconnected harus ditolak (tidak diam-diam reconnect)
    await expect(bridge.callTool("manualsrv", "ping", {})).rejects.toThrow(/diputus/);

    // Connect eksplisit menyambungkan ulang dan tool bisa dipanggil lagi
    const reconnected = await bridge.connect("manualsrv");
    expect(reconnected.status).toBe("connected");
    const res = await bridge.callTool("manualsrv", "ping", {});
    expect(res.ok).toBe(true);
    expect((res.content as any).content[0].text).toBe("pong");
  });

  it("mempertahankan manual disconnect setelah manager dibuat ulang", async () => {
    const def = McpServerDefSchema.parse({
      transport: "http",
      url: "http://127.0.0.1:9/mcp",
    });
    const spec: ResolvedMcpServer = {
      name: "persisted-disconnect",
      scope: "project",
      override: false,
      trusted: true,
      enabled: true,
      trustHash: computeTrustHash(def),
      def,
    };
    await bridge.updateServers([spec]);
    const disconnected = await bridge.disconnect(spec.name);
    expect(disconnected.status).toBe("disconnected");

    await bridge.closeAll(100);
    const restarted = new McpBridgeManager({ root: tmp, vault, bus });
    await restarted.updateServers([spec]);
    expect(restarted.listSnapshots().find((s) => s.name === spec.name)?.status).toBe("disconnected");
    await expect(restarted.discoverTools({})).resolves.toMatchObject({ tools: [], errors: [] });
    bridge = restarted;
  });

  it("fail-closed jika state manual disconnect rusak", async () => {
    await mkdir(path.join(tmp, ".devbridge"), { recursive: true });
    await writeFile(path.join(tmp, ".devbridge", "mcp-runtime.json"), "{broken", "utf8");
    expect(() => new McpBridgeManager({ root: tmp, vault, bus })).toThrow(/State manual disconnect MCP rusak/);
  });
});
