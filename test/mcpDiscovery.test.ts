import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  discoverHostMcpServers,
  migrateSecretsToVault,
  parseCodexMcpToml,
  readHostMcpEntryBySource,
  type HostMcpSourceDef,
} from "../src/server/core/mcpDiscovery.js";
import { VaultStore } from "../src/server/core/vault.js";
import { McpServerDefSchema } from "../src/server/config/schema.js";

describe("mcpDiscovery (smart detection, dedup, TOML, migrasi vault)", () => {
  let tmp: string;
  let vault: VaultStore;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "devbridge-mcpdisc-"));
    vault = new VaultStore(path.join(tmp, "vault.json"));
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  function makeSources(files: Partial<Record<HostMcpSourceDef["id"], string>>): HostMcpSourceDef[] {
    return (Object.entries(files) as [HostMcpSourceDef["id"], string][]).map(([id, file]) => ({
      id,
      label: id,
      format: id === "codex" ? "toml" : "json",
      resolvePath: () => file,
    }));
  }

  it("parseCodexMcpToml mem-parse section, env, http_headers, array multi-baris, dan inline table", () => {
    const toml = `
# komentar di atas
[model_providers.other]
url = "https://ignored.example"

[mcp_servers.alpha]
url = "http://127.0.0.1:9100/mcp"
http_headers = { Authorization = "Bearer tok-alpha-1" }

[mcp_servers."beta-cli"]
command = "node"
args = [
  "server.mjs", # arg pertama
  "--flag=x,y",
]

[mcp_servers."beta-cli".env]
API_KEY = "env-secret-beta"
MODE = "read"

[mcp_servers.gamma.http_headers]
X-Api-Key = 'literal-key-gamma'
[mcp_servers.gamma]
url = "https://gamma.example/mcp"
`;
    const parsed = parseCodexMcpToml(toml);
    expect(parsed.alpha).toMatchObject({
      url: "http://127.0.0.1:9100/mcp",
      http_headers: { Authorization: "Bearer tok-alpha-1" },
    });
    expect(parsed["beta-cli"]).toMatchObject({
      command: "node",
      args: ["server.mjs", "--flag=x,y"],
      env: { API_KEY: "env-secret-beta", MODE: "read" },
    });
    expect(parsed.gamma).toMatchObject({
      url: "https://gamma.example/mcp",
      http_headers: { "X-Api-Key": "literal-key-gamma" },
    });
  });

  it("mendeduplikasi entri identik, memprioritaskan http > sse > stdio, self-exclusion, dan masking secret", async () => {
    const fClaude = path.join(tmp, "claude.json");
    const fDesktop = path.join(tmp, "desktop.json");
    const fCursor = path.join(tmp, "cursor.json");
    const fGemini = path.join(tmp, "gemini.json");
    const fVscode = path.join(tmp, "vscode.json");
    const fCodex = path.join(tmp, "codex.toml");
    const fProj = path.join(tmp, ".mcp.json");

    await writeFile(fClaude, JSON.stringify({
      mcpServers: {
        gateway: { type: "streamable-http", url: "http://127.0.0.1:9091/mcp", headers: { Authorization: "Bearer super-secret-gw" } },
        selfloop: { type: "http", url: "http://localhost:7777/mcp/secret-path-token" },
        "bad__name": { command: "node" },
      },
    }));
    await writeFile(fDesktop, JSON.stringify({
      mcpServers: {
        gateway: { command: "node", args: ["gateway.js"] },
      },
    }));
    await writeFile(fCursor, JSON.stringify({
      mcpServers: {
        gateway: { type: "http", url: "http://127.0.0.1:9091/mcp", headers: { Authorization: "Bearer super-secret-gw" } },
        worker: { command: "node", args: ["worker.js"], env: { SERVICE_TOKEN: "worker-secret-xyz", LOG_LEVEL: "info" } },
      },
    }));
    await writeFile(fGemini, JSON.stringify({
      mcpServers: {
        gateway: { serverUrl: "http://127.0.0.1:9091/mcp", headers: { Authorization: "Bearer super-secret-gw" } },
        stream: { type: "sse", url: "https://sse.example/events" },
      },
    }));
    await writeFile(fVscode, JSON.stringify({
      servers: {
        stream: { type: "sse", url: "https://sse.example/events" },
      },
    }));
    await writeFile(fCodex, `
[mcp_servers.tunnel_self]
url = "https://abc.trycloudflare.com/mcp"

[mcp_servers.ext_toml]
command = "node"
args = ["toml.js"]
`);
    await writeFile(fProj, JSON.stringify({
      mcpServers: {
        projtool: { command: "node", args: ["proj.js"] },
      },
    }));

    const res = await discoverHostMcpServers({
      root: tmp,
      existingGlobal: {},
      existingProject: {},
      vault,
      selfUrls: ["http://127.0.0.1:7777/mcp", "https://abc.trycloudflare.com/mcp"],
      sources: makeSources({
        "claude-code": fClaude,
        "claude-desktop": fDesktop,
        cursor: fCursor,
        "gemini-config": fGemini,
        vscode: fVscode,
        codex: fCodex,
        project: fProj,
      }),
    });

    // Zero secret exposure
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("super-secret-gw");
    expect(serialized).not.toContain("worker-secret-xyz");
    expect(serialized).not.toContain("secret-path-token");

    // Self-exclusion & invalid names masuk skipped
    expect(res.candidates.map((c) => c.name)).not.toContain("selfloop");
    expect(res.candidates.map((c) => c.name)).not.toContain("tunnel_self");
    expect(res.candidates.map((c) => c.name)).not.toContain("bad__name");
    expect(res.skipped.map((s) => s.name)).toEqual(expect.arrayContaining(["selfloop", "tunnel_self", "bad__name"]));

    // Dedup & prioritas transport: http (3 sumber digabung) di index 0, stdio di index 1
    const gw = res.candidates.find((c) => c.name === "gateway")!;
    expect(gw.status).toBe("new");
    expect(gw.defaultScope).toBe("global");
    expect(gw.variants).toHaveLength(2);
    expect(gw.variants[0]!.transport).toBe("http");
    expect(gw.variants[0]!.sources).toEqual(["claude-code", "cursor", "gemini-config"]);
    expect(gw.variants[0]!.secretFieldCount).toBe(1);
    expect(gw.variants[1]!.transport).toBe("stdio");

    // VS Code format `servers` tergabung dengan Gemini SSE
    const stream = res.candidates.find((c) => c.name === "stream")!;
    expect(stream.variants).toHaveLength(1);
    expect(stream.variants[0]!.sources).toEqual(["gemini-config", "vscode"]);

    // Kandidat khusus .mcp.json default scope project
    const proj = res.candidates.find((c) => c.name === "projtool")!;
    expect(proj.defaultScope).toBe("project");
  });

  it("migrateSecretsToVault memindahkan secret ke VaultStore dan status installed vs changed akurat", async () => {
    const fClaude = path.join(tmp, "claude.json");
    await writeFile(fClaude, JSON.stringify({
      mcpServers: {
        "api-svc": {
          type: "http",
          url: "http://127.0.0.1:9200/mcp",
          headers: { Authorization: "Bearer my-rotated-token-1", "X-Env": "dev" },
        },
        "cli-svc": {
          command: "node",
          args: ["cli.js"],
          env: { MY_API_KEY: "key-123", DB_PASSWORD: "pw-456", PLAIN: "ok" },
        },
      },
    }));

    const sources = makeSources({ "claude-code": fClaude });
    const apiRaw = await readHostMcpEntryBySource({ root: tmp, sourceId: "claude-code", name: "api-svc", sources });
    const cliRaw = await readHostMcpEntryBySource({ root: tmp, sourceId: "claude-code", name: "cli-svc", sources });

    const apiMig = migrateSecretsToVault("api-svc", apiRaw, vault);
    expect(apiMig.migratedKeys).toEqual(["MCP_API_SVC_AUTHORIZATION"]);
    expect(apiMig.def.transport === "http" && apiMig.def.headers?.Authorization).toBe("Bearer vault:MCP_API_SVC_AUTHORIZATION");
    expect(apiMig.def.transport === "http" && apiMig.def.headers?.["X-Env"]).toBe("dev");
    expect(vault.get("MCP_API_SVC_AUTHORIZATION")).toBe("my-rotated-token-1");

    const cliMig = migrateSecretsToVault("cli-svc", cliRaw, vault);
    expect(cliMig.migratedKeys).toEqual(["MCP_CLI_SVC_MY_API_KEY", "MCP_CLI_SVC_DB_PASSWORD"]);
    expect(cliMig.def.transport === "stdio" && cliMig.def.env?.MY_API_KEY).toBe("vault:MCP_CLI_SVC_MY_API_KEY");
    expect(cliMig.def.transport === "stdio" && cliMig.def.env?.DB_PASSWORD).toBe("vault:MCP_CLI_SVC_DB_PASSWORD");
    expect(cliMig.def.transport === "stdio" && cliMig.def.env?.PLAIN).toBe("ok");

    // Migrasi ulang definisi yang sudah pakai vault: tidak boleh double-wrap
    const secondMig = migrateSecretsToVault("api-svc", apiMig.def, vault);
    expect(secondMig.migratedKeys).toEqual([]);

    // Status perbandingan dengan vault: harus "installed" (bukan false-positive "changed")
    const discSame = await discoverHostMcpServers({
      root: tmp,
      existingGlobal: {
        "api-svc": McpServerDefSchema.parse({ ...apiMig.def, enabled: false }),
        "cli-svc": McpServerDefSchema.parse({ ...cliMig.def, enabled: true }),
      },
      existingProject: {},
      vault,
      sources,
    });
    expect(discSame.candidates.find((c) => c.name === "api-svc")?.status).toBe("installed");
    expect(discSame.candidates.find((c) => c.name === "cli-svc")?.status).toBe("installed");

    // Saat token di config host berubah -> status harus menjadi "changed"
    await writeFile(fClaude, JSON.stringify({
      mcpServers: {
        "api-svc": {
          type: "http",
          url: "http://127.0.0.1:9200/mcp",
          headers: { Authorization: "Bearer my-rotated-token-2", "X-Env": "dev" },
        },
      },
    }));
    const discChanged = await discoverHostMcpServers({
      root: tmp,
      existingGlobal: { "api-svc": McpServerDefSchema.parse(apiMig.def) },
      existingProject: {},
      vault,
      sources,
    });
    expect(discChanged.candidates.find((c) => c.name === "api-svc")?.status).toBe("changed");
  });

  it("menyamarkan secret pada URL dan args discovery serta mencegah collision kunci vault", async () => {
    const sourceFile = path.join(tmp, "secrets.json");
    await writeFile(sourceFile, JSON.stringify({
      mcpServers: {
        "http-secret": {
          type: "http",
          url: "https://url-user:url-password@api.example/mcp?api_key=url-query-secret#url-fragment-secret",
        },
        "cli-secret": {
          command: "node",
          args: ["cli.js", "--api-key", "arg-secret-value", "-H", "Authorization: Bearer header-secret-value", "--token=inline-secret-value", "--secret", "-leading-secret-value"],
        },
      },
    }));
    const sources = makeSources({ "claude-code": sourceFile });
    const discovered = await discoverHostMcpServers({
      root: tmp,
      existingGlobal: {},
      existingProject: {},
      vault,
      sources,
    });
    const serialized = JSON.stringify(discovered);
    for (const secret of ["url-user", "url-password", "url-query-secret", "url-fragment-secret", "arg-secret-value", "header-secret-value", "inline-secret-value", "leading-secret-value"]) {
      expect(serialized).not.toContain(secret);
    }
    const httpTarget = discovered.candidates.find((c) => c.name === "http-secret")!.variants[0]!;
    expect(httpTarget.target).toContain("api.example");
    const cli = discovered.candidates.find((c) => c.name === "cli-secret")!.variants[0]!;
    expect(cli.def.args).toEqual(["cli.js", "--api-key", "••••••••", "-H", "Authorization: Bearer ••••••••", "--token=••••••••", "--secret", "••••••••"]);

    const firstDef = McpServerDefSchema.parse({
      transport: "stdio", command: "node", args: [], env: { API_KEY: "first-server-secret" },
    });
    const secondDef = McpServerDefSchema.parse({
      transport: "stdio", command: "node", args: [], env: { API_KEY: "second-server-secret" },
    });
    const first = migrateSecretsToVault("foo-bar", firstDef, vault);
    const second = migrateSecretsToVault("foo_bar", secondDef, vault);
    expect(first.migratedKeys[0]).not.toBe(second.migratedKeys[0]);
    expect(vault.get(first.migratedKeys[0]!)).toBe("first-server-secret");
    expect(vault.get(second.migratedKeys[0]!)).toBe("second-server-secret");
  });
});
