import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AiMetricsStore, analyticsToCsv, type AnalyticsReport } from "../src/server/core/analytics.js";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

const tmpRoots: string[] = [];
const running: StartedDevBridge[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterAll(async () => {
  for (const s of running) await s.close().catch(() => {});
  for (const r of tmpRoots) await rm(r, { recursive: true, force: true }).catch(() => {});
});

describe("AiMetricsStore & CSV export", () => {
  it("menyimpan metrik ke ai-metrics.jsonl dengan redaksi secret dan membaca balik lintas instance", async () => {
    const root = await makeTempDir("db-an-store-");
    const store = new AiMetricsStore(root, "proj1", "DemoProj");
    store.record({
      kind: "tool",
      tool: "read_file",
      agentId: "oauth:kimi-1",
      agentLabel: "Kimi #1",
      ok: true,
      durationMs: 42,
      inputBytes: 120,
      outputBytes: 1200,
      detail: "Authorization: Bearer sk-secret1234567890",
    });
    // Beri jeda singkat untuk append async best-effort
    await new Promise((r) => setTimeout(r, 120));
    const raw = await readFile(path.join(root, ".devbridge", "ai-metrics.jsonl"), "utf8");
    expect(raw).not.toContain("sk-secret1234567890");

    const store2 = new AiMetricsStore(root, "proj1", "DemoProj");
    const events = await store2.readEvents(null);
    expect(events).toHaveLength(1);
    expect(events[0]?.tool).toBe("read_file");
    expect(events[0]?.outputBytes).toBe(1200);
  });

  it("melakukan backfill dari activity.jsonl lama bila ai-metrics.jsonl belum ada", async () => {
    const root = await makeTempDir("db-an-backfill-");
    await mkdir(path.join(root, ".devbridge"), { recursive: true });
    const now = new Date().toISOString();
    await writeFile(
      path.join(root, ".devbridge", "activity.jsonl"),
      JSON.stringify({ ts: now, source: "mcp", agentId: "oauth:claude-1", tool: "search", argsSummary: '{"query":"hello"}', ok: true, durationMs: 25 }) + "\n",
      "utf8",
    );
    const store = new AiMetricsStore(root, "proj2", "LegacyProj");
    const events = await store.readEvents(null);
    expect(events.some((e) => e.kind === "tool" && e.tool === "search")).toBe(true);
  });

  it("analyticsToCsv menetralkan formula injection (=, +, -, @) dan meng-escape tanda koma/kutip", () => {
    const dummy: AnalyticsReport = {
      meta: { generatedAt: "2026-12-26T00:00:00Z", sessionStartedAt: "2026-12-26T00:00:00Z", scope: "project", range: "7d", agentId: null, projectCount: 1, projects: [{ id: "p1", name: "Proj" }], readOnly: true, disclaimer: "est" },
      overview: { totalCalls: 1, successCalls: 1, errorCalls: 0, successRate: 100, avgDurationMs: 10, p95DurationMs: 10, totalInputBytes: 40, totalOutputBytes: 400, estContextTokens: 110, activeAgents: 1, totalAgentsSeen: 1, workplansActive: 0, workplansCompleted: 0, workplansInterrupted: 0, approvalsPending: 0, approvalsApproved: 0, approvalsDenied: 0, approvalsTimeout: 0, verifyTotal: 0, verifyPassRate: 100, timeline: [] },
      agents: [{ agentId: "a1", alias: "=HYPERLINK(\"http://evil\")", baseName: "A", credentialType: "oauth", revoked: false, calls: 1, errors: 0, successRate: 100, avgDurationMs: 10, inputBytes: 40, outputBytes: 400, estContextTokens: 110, filesTouched: 0, workplansTotal: 0, workplansCompleted: 0, workplansInterrupted: 0, handoffCount: 0, approvalsApproved: 0, approvalsDenied: 0, approvalsTimeout: 0, projects: ["Proj, One"], lastSeenAt: "2026-12-26T00:00:00Z" }],
      tools: { summary: { distinctTools: 1, internalCalls: 1, externalCalls: 0, mcpToolMode: "compact", totalInputBytes: 40, totalOutputBytes: 400, estContextTokens: 110 }, byTool: [], topErrors: [] },
      workplans: { summary: { activeCount: 0, completedCount: 0, interruptedCount: 0, pausedCount: 0, abortedCount: 0, completionRate: 0, totalHandoffs: 0, avgHandoffs: 0, checkpointCount: 0, checkpointRestores: 0 }, freezeReasons: [], blockedSteps: [], recent: [] },
      quality: { verify: { total: 0, passed: 0, failed: 0, passRate: 100, byLevel: [] }, fileMutations: { write_file: 0, str_replace: 0, delete_path: 0, move_path: 0, write_binary_file: 0, totalMutations: 0, uniqueFilesTouched: 0 }, fileLocks: { activeCount: 0, conflictEvents: 0, activeLocks: [] }, recentDiagnostics: [] },
      security: { approvals: { requested: 0, approved: 0, denied: 0, timeout: 0, pendingNow: 0 }, riskBlocks: { approvalDeniedCalls: 0, deniedPathCalls: 0, outsideRootCalls: 0, killSwitchActivations: 0, killSwitchActive: false }, shellUsage: { run_shell: 0, run_command: 0, run_task: 0 }, externalMcp: { serversConfigured: 0, serversConnected: 0, externalCalls: 0, externalErrors: 0, byServer: [] }, recentEvents: [] },
    };
    const csv = analyticsToCsv(dummy);
    expect(csv).toContain("\"'=HYPERLINK(\"\"http://evil\"\")\"");
    expect(csv).toContain("\"wpDone=0/0;handoffs=0;files=0;projects=Proj, One\"");
  });
});

describe("e2e: AI Analytics page & read-only API + ekspor JSON/CSV", () => {
  it("mencatat panggilan MCP AI, melayani GET /api/analytics & ekspor JSON/CSV secara read-only dan terproteksi localOnly", async () => {
    const root = await makeTempDir("db-an-e2e-");
    await cp(path.join(process.cwd(), "test/fixtures/ts-sample"), root, { recursive: true });
    const srv = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false, launchKey: "analytics-test-key" });
    running.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    const mcpCall = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${srv.ctx.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return r.json() as Promise<any>;
    };

    // Jalankan beberapa aktivitas AI (baca sukses, baca .env ditolak, siklus workplan)
    await mcpCall("read_file", { path: "src/index.ts" });
    await mcpCall("read_file", { path: ".env" });
    const began = await mcpCall("begin_task", { label: "Uji Analytics", steps: ["Langkah 1"] });
    const taskId = JSON.parse(began.result.content[0].text).task_id;
    await mcpCall("end_task", { task_id: taskId, verify_level: "none" });

    // Proteksi localOnly + launch key
    expect((await fetch(`${base}/api/analytics`)).status).toBe(401);
    expect((await fetch(`${base}/api/analytics`, { headers: { "cf-ray": "cf-1" } })).status).toBe(404);
    expect((await fetch(`${base}/api/analytics/export?format=csv`)).status).toBe(401);

    // Strictly read-only: tidak ada endpoint mutasi
    expect((await fetch(`${base}/api/analytics`, { method: "POST", headers: { "x-devbridge-key": srv.launchKey }, body: "{}" })).status).toBe(404);
    expect((await fetch(`${base}/api/analytics`, { method: "DELETE", headers: { "x-devbridge-key": srv.launchKey } })).status).toBe(404);

    // GET /api/analytics
    const res = await fetch(`${base}/api/analytics?scope=project&range=7d`, { headers: { "x-devbridge-key": srv.launchKey } });
    expect(res.status).toBe(200);
    const report = (await res.json()) as AnalyticsReport;
    expect(report.meta.readOnly).toBe(true);
    expect(report.overview.totalCalls).toBeGreaterThanOrEqual(4);
    expect(report.overview.errorCalls).toBeGreaterThanOrEqual(1);
    expect(report.overview.totalOutputBytes).toBeGreaterThan(0);
    expect(report.overview.estContextTokens).toBeGreaterThan(0);
    expect(report.tools.byTool.some((t) => t.tool === "read_file" && t.calls >= 2)).toBe(true);
    expect(report.security.riskBlocks.deniedPathCalls).toBeGreaterThanOrEqual(1);
    expect(report.workplans.summary.completedCount).toBeGreaterThanOrEqual(1);

    // Ekspor JSON
    const expJson = await fetch(`${base}/api/analytics/export?format=json&scope=project&range=7d`, { headers: { "x-devbridge-key": srv.launchKey } });
    expect(expJson.status).toBe(200);
    expect(expJson.headers.get("content-type")).toContain("application/json");
    expect(expJson.headers.get("content-disposition")).toContain(".json");
    const parsedExport = JSON.parse(await expJson.text());
    expect(parsedExport.meta.readOnly).toBe(true);

    // Ekspor CSV
    const expCsv = await fetch(`${base}/api/analytics/export?format=csv&scope=project&range=7d`, { headers: { "x-devbridge-key": srv.launchKey } });
    expect(expCsv.status).toBe(200);
    expect(expCsv.headers.get("content-type")).toContain("text/csv");
    expect(expCsv.headers.get("content-disposition")).toContain(".csv");
    const csvText = await expCsv.text();
    expect(csvText).toContain("SECTION,KEY_OR_ID,NAME");
    expect(csvText).toContain("read_file");

    // UI memuat navigasi Analytics, 6 menu, Refresh, dan Ekspor JSON/CSV read-only
    const html = await (await fetch(`${base}/`)).text();
    for (const token of [
      'id="navWorkbench"', 'id="navAnalytics"', 'id="analyticsPage"',
      'id="anRefreshBtn"', 'id="anExportJsonBtn"', 'id="anExportCsvBtn"',
      'data-an-tab="overview"', 'data-an-tab="agents"', 'data-an-tab="tools"',
      'data-an-tab="workplans"', 'data-an-tab="quality"', 'data-an-tab="security"',
      'Read-only',
    ]) {
      expect(html).toContain(token);
    }
  });
});
