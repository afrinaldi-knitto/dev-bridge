import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpServerDefSchema, McpServerNameSchema } from "../src/server/config/schema.js";
import { FileService } from "../src/server/core/fileService.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";
import {
  McpRegistryStore,
  computeTrustHash,
  resolveVaultRecord,
  sanitizeMcpDefForView,
  scanProjectMcpJson,
} from "../src/server/core/mcpRegistry.js";
import { VaultStore } from "../src/server/core/vault.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { DEFAULT_LIMITS } from "../src/server/config/defaults.js";

describe("mcpRegistry & schema", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "devbridge-mcpreg-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("memvalidasi nama server dan menolak '__' serta skema URL non-http(s)", () => {
    expect(McpServerNameSchema.safeParse("api-gateway_1").success).toBe(true);
    expect(McpServerNameSchema.safeParse("bad__name").success).toBe(false);
    expect(McpServerNameSchema.safeParse("bad name").success).toBe(false);

    expect(McpServerDefSchema.safeParse({ transport: "http", url: "https://example.com/mcp" }).success).toBe(true);
    expect(McpServerDefSchema.safeParse({ transport: "sse", url: "http://127.0.0.1:9999/sse" }).success).toBe(true);
    expect(McpServerDefSchema.safeParse({ transport: "http", url: "file:///etc/passwd" }).success).toBe(false);
    expect(McpServerDefSchema.safeParse({ transport: "http", url: "javascript:alert(1)" }).success).toBe(false);
    expect(McpServerDefSchema.safeParse({ transport: "stdio", command: "node", args: ["srv.js"] }).success).toBe(true);
  });

  it("trustHash stabil terhadap urutan kunci tetapi gugur bila 1 field berubah", () => {
    const a = McpServerDefSchema.parse({
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer vault:TOK", "X-One": "1" },
    });
    const b = McpServerDefSchema.parse({
      headers: { "X-One": "1", Authorization: "Bearer vault:TOK" },
      url: "https://example.com/mcp",
      transport: "http",
    });
    const c = McpServerDefSchema.parse({
      transport: "http",
      url: "https://example.com/mcp2",
      headers: { Authorization: "Bearer vault:TOK", "X-One": "1" },
    });
    expect(computeTrustHash(a)).toBe(computeTrustHash(b));
    expect(computeTrustHash(a)).not.toBe(computeTrustHash(c));
  });

  it("mergeServers: global trusted, project wajib trustHash, override ditandai jelas", async () => {
    const reg = new McpRegistryStore({
      globalFile: path.join(tmp, "mcp.json"),
      trustFile: path.join(tmp, "mcp-trust.json"),
    });
    const globalHttp = McpServerDefSchema.parse({ transport: "http", url: "https://global.example/mcp" });
    const projOverride = McpServerDefSchema.parse({ transport: "http", url: "https://proj.example/mcp" });
    const projStdio = McpServerDefSchema.parse({ transport: "stdio", command: "node", args: ["a.js"] });
    await reg.setGlobalServer("shared", globalHttp);

    const before = reg.mergeServers("proj-1", { shared: projOverride, local: projStdio });
    expect(before.find((s) => s.name === "shared")).toMatchObject({ scope: "project", override: true, trusted: false });
    expect(before.find((s) => s.name === "local")).toMatchObject({ scope: "project", override: false, trusted: false });

    await reg.approveTrust("proj-1", "local", projStdio);
    const after = reg.mergeServers("proj-1", { shared: projOverride, local: projStdio });
    expect(after.find((s) => s.name === "local")?.trusted).toBe(true);
    // Project lain tidak mewarisi trust dari proj-1
    const other = reg.mergeServers("proj-2", { local: projStdio });
    expect(other.find((s) => s.name === "local")?.trusted).toBe(false);

    // Mengubah 1 argumen menggugurkan trust sebelumnya
    const mutated = McpServerDefSchema.parse({ transport: "stdio", command: "node", args: ["b.js"] });
    expect(reg.isTrusted("proj-1", "local", mutated)).toBe(false);
  });

  it("resolveVaultRecord mendukung nilai penuh dan template 'Bearer vault:NAMA'", () => {
    const vault = new VaultStore(path.join(tmp, "vault.json"));
    vault.set("MY_API_TOK", "super-secret-value-123");
    const headers = resolveVaultRecord(
      { Authorization: "Bearer vault:MY_API_TOK", "X-Key": "vault:MY_API_TOK", "X-Plain": "ok" },
      vault,
      "header",
    );
    expect(headers).toEqual({
      Authorization: "Bearer super-secret-value-123",
      "X-Key": "super-secret-value-123",
      "X-Plain": "ok",
    });
    expect(() => resolveVaultRecord({ Authorization: "Bearer vault:MISSING_KEY" }, vault, "header")).toThrow(/vault key/);
  });

  it("sanitizeMcpDefForView menyembunyikan nilai rahasia polos tetapi mempertahankan referensi vault:", () => {
    const def = McpServerDefSchema.parse({
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer raw-token", "X-Api-Key": "vault:MY_KEY", "X-Mode": "fast" },
    });
    const view = sanitizeMcpDefForView(def);
    if (view.transport !== "stdio") {
      expect(view.headers?.Authorization).toBe("••••••••");
      expect(view.headers?.["X-Api-Key"]).toBe("vault:MY_KEY");
      expect(view.headers?.["X-Mode"]).toBe("fast");
    }
  });

  it("scanProjectMcpJson menormalisasi format .mcp.json umum tanpa auto-enable", async () => {
    await writeFile(
      path.join(tmp, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          localTool: { command: "node", args: ["server.js"] },
          remoteHttp: { type: "http", url: "https://api.example.com/mcp" },
          legacySse: { type: "sse", url: "https://api.example.com/sse" },
          "invalid__name": { command: "node" },
        },
      }),
      "utf8",
    );
    const scan = await scanProjectMcpJson(tmp, { localTool: { transport: "stdio", command: "x" } }, {});
    expect(scan.found).toBe(true);
    expect(scan.candidates.map((c) => c.name).sort()).toEqual(["legacySse", "localTool", "remoteHttp"]);
    expect(scan.candidates.find((c) => c.name === "localTool")?.existsIn).toBe("global");
    expect(scan.skipped.map((s) => s.name)).toContain("invalid__name");
  });

  it("FileService memblokir penulisan agent ke .mcp.json dan devbridge.config.json", async () => {
    const bus = new EventBus();
    const files = new FileService(tmp, {
      limits: DEFAULT_LIMITS,
      denylist: [],
      checkpoints: new CheckpointStore(tmp),
      bus,
      autoCheckpoint: false,
    });
    await expect(files.write(".mcp.json", "{}", undefined, "agent")).rejects.toThrow(/dilarang untuk agent/);
    await expect(files.write("devbridge.config.json", "{}", undefined, "agent")).rejects.toThrow(/dilarang untuk agent/);
  });
});
