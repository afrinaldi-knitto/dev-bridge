import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const devbridgeRoot = path.resolve(here, "..");
const fixtureSrc = path.join(here, "fixtures", "ts-sample");

let started: StartedDevBridge;
let base = "";
let token = "";
let workRoot = "";

async function rpc(method: string, params: unknown, id = 1, useToken = true) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(useToken ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE fallback */ const m = text.match(/data: (.*)/); if (m) json = JSON.parse(m[1]!); }
  return { status: r.status, json };
}

async function rpcWithToken(authToken: string, method: string, params: unknown, id = 1) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { const m = text.match(/data: (.*)/); if (m) json = JSON.parse(m[1]!); }
  return { status: r.status, json };
}

function toolData(r: { json: any }): any {
  const result = r.json?.result;
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

async function rpcWithApproval(method: string, params: unknown, id = 1) {
  const pendingCall = rpc(method, params, id);
  let approvals = 0;
  for (let i = 0; i < 200; i++) {
    const pending = started.ctx.policy.listPending().find((item) => item.tool === "run_task");
    if (pending) {
      approvals++;
      started.ctx.policy.decide(pending.id, true);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const result = await pendingCall;
  expect(approvals).toBeGreaterThan(0);
  return result;
}

beforeAll(async () => {
  // Token disimpan di HOME pengguna; arahkan ke temp agar test tidak menyentuh konfigurasi asli.
  const fakeHome = path.join(tmpdir(), `devbridge-home-${Date.now()}`);
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;

  workRoot = path.join(tmpdir(), `devbridge-e2e-${Date.now()}`);
  await mkdir(workRoot, { recursive: true });
  await cp(fixtureSrc, workRoot, { recursive: true });
  // Task typecheck deterministik memakai typescript dari devbridge sendiri (tanpa network).
  const tscBin = path.join(devbridgeRoot, "node_modules", "typescript", "bin", "tsc");
  await writeFile(path.join(workRoot, "devbridge.config.json"), JSON.stringify({
    mcpToolMode: "full",
    tasks: {
      typecheck: { cmd: process.execPath, args: [tscBin, "--noEmit", "--pretty", "false", "-p", path.join(workRoot, "tsconfig.json")], timeoutMs: 120_000, parser: "tsc" },
    },
    policy: { run_task: "allow", run_command: "allow", run_shell: "allow", str_replace: "allow", read_file: "allow", delete_path: "deny", register_task: "allow", unregister_task: "allow", acquire_file_lock: "allow", release_file_lock: "allow", resolve_file_lock_conflict: "allow", handoff_workplan: "allow" },
  }), "utf8");

  started = await startDevBridge({ root: workRoot, port: 0, tunnel: "off", withWatcher: false });
  // Fixture ini menguji perilaku MCP pada mode autonomous, bukan fallback Restricted Operations.
  started.ctx.executionMode = "autonomous-safe";
  started.ctx.config.securityProfile = "safe";
  started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));
  base = `http://127.0.0.1:${started.port}`;
  token = started.ctx.token;
});

afterAll(async () => {
  await started?.close();
});

describe("MCP e2e", () => {
  it("401 tanpa token / token salah", async () => {
    expect((await rpc("tools/list", {}, 1, false)).status).toBe(401);
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer salah" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(r.status).toBe(401);
  });

  it("tools/list memuat tool inti", async () => {
    const r = await rpc("tools/list", {});
    const names = (r.json.result.tools as any[]).map((t) => t.name);
    for (const n of ["get_project_info", "get_project_context", "list_files", "read_file", "search", "str_replace", "write_file", "write_binary_file", "begin_binary_upload", "append_binary_chunk", "commit_binary_upload", "read_binary_file", "get_file_info", "register_task", "unregister_task", "run_task", "run_command", "run_shell", "get_task_output", "git_diff", "delete_path", "list_agents", "list_file_locks", "acquire_file_lock", "release_file_lock", "resolve_file_lock_conflict", "handoff_workplan", "list_ready_workplan_steps", "claim_next_workplan_step", "git_worktree_create", "git_worktree_list", "git_worktree_remove", "get_dependency_graph"]) {
      expect(names).toContain(n);
    }
  });

  it("memisahkan identitas OAuth client dan mencatat bearer statis sebagai shared", async () => {
    const staticAgents = toolData(await rpc("tools/call", { name: "list_agents", arguments: {} }));
    expect(staticAgents.some((agent: any) => agent.id === "static:shared")).toBe(true);

    const client = started.ctx.oauth.registerClient({ redirect_uris: ["https://multi-agent.example/callback"], scope: "mcp" });
    expect(started.ctx.oauth.approveClient(client.client_id)).toBe(true);
    const access = started.ctx.oauth.clientCredentials({ clientId: client.client_id, clientSecret: client.client_secret }).access_token;
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${access}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "list_agents", arguments: {} } }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    const agents = JSON.parse(body.result.content[0].text);
    expect(agents.some((agent: any) => agent.id === `oauth:${client.client_id}`)).toBe(true);
  });

  it("handoff lintas OAuth agent memindahkan assignment dan file lock lalu resume tanpa kehilangan task", async () => {
    const startedTask = toolData(await rpc("tools/call", {
      name: "begin_task",
      arguments: { label: "Multi-agent handoff e2e", goal: "Test assignment transfer", steps: ["Edit", "Review"], agent: "spoofed-agent", checkpoint: false },
    }));
    expect(startedTask.task_id).toBeTruthy();
    expect(startedTask.assignedAgent).toBe("static:shared");

    const acquired = toolData(await rpc("tools/call", {
      name: "acquire_file_lock",
      arguments: { path: "src/index.ts", task_id: startedTask.task_id, lease_seconds: 60 },
    }));
    expect(acquired.agentId).toBe("static:shared");

    const client = started.ctx.oauth.registerClient({ redirect_uris: ["https://handoff.example/callback"], scope: "mcp", client_name: "Gemini" });
    expect(started.ctx.oauth.approveClient(client.client_id)).toBe(true);
    const access = started.ctx.oauth.clientCredentials({ clientId: client.client_id, clientSecret: client.client_secret }).access_token;
    const targetId = `oauth:${client.client_id}`;
    await rpcWithToken(access, "tools/call", { name: "list_agents", arguments: {} });

    const handoff = toolData(await rpc("tools/call", {
      name: "handoff_workplan",
      arguments: { task_id: startedTask.task_id, to_agent: targetId, note: "Review dan lanjutkan test" },
    }));
    expect(handoff.assigned_agent).toBe(targetId);
    expect(handoff.transferred_file_locks).toBe(1);

    const resumed = toolData(await rpcWithToken(access, "tools/call", {
      name: "resume_task", arguments: { task_id: startedTask.task_id },
    }));
    expect(resumed.task_id).toBe(startedTask.task_id);

    const locks = toolData(await rpcWithToken(access, "tools/call", { name: "list_file_locks", arguments: {} }));
    expect(locks[0].agentId).toBe(targetId);

    // External watcher event must mark the lease conflicted and block its owner.
    const fileInfo = await started.ctx.files.getFileInfo("src/index.ts");
    started.ctx.bus.emitEvent({ type: "file.changed", path: "src/index.ts", version: fileInfo.sha256, source: "external" });
    // Guard must see the conflict synchronously, before the persistence promise settles.
    expect(() => started.ctx.fileLocks.assertWritable("src/index.ts", targetId)).toThrow(/berubah dari luar/);
    for (let i = 0; i < 20 && !started.ctx.fileLocks.list()[0]?.externalConflict; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(started.ctx.fileLocks.list()[0]?.externalConflict?.version).toBe(fileInfo.sha256);
    const resolved = toolData(await rpcWithToken(access, "tools/call", {
      name: "resolve_file_lock_conflict",
      arguments: { path: "src/index.ts", expected_version: fileInfo.sha256 },
    }));
    expect(resolved.resolved).toBe(true);

    const released = toolData(await rpcWithToken(access, "tools/call", {
      name: "release_file_lock", arguments: { path: "src/index.ts" },
    }));
    expect(released.released).toBe(true);

    const ended = toolData(await rpcWithToken(access, "tools/call", {
      name: "end_task", arguments: { task_id: startedTask.task_id, verify_level: "none" },
    }));
    expect(ended.task_id).toBe(startedTask.task_id);
  });

  it("compact discovery defers legacy schemas and dispatches through original validation/policy", async () => {
    const compactRoot = path.join(tmpdir(), `devbridge-compact-${Date.now()}`);
    await mkdir(compactRoot, { recursive: true });
    await cp(fixtureSrc, compactRoot, { recursive: true });
    await writeFile(path.join(compactRoot, "src", "long.ts"), "export const filler = 1;\n".repeat(100) + "export const lateSymbol = 2;", "utf8");
    await writeFile(path.join(compactRoot, "devbridge.config.json"), JSON.stringify({ mcpToolMode: "compact", policy: { delete_path: "deny" } }), "utf8");
    const compact = await startDevBridge({ root: compactRoot, port: 0, tunnel: "off", withWatcher: false });
    const previousBase = base;
    const previousToken = token;
    base = `http://127.0.0.1:${compact.port}`;
    token = compact.ctx.token;
    try {
      const listed = await rpc("tools/list", {});
      const names = (listed.json.result.tools as any[]).map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["discover_tools", "describe_tool", "invoke_tool", "get_optimization_metrics"]));
      expect(names).not.toContain("read_file");

      const discovered = toolData(await rpc("tools/call", { name: "discover_tools", arguments: { query: "read_file" } }));
      expect(discovered.tools.map((tool: any) => tool.name)).toContain("read_file");
      const described = toolData(await rpc("tools/call", { name: "describe_tool", arguments: { name: "read_file" } }));
      expect(described.inputSchema.properties.path).toBeDefined();

      const skillResponse = await rpc("tools/call", { name: "invoke_tool", arguments: { name: "get_skill", arguments: { name: "ponytail" } } });
      const skill = toolData(skillResponse);
      expect(skillResponse.json.result.structuredContent).toMatchObject({ name: "ponytail" });
      expect(skill.name).toBe("ponytail");
      expect(skill.content).toContain("senior developer");
      expect(skill.truncated).toBe(false);

      const invalid = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "read_file", arguments: {} } }));
      expect(invalid.error).toBe("INVALID_ARGS");
      const readResponse = await rpc("tools/call", { name: "invoke_tool", arguments: { name: "read_file", arguments: { path: "src/index.ts" } } });
      const read = toolData(readResponse);
      expect(readResponse.json.result.structuredContent.version).toMatch(/^[a-f0-9]{64}$/);
      expect(read.version).toMatch(/^[a-f0-9]{64}$/);
      const denied = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "read_file", arguments: { path: ".env" } } }));
      expect(denied.error).toBe("DENIED_PATH");
      expect(compact.ctx.policy.get("delete_path")).toBe("deny");
      await expect(compact.ctx.policy.check("delete_path", "direct policy regression")).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
      const policyDenied = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "delete_path", arguments: { path: "src/index.ts" } } }));
      expect(policyDenied.error).toBe("APPROVAL_DENIED");

      const chained = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "search_and_read", arguments: { query: "greet", max_total_chars: 1000 } } }));
      expect(chained.returnedSnippets).toBeGreaterThan(0);
      expect(chained.returnedChars).toBeLessThanOrEqual(1000);
      const ast = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "get_code_context", arguments: { path: "src/index.ts" } } }));
      expect(ast.language).toBe("typescript");
      expect(ast.declarations.length).toBeGreaterThan(0);
      const partialAst = toolData(await rpc("tools/call", { name: "invoke_tool", arguments: { name: "get_code_context", arguments: { path: "src/long.ts", symbol: "lateSymbol", max_input_chars: 1000 } } }));
      expect(partialAst.inputTruncated).toBe(true);
      expect(partialAst.symbolFound).toBeNull();

      const metrics = toolData(await rpc("tools/call", { name: "get_optimization_metrics", arguments: {} }));
      expect(metrics.mode).toBe("compact");
      expect(metrics.schema.deferredToolCount).toBeGreaterThan(40);
      expect(metrics.schema.exposedToolCount).toBe(4);
      expect(metrics.usage.calls).toBeGreaterThan(0);
      expect(metrics.caveats.join(" ")).toContain("bukan token usage");
    } finally {
      base = previousBase;
      token = previousToken;
      await compact.close();
    }
  });

  it("get_project_info + read_file + traversal ditolak", async () => {
    const info = toolData(await rpc("tools/call", { name: "get_project_info", arguments: {} }));
    expect(info.name).toBe("ts-sample");
    expect(info.tasks.map((t: any) => t.name)).toContain("typecheck");
    // Konteks utuh dalam satu panggilan: daftar file + ringkasan tsconfig ikut.
    expect(info.files).toContain("src/index.ts");
    expect(info.fileCount).toBeGreaterThanOrEqual(2);
    expect(info.tsconfig.compilerOptions.strict).toBe(true);
    expect(info.autoCheckpoint).toBe(false);

    const ctxText = (await rpc("tools/call", { name: "get_project_context", arguments: {} })).json.result.content[0].text;
    expect(ctxText).toContain("src/index.ts");
    expect(ctxText).toContain("typecheck");

    const list = toolData(await rpc("tools/call", { name: "list_files", arguments: {} }));
    expect(list.files).toContain("src/index.ts");
    expect(typeof list.files[0]).toBe("string");

    const read = toolData(await rpc("tools/call", { name: "read_file", arguments: { path: "src/index.ts" } }));
    expect(read.version).toMatch(/^[a-f0-9]{64}$/);

    const evil = await rpc("tools/call", { name: "read_file", arguments: { path: "../outside.txt" } });
    expect(toolData(evil).error).toBe("OUTSIDE_ROOT");

    const secret = await rpc("tools/call", { name: "read_file", arguments: { path: ".env" } });
    expect(toolData(secret).error).toBe("DENIED_PATH");
  });

  it("alurnya 'perbaiki tsc sampai hijau' bekerja pada fixture", async () => {
    const run1 = toolData(await rpcWithApproval("tools/call", { name: "run_task", arguments: { task: "typecheck", wait_seconds: 30 } }));
    expect(run1.exitCode).not.toBe(0);
    expect(run1.diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(run1.diagnostics[0].code).toMatch(/^TS\d+$/);

    const read = toolData(await rpc("tools/call", { name: "read_file", arguments: { path: "src/index.ts" } }));
    const fixed = await rpc("tools/call", {
      name: "str_replace",
      arguments: {
        path: "src/index.ts",
        old_str: 'export const answer: number = "empat puluh dua";',
        new_str: "export const answer: number = 42;",
        expected_version: read.version,
      },
    });
    expect(toolData(fixed).error).toBeUndefined();
    // Edit langsung: tanpa autoCheckpoint tidak ada folder backup yang dibuat.
    expect(toolData(fixed).checkpointId).toBeNull();
    const content: string = await readFile(path.join(workRoot, "src", "index.ts"), "utf8");
    expect(content).toContain("export const answer: number = 42;");

    const fixed2 = await rpc("tools/call", {
      name: "str_replace",
      arguments: { path: "src/index.ts", old_str: "export const message = greet(42);", new_str: 'export const message = greet("42");' },
    });
    expect(toolData(fixed2).error).toBeUndefined();

    // run_task sudah disetujui pemilik pada run1, jadi pemanggilan berikutnya tidak meminta approval ulang.
    const run2 = toolData(await rpc("tools/call", { name: "run_task", arguments: { task: "typecheck", wait_seconds: 30 } }));
    expect(started.ctx.policy.listPending()).toHaveLength(0);
    expect(run2.exitCode).toBe(0);
    expect(run2.diagnostics).toEqual([]);
  });

  it("aset biner dari chat masuk ke project: write_binary_file + upload chunked + read_binary_file", async () => {
    const { createHash } = await import("node:crypto");
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2048, 0x5a), Buffer.from([0xff, 0xd9])]);
    const w = toolData(await rpc("tools/call", { name: "write_binary_file", arguments: { path: "assets/foto.jpg", content_base64: jpg.toString("base64") } }));
    expect(w.error).toBeUndefined();
    expect(w.bytes).toBe(jpg.length);
    expect(w.sha256).toBe(createHash("sha256").update(jpg).digest("hex"));
    const onDisk = await readFile(path.join(workRoot, "assets", "foto.jpg"));
    expect(onDisk.equals(jpg)).toBe(true);

    const wav = Buffer.alloc(5000, 0x11);
    const sha = createHash("sha256").update(wav).digest("hex");
    const begin = toolData(await rpc("tools/call", { name: "begin_binary_upload", arguments: { path: "assets/voice.wav", total_bytes: wav.length, sha256: sha } }));
    expect(begin.upload_id).toBeTruthy();
    let idx = 0;
    for (const chunk of [wav.subarray(0, 3000), wav.subarray(3000)]) {
      const app = toolData(await rpc("tools/call", { name: "append_binary_chunk", arguments: { upload_id: begin.upload_id, content_base64: Buffer.from(chunk).toString("base64"), index: idx } }));
      expect(app.error).toBeUndefined();
      idx++;
    }
    const committed = toolData(await rpc("tools/call", { name: "commit_binary_upload", arguments: { upload_id: begin.upload_id } }));
    expect(committed.error).toBeUndefined();
    expect(committed.bytes).toBe(5000);
    expect((await readFile(path.join(workRoot, "assets", "voice.wav"))).equals(wav)).toBe(true);

    const info = toolData(await rpc("tools/call", { name: "get_file_info", arguments: { path: "assets/voice.wav" } }));
    expect(info.bytes).toBe(5000);
    expect(info.mime).toBe("audio/wav");

    const win = toolData(await rpc("tools/call", { name: "read_binary_file", arguments: { path: "assets/voice.wav", offset: 4000, max_bytes: 500 } }));
    expect(win.total_bytes).toBe(5000);
    expect(win.returned_bytes).toBe(500);
    expect(Buffer.from(win.content_base64, "base64").equals(wav.subarray(4000, 4500))).toBe(true);

    // traversal tetap ditolak untuk jalur biner
    const evil = toolData(await rpc("tools/call", { name: "write_binary_file", arguments: { path: "../jahat.jpg", content_base64: jpg.toString("base64") } }));
    expect(evil.error).toBe("OUTSIDE_ROOT");
  });

  it("agent mengelola tasknya sendiri: register_task -> run -> edit config langsung -> unregister (semua live, tanpa restart)", async () => {
    // 1. Agent mendaftarkan task sendiri lewat tool khusus.
    const reg = toolData(await rpc("tools/call", {
      name: "register_task",
      arguments: { name: "halo2", cmd: process.execPath, args: ["--version"], timeout_ms: 30000, description: "task uji dari agent" },
    }));
    expect(reg.error).toBeUndefined();
    expect(reg.tasks).toContain("halo2");
    expect(reg.tasks).toContain("typecheck"); // task lama tidak hilang

    const ran = toolData(await rpc("tools/call", { name: "run_task", arguments: { task: "halo2", wait_seconds: 10 } }));
    expect(ran.status).toBe("done");
    expect(ran.output).toMatch(/v\d+\.\d+\.\d+/);
    const evidence = toolData(await rpc("tools/call", { name: "get_activity_log", arguments: { limit: 100 } }));
    const runEvidence = evidence.entries.find((entry: any) => entry.tool === "run_task" && entry.argsSummary.includes("halo2"));
    expect(runEvidence).toMatchObject({ ok: true, executionStatus: "done", exitCode: 0 });
    expect(runEvidence.command).toContain("task:halo2");
    expect(runEvidence.command).toContain(process.execPath);
    expect(runEvidence.evidenceSummary).toContain("exitCode=0");
    expect(runEvidence.evidenceSummary).toContain(process.version);

    // Tertulis nyata di devbridge.config.json root project.
    const cfgPath = path.join(workRoot, "devbridge.config.json");
    const onDisk = JSON.parse(await readFile(cfgPath, "utf8"));
    expect(onDisk.tasks.halo2.cmd).toBe(process.execPath);
    expect(onDisk.tasks.typecheck).toBeTruthy();

    // 2. Agent TIDAK boleh menulis config langsung (F1); edit pemilik via filesystem langsung tetap live-reload.
    const cur = toolData(await rpc("tools/call", { name: "read_file", arguments: { path: "devbridge.config.json" } }));
    const cfg2 = JSON.parse(cur.content);
    cfg2.tasks.halo3 = { cmd: process.execPath, args: ["--version"], timeoutMs: 30000 };
    const wrote = toolData(await rpc("tools/call", { name: "write_file", arguments: { path: "devbridge.config.json", content: JSON.stringify(cfg2), expected_version: cur.version } }));
    expect(wrote.error).toBe("DENIED_PATH");
    await writeFile(cfgPath, JSON.stringify(cfg2), "utf8"); // edit pemilik (di luar jalur agent)
    let listed = toolData(await rpc("tools/call", { name: "list_tasks", arguments: {} }));
    expect(listed.tasks.map((t: any) => t.name)).toContain("halo3");

    // 3. Config rusak dari edit pemilik tidak mengosongkan allowlist (last-good dipertahankan).
    await writeFile(cfgPath, "{rusak", "utf8");
    listed = toolData(await rpc("tools/call", { name: "list_tasks", arguments: {} }));
    expect(listed.tasks.map((t: any) => t.name)).toContain("typecheck");
    expect(listed.tasks.map((t: any) => t.name)).toContain("halo2");

    // 4. Perbaiki config (tulis ulang valid) lalu unregister membersihkan.
    await writeFile(cfgPath, JSON.stringify(cfg2), "utf8");
    const un = toolData(await rpc("tools/call", { name: "unregister_task", arguments: { name: "halo2" } }));
    expect(un.removed).toBe(true);
    listed = toolData(await rpc("tools/call", { name: "list_tasks", arguments: {} }));
    const names = listed.tasks.map((t: any) => t.name);
    expect(names).not.toContain("halo2");
    expect(names).toContain("halo3");

    // 5. Definisi tidak valid ditolak tanpa merusak config.
    const bad = toolData(await rpc("tools/call", { name: "register_task", arguments: { name: "jahat", cmd: "python; rm -rf /" } }));
    expect(bad.error).toBe("TASK_NOT_ALLOWED");
  });

  it("panel Perubahan: /api/changes memuat file yang dibuat/diubah agent sesi ini + diff-nya", async () => {
    const res = await fetch(`${base}/api/changes`, { headers: { "x-devbridge-key": started.launchKey } });
    expect(res.status).toBe(200);
    const ch = await res.json();
    expect(ch.source).toBe("session"); // workRoot temp bukan repo git
    const all = [...ch.created, ...ch.modified, ...ch.deleted].map((e: any) => e.path);
    expect(all).toContain("src/index.ts"); // diubah alur perbaiki-tsc
    expect(all).toContain("assets/foto.jpg"); // dibuat sesi biner
    expect(ch.created.map((e: any) => e.path)).toContain("assets/foto.jpg");

    const dNew = await (await fetch(`${base}/api/changes/diff?path=${encodeURIComponent("assets/foto.jpg")}`, { headers: { "x-devbridge-key": started.launchKey } })).json();
    expect(dNew.binary).toBe(true); // jpg palsu dengan byte 0xFF... terdeteksi biner via mime

    const dMod = await (await fetch(`${base}/api/changes/diff?path=${encodeURIComponent("src/index.ts")}`, { headers: { "x-devbridge-key": started.launchKey } })).json();
    // Mode sesi tanpa backup checkpoint: unavailable jujur, bukan diff karangan.
    expect(dMod.unavailable).toBeTruthy();
  });

  it("eksekusi langsung tanpa allowlist: run_command & run_shell jalan sekarang juga", async () => {
    // `node --version` adalah pola aman (node -e kini masuk klasifikasi risky -> approval).
    const direct = toolData(await rpc("tools/call", { name: "run_command", arguments: { cmd: process.execPath, args: ["--version"], wait_seconds: 15 } }));
    expect(direct.error).toBeUndefined();
    expect(direct.status).toBe("done");
    expect(direct.output).toMatch(/v\d+\.\d+\.\d+/);

    const shell = toolData(await rpc("tools/call", { name: "run_shell", arguments: { command: "echo shell-langsung", wait_seconds: 15 } }));
    expect(shell.error).toBeUndefined();
    expect(shell.status).toBe("done");
    expect(shell.output.toLowerCase()).toContain("shell-langsung");

    // Konteks project memberi tahu agent untuk tidak bertanya nama task.
    const ctxText = (await rpc("tools/call", { name: "get_project_context", arguments: {} })).json.result.content[0].text;
    expect(ctxText).toContain("Eksekusi bebas");
    expect(ctxText).toContain("run_command");
  });

  it("delete_path dengan policy deny ditolak APPROVAL_DENIED", async () => {
    const r = await rpc("tools/call", { name: "delete_path", arguments: { path: "src/util.ts", recursive: true } });
    expect(toolData(r).error).toBe("APPROVAL_DENIED");
  });

  it("UI/API lokal tidak terekspos via header Cloudflare (simulasi tunnel)", async () => {
    const r = await fetch(`${base}/api/project`, { headers: { "cf-ray": "test-DFW", "cf-connecting-ip": "203.0.113.9" } });
    expect(r.status).toBe(404);
    const ui = await fetch(`${base}/`, { headers: { "cf-ray": "test-DFW" } });
    expect(ui.status).toBe(404);
  });

  it("secret-path /mcp/<token> juga berfungsi sebagai fallback header", async () => {
    const r = await fetch(`${base}/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    expect(r.status).toBe(200);
  });
});
