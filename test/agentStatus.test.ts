import { cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentStatusService } from "../src/server/core/agentStatus.js";
import { deriveActivityLabel } from "../src/server/mcp/buildServer.js";
import { EventBus } from "../src/server/util/eventBus.js";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";

describe("deriveActivityLabel (server yang melapor, bukan agent)", () => {
  it("memetakan tool call ke label manusiawi berbahasa Indonesia", () => {
    expect(deriveActivityLabel("read_file", { path: "src/index.ts" }).label).toBe("Membaca src/index.ts");
    expect(deriveActivityLabel("str_replace", { path: "src/index.ts" }).label).toBe("Mengedit src/index.ts");
    expect(deriveActivityLabel("write_file", { path: "src/baru.ts" }).label).toBe("Menulis src/baru.ts");
    expect(deriveActivityLabel("write_binary_file", { path: "assets/cover.jpg" }).label).toBe("Menyimpan aset assets/cover.jpg");
    expect(deriveActivityLabel("delete_path", { path: "src/lama.ts" }).label).toContain("Menghapus src/lama.ts");
    expect(deriveActivityLabel("move_path", { from: "a.ts", to: "b.ts" }).label).toBe("Memindahkan a.ts → b.ts");
    expect(deriveActivityLabel("search", { query: "greet" }).label).toBe('Mencari "greet"');
  });

  it("run_task membedakan render/build vs test/typecheck", () => {
    expect(deriveActivityLabel("run_task", { task: "render" }).label).toContain("Merender");
    expect(deriveActivityLabel("run_task", { task: "build" }).label).toContain("Merender");
    expect(deriveActivityLabel("run_task", { task: "typecheck" }).label).toContain("Menguji");
    expect(deriveActivityLabel("run_task", { task: "test" }).label).toContain("Menguji");
  });

  it("tool polling/chunk tidak membanjiri riwayat", () => {
    expect(deriveActivityLabel("get_task_output", { job_id: "x" }).history).toBe(false);
    expect(deriveActivityLabel("append_binary_chunk", { upload_id: "x" }).history).toBe(false);
    expect(deriveActivityLabel("str_replace", { path: "a.ts" }).history).toBe(true);
  });
});

describe("AgentStatusService", () => {
  it("context eksplisit tetap ada saat activity berubah; label kosong membersihkan", () => {
    const svc = new AgentStatusService(new EventBus());
    svc.setContext("fitur login", "creating", "mcp");
    svc.setActivity("Mengedit src/auth.ts", "str_replace", "mcp");
    const s1 = svc.snapshot();
    expect(s1.context?.label).toBe("fitur login");
    expect(s1.context?.phase).toBe("creating");
    expect(s1.activity?.label).toBe("Mengedit src/auth.ts");
    expect(s1.history.some((h) => h.label.includes("Membuat: fitur login"))).toBe(true);
    expect(s1.history.some((h) => h.label.includes("Mengedit src/auth.ts"))).toBe(true);
    svc.setContext("", "done", "mcp");
    expect(svc.snapshot().context).toBeNull();
  });

  it("emit event agent.status ke bus (SSE UI)", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe((e) => { if (e.type === "agent.status") seen.push(e.status.activity?.label ?? ""); });
    const svc = new AgentStatusService(bus);
    svc.setActivity("Membaca src/index.ts", "read_file", "mcp");
    expect(seen).toContain("Membaca src/index.ts");
  });
});

// --- E2E: tool call MCP nyata -> /api/agent-status yang dibaca panel Tasks UI ---
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSrc = path.join(here, "fixtures", "ts-sample");
let started: StartedDevBridge;
let base = "";
let token = "";

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  return JSON.parse(j.result.content[0].text);
}

beforeAll(async () => {
  const fakeHome = path.join(tmpdir(), `devbridge-status-home-${Date.now()}`);
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  const workRoot = path.join(tmpdir(), `devbridge-status-e2e-${Date.now()}`);
  await mkdir(workRoot, { recursive: true });
  await cp(fixtureSrc, workRoot, { recursive: true });
  started = await startDevBridge({ root: workRoot, port: 0, tunnel: "off", withWatcher: false });
  started.ctx.config.mcpToolMode = "full";
  started.ctx.executionMode = "autonomous-safe";
  started.ctx.config.securityProfile = "safe";
  started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));
  base = `http://127.0.0.1:${started.port}`;
  token = started.ctx.token;
});

afterAll(async () => {
  await started?.close();
});

describe("status agent end-to-end (MCP -> REST yang dibaca UI)", () => {
  it("set_agent_status + edit file tercermin di /api/agent-status", async () => {
    const st = await callTool("set_agent_status", { label: "fitur sambutan", phase: "creating", detail: "tambah file greet.ts" });
    expect(st.context.label).toBe("fitur sambutan");

    await callTool("write_file", { path: "src/greet.ts", content: "export const halo = 1;\n" });
    const read = await callTool("read_file", { path: "src/greet.ts" });
    await callTool("str_replace", { path: "src/greet.ts", old_str: "halo = 1", new_str: "halo = 2", expected_version: read.version });

    const snap = await (await fetch(`${base}/api/agent-status`, { headers: { "x-devbridge-key": started.launchKey } })).json();
    expect(snap.context.label).toBe("fitur sambutan"); // konteks fitur tetap tampil…
    expect(snap.activity.label).toBe("Mengedit src/greet.ts"); // …di atas aktivitas terakhir
    const labels = snap.history.map((h: any) => h.label);
    expect(labels).toContain("Membuat: fitur sambutan");
    expect(labels).toContain("Menulis src/greet.ts");
    expect(labels).toContain("Mengedit src/greet.ts");
  });

  it("tools/list memuat set_agent_status dan UI punya bar status", async () => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const names = ((await r.json()).result.tools as any[]).map((t) => t.name);
    expect(names).toContain("set_agent_status");

    const ui = await (await fetch(`${base}/`)).text();
    expect(ui).toContain('id="agentDot"');
    expect(ui).toContain('id="agentContext"');
    expect(ui).toContain('id="agentActivity"');
    expect(ui).toContain("/api/agent-status");
    // Panel Perubahan + diff viewer (pengganti pohon folder)
    expect(ui).toContain('id="changesList"');
    expect(ui).toContain('id="diffPane"');
    expect(ui).toContain('id="tabDiff"');
    expect(ui).toContain("/api/changes");
  });
});
