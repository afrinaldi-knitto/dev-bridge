import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";

const tmpRoots: string[] = [];
const running: StartedDevBridge[] = [];
const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;
let fakeHome = "";

beforeAll(async () => {
  // Isolasi ~/.devbridge agar client OAuth & config test tidak pernah mencemari atau menggeser client asli pemilik.
  fakeHome = await mkdtemp(path.join(tmpdir(), "db-wp-home-"));
  tmpRoots.push(fakeHome);
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
});

async function makeProject(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  await cp(path.join(process.cwd(), "test/fixtures/ts-sample"), dir, { recursive: true });
  return dir;
}

async function startServer(root: string) {
  const s = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
  // Workplan e2e menguji alur agent yang diotorisasi termasuk file lock & handoff langsung; set in-memory agar tidak menulis config owner.
  s.ctx.config.mcpToolMode = "full";
  s.ctx.executionMode = "autonomous-safe";
  s.ctx.config.securityProfile = "safe";
  s.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));
  running.push(s);
  const base = `http://127.0.0.1:${s.port}`;
  const rpc = async (method: string, params: unknown = {}, id = 1) => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${s.ctx.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return r.json() as Promise<any>;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc("tools/call", { name, arguments: args });
    const txt = res?.result?.content?.[0]?.text ?? "{}";
    let data: any = txt;
    try { data = JSON.parse(txt); } catch { /* teks polos (mis. get_project_context) */ }
    return { isError: !!res?.result?.isError, data };
  };
  return { s, base, rpc, tool };
}

afterAll(async () => {
  for (const s of running) await s.close().catch(() => {});
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  for (const r of tmpRoots) await rm(r, { recursive: true, force: true }).catch(() => {});
});

describe("e2e: workplan & handoff lintas model per-project", () => {
  it("Gemini berhenti di tengah -> server tutup -> restart -> Claude resume_task & selesaikan", async () => {
    const root = await makeProject("db-wp-e2e-");
    const first = await startServer(root);

    // 1. Model A (Gemini) mulai tugas dengan 3 langkah
    const begin = await first.tool("begin_task", {
      label: "Perbaiki modul util",
      goal: "Tambah helper format dan pastikan teruji",
      steps: ["Tambah helper", "Pakai di index.ts", "Verifikasi"],
      decisions: ["Pertahankan API lama"],
      agent: "gemini",
      checkpoint: true,
    });
    expect(begin.isError).toBe(false);
    expect(begin.data.task_id).toBeTruthy();
    expect(begin.data.steps).toHaveLength(3);
    expect(begin.data.checkpoint_id).toBeTruthy();

    // 2. Edit file lalu tandai Step 1 done -> milestone checkpoint otomatis dibuat
    const rf = await first.tool("read_file", { path: "src/util.ts" });
    await first.tool("write_file", {
      path: "src/util.ts",
      content: rf.data.content + "\nexport const ping = () => 'pong';\n",
      expected_version: rf.data.version,
    });
    const upd = await first.tool("update_workplan", {
      steps: [
        { id: "s1", status: "done", note: "Helper ping ditambahkan" },
        { id: "s2", status: "in_progress" },
      ],
      next_action: "Impor ping di src/index.ts",
      agent: "gemini",
    });
    expect(upd.isError).toBe(false);
    expect(upd.data.progress).toBe("1/3");
    expect(upd.data.milestoneCheckpointId).toBeTruthy();

    // 3. Simulasi model kena limit -> server shutdown membekukan workplan otomatis
    await first.s.close();

    // 4. Server start ulang -> Model B (Claude) masuk
    const second = await startServer(root);
    const ctxText = await second.tool("get_project_context", {});
    expect(ctxText.isError).toBe(false);
    expect(String(ctxText.data)).toContain("WORKPLAN AKTIF");
    expect(String(ctxText.data)).toContain("Perbaiki modul util");

    // 5. Anti-timpa: begin_task tanpa force_new mengembalikan conflict
    const conflict = await second.tool("begin_task", { label: "Tugas lain" });
    expect(conflict.data.conflict).toBe(true);
    expect(conflict.data.activeWorkplan.task_id).toBe(begin.data.task_id);

    // 6. resume_task mengembalikan handoff packet + fakta live
    const resumed = await second.tool("resume_task", { agent: "claude" });
    expect(resumed.isError).toBe(false);
    expect(resumed.data.handoffCount).toBe(1);
    expect(resumed.data.previousStatus).toBe("interrupted");
    expect(resumed.data.lastGreenMilestoneId).toBe(upd.data.milestoneCheckpointId);
    expect(resumed.data.packet).toContain("Helper ping ditambahkan");
    expect(resumed.data.packet).toContain("Impor ping di src/index.ts");
    expect(resumed.data.packet).toContain("Pertahankan API lama");

    // 7. Selesaikan workplan
    const end = await second.tool("end_task", { task_id: begin.data.task_id, verify_level: "none" });
    expect(end.isError).toBe(false);
    expect(end.data.touchedFiles).toContain("src/util.ts");

    const wpAfter = second.s.ctx.workplans.snapshot();
    expect(wpAfter.active).toBeNull();
    expect(wpAfter.history).toHaveLength(1);
    expect(wpAfter.history[0]?.status).toBe("completed");
  });

  it("isolasi penuh antara Project A dan Project B", async () => {
    const rootA = await makeProject("db-wp-iso-a-");
    const rootB = await makeProject("db-wp-iso-b-");
    await writeFile(path.join(rootA, "package.json"), JSON.stringify({ name: "proj-alpha" }), "utf8");
    await writeFile(path.join(rootB, "package.json"), JSON.stringify({ name: "proj-beta" }), "utf8");

    const srvA = await startServer(rootA);
    const beganA = await srvA.tool("begin_task", { label: "Workplan Alpha", steps: ["Alpha step 1"] });
    const srvB = await startServer(rootB);

    const ctxB = await srvB.tool("get_project_context", {});
    expect(String(ctxB.data)).not.toContain("Workplan Alpha");
    expect(String(ctxB.data)).toContain("proj-beta");

    // Mencoba resume task milik A dari server B ditolak
    const wrong = await srvB.tool("resume_task", { task_id: beganA.data.task_id });
    expect(wrong.isError).toBe(true);
  });

  it("REST /api/workplan hanya read-only, terproteksi launch key & tunnel, dan UI tidak punya tombol ubah workplan", async () => {
    const root = await makeProject("db-wp-ui-");
    const srv = await startServer(root);

    // Tanpa launch key -> 401
    const unauth = await fetch(`${srv.base}/api/workplan`);
    expect(unauth.status).toBe(401);

    // Lewat Cloudflare Tunnel -> 404
    const viaCf = await fetch(`${srv.base}/api/workplan`, { headers: { "cf-ray": "abc123" } });
    expect(viaCf.status).toBe(404);

    // Dengan launch key -> 200 read-only snapshot
    const ok = await fetch(`${srv.base}/api/workplan`, { headers: { "x-devbridge-key": srv.s.launchKey } });
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as any;
    expect(json.projectId).toBe(srv.s.ctx.projectId);
    expect(json.active).toBeNull();

    // Endpoint mutasi TIDAK ada (read-only)
    for (const p of ["/api/workplan/freeze", "/api/workplan/archive", "/api/workplan/steps/s1"]) {
      const r = await fetch(`${srv.base}${p}`, {
        method: "POST",
        headers: { "x-devbridge-key": srv.s.launchKey, "content-type": "application/json" },
        body: "{}",
      });
      expect(r.status).toBe(404);
    }

    // UI memuat kartu Workplan read-only di sidebar kanan tanpa kontrol ubah/freeze/archive
    const html = await (await fetch(`${srv.base}/`)).text();
    expect(html).toContain('id="workplanCard"');
    expect(html).toContain("Read-only — hanya diperbarui oleh agent.");
    expect(html).toContain("wpCopyHandoffBtn");
    expect(html).not.toContain("/api/workplan/freeze");
    expect(html).not.toContain("/api/workplan/archive");
  });

  it("edit tanpa begin_task membuat workplan otomatis yang bisa dilengkapi dan ditutup", async () => {
    const root = await makeProject("db-wp-auto-");
    const srv = await startServer(root);

    const wrote = await srv.tool("write_file", { path: "catatan.txt", content: "halo\n" });
    expect(wrote.isError).toBe(false);
    const taskId = wrote.data.workplan_otomatis.task_id;
    expect(srv.s.ctx.workplans.getActive()).toMatchObject({ id: taskId, auto: true, touchedFiles: ["catatan.txt"] });

    const upd = await srv.tool("update_workplan", { goal: "Tulis catatan", next_action: "Lengkapi isi" });
    expect(upd.isError).toBe(false);
    expect(srv.s.ctx.workplans.getActive()?.label).toBe("Tulis catatan");

    const ended = await srv.tool("end_task", { verify_level: "none" });
    expect(ended.isError).toBe(false);
    expect(srv.s.ctx.workplans.getActive()).toBeNull();
  });

  it("agent lain mengambil alih workplan tanpa persetujuan pemilik", async () => {
    const root = await makeProject("db-wp-takeover-");
    const srv = await startServer(root);
    srv.s.ctx.policy.setTrusted("resume_task", "allow");
    srv.s.ctx.policy.setTrusted("acquire_file_lock", "allow");

    const toolAs = async (token: string, name: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${srv.base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method: "tools/call", params: { name, arguments: args } }),
      });
      const res = (await r.json()) as any;
      const txt = res?.result?.content?.[0]?.text ?? "{}";
      let data: any = txt;
      try { data = JSON.parse(txt); } catch { /* teks polos */ }
      return { isError: !!res?.result?.isError, data };
    };
    const makeOauthAgent = (label: string) => {
      const client = srv.s.ctx.oauth.registerClient({ redirect_uris: [`https://${label}.example/callback`], scope: "mcp", client_name: label });
      srv.s.ctx.oauth.approveClient(client.client_id);
      const access = srv.s.ctx.oauth.clientCredentials({ clientId: client.client_id, clientSecret: client.client_secret }).access_token;
      return { id: `oauth:${client.client_id}`, access };
    };
    // 1. Agent lama membuat workplan + file lock, lalu "menghilang" (tidak pernah handoff).
    const began = await srv.tool("begin_task", { label: "Workplan agent hilang", steps: ["Selesaikan implementasi"], checkpoint: false });
    expect(began.isError).toBe(false);
    const taskId = began.data.task_id;
    const lock = await srv.tool("acquire_file_lock", { path: "src/util.ts", task_id: taskId, lease_seconds: 60 });
    expect(lock.isError).toBe(false);

    const agentB = makeOauthAgent("pengganti-b");
    await toolAs(agentB.access, "list_agents");

    // 2. resume_task langsung memindahkan assignment + file lock.
    const taken = await toolAs(agentB.access, "resume_task", { task_id: taskId });
    expect(taken.isError).toBe(false);
    expect(taken.data.reassigned_from).toBe("static:shared");
    expect(srv.s.ctx.workplans.getActive()?.assignedAgent).toBe(agentB.id);
    expect(srv.s.ctx.fileLocks.list().find((l) => l.taskId === taskId)?.agentId).toBe(agentB.id);

    // 3. Agent C mengambil alih lewat handoff_workplan ke dirinya sendiri.
    const agentC = makeOauthAgent("pengganti-c");
    await toolAs(agentC.access, "list_agents");
    const reassigned = await toolAs(agentC.access, "handoff_workplan", { task_id: taskId, to_agent: agentC.id, note: "User memerintahkan saya menyelesaikan workplan ini" });
    expect(reassigned.isError).toBe(false);
    expect(reassigned.data.assigned_agent).toBe(agentC.id);
    expect(reassigned.data.from_agent).toBe(agentB.id);
    expect(reassigned.data.reassigned_by_other).toBe(true);
    expect(srv.s.ctx.policy.listPending()).toHaveLength(0);

    // 4. Agent C dapat memperbarui dan menyelesaikan workplan tanpa WORKPLAN_ASSIGNED.
    const upd = await toolAs(agentC.access, "update_workplan", { task_id: taskId, next_action: "Finalisasi" });
    expect(upd.isError).toBe(false);
    const ended = await toolAs(agentC.access, "end_task", { task_id: taskId, verify_level: "none" });
    expect(ended.isError).toBe(false);
    expect(srv.s.ctx.workplans.getActive()).toBeNull();
  });
});
