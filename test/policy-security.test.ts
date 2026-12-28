import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EventBus } from "../src/server/util/eventBus.js";
import { PolicyEngine, policyForExecutionMode, securityProfileForMode } from "../src/server/core/policy.js";
import { TaskRunner } from "../src/server/core/taskRunner.js";
import { runVerifyLevel } from "../src/server/core/verify.js";
import { defaultProjectConfig } from "../src/server/config/defaults.js";
import { loadExecutionSettings } from "../src/server/auth/token.js";
import { startDevBridge } from "../src/server/index.js";

describe("PolicyEngine security boundary", () => {
  it("new projects default to safe and execution/task mutation require approval", () => {
    const config = defaultProjectConfig();
    expect(config.securityProfile).toBe("safe");
    expect(config.policy.run_task).toBe("ask");
    expect(config.policy.run_command).toBe("ask");
    expect(config.policy.run_shell).toBe("ask");
    expect(config.policy.register_task).toBe("ask");
    expect(config.policy.unregister_task).toBe("ask");
  });

  it("execution modes apply policy defaults while preserving explicit owner overrides", () => {
    const base = { write_file: "allow" as const, run_task: "ask" as const, run_command: "ask" as const, run_shell: "ask" as const, cancel_task: "allow" as const };
    const safe = new PolicyEngine(base, new EventBus(), {}, policyForExecutionMode("autonomous-safe"));
    expect(safe.get("run_task")).toBe("allow");
    expect(safe.get("run_command")).toBe("allow");
    expect(safe.get("write_file")).toBe("allow");
    expect(securityProfileForMode("autonomous-safe")).toBe("safe");

    const developer = new PolicyEngine(base, new EventBus(), { run_shell: "deny" }, policyForExecutionMode("autonomous-developer"));
    expect(developer.get("run_shell")).toBe("deny");
    expect(securityProfileForMode("autonomous-developer")).toBe("dev");

    const restricted = new PolicyEngine(base, new EventBus(), {}, policyForExecutionMode("restricted-operations"));
    expect(restricted.get("write_file")).toBe("ask");
    expect(restricted.get("run_task")).toBe("ask");
    expect(restricted.get("git_restore")).toBe("ask"); // destructive restore must never be an implicit safe control
    expect(restricted.get("cancel_task")).toBe("allow");
    expect(securityProfileForMode("restricted-operations")).toBe("safe");
  });

  it("fails closed for tools without an explicit policy and gives trusted policy precedence", () => {
    const policy = new PolicyEngine({ run_shell: "allow" }, new EventBus(), { run_shell: "ask" });
    expect(policy.get("unregistered_tool")).toBe("deny");
    expect(policy.get("run_shell")).toBe("ask");
    expect(policy.all().run_shell).toBe("ask");
  });

  it("invalidates pending approval when kill switch is activated", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ run_command: "ask" }, bus);
    const requested = new Promise<void>((resolve) => {
      bus.subscribe((event) => {
        if (event.type === "approval.requested") resolve();
      });
    });
    const pending = policy.check("run_command", "node build.js");
    await requested;
    policy.setKillSwitch(true);
    await expect(pending).rejects.toThrow();
    expect(policy.listPending()).toHaveLength(0);
    await expect(policy.check("run_command", "node build.js")).rejects.toThrow(/Kill switch/);
  });

  it("binds each approval to the authenticated principal, action fingerprint, and epoch", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ run_task: "ask" }, bus);
    policy.setPrincipalProvider(() => "oauth:trusted-client");
    const requested = new Promise<any>((resolve) => {
      bus.subscribe((event) => {
        if (event.type === "approval.requested") resolve(event);
      });
    });
    const pending = policy.check("run_task", "build --release");
    const event = await requested;
    const approval = policy.listPending()[0];
    expect(event.requesterPrincipal).toBe("oauth:trusted-client");
    expect(event.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(approval?.fingerprint).toBe(event.fingerprint);
    expect(approval?.epoch).toBe(policy.epoch);
    policy.decide(event.id, true);
    await expect(pending).resolves.toBeUndefined();
  });

  it("invalidates approvals when policy changes while a request is pending", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ run_task: "ask" }, bus);
    const requested = new Promise<void>((resolve) => {
      bus.subscribe((event) => {
        if (event.type === "approval.requested") resolve();
      });
    });
    const pending = policy.check("run_task", "build");
    await requested;
    policy.set("run_task", "deny");
    await expect(pending).rejects.toThrow();
    expect(policy.listPending()).toHaveLength(0);
  });

  it("rechecks kill switch immediately before spawning a child process", async () => {
    const runner = new TaskRunner(process.cwd(), {}, new EventBus());
    runner.setExecutionGuard(() => { throw new Error("blocked by kill switch"); });
    await expect(runner.runAdHoc({ cmd: process.execPath, args: ["-e", "process.exit(0)"] }, 0)).rejects.toThrow("blocked by kill switch");
  });

  it("rejects a spawn if kill switch was toggled on and off after approval", async () => {
    const policy = new PolicyEngine({ run_command: "allow" }, new EventBus());
    const approvedEpoch = policy.epoch;
    policy.setKillSwitch(true);
    policy.setKillSwitch(false);
    const runner = new TaskRunner(process.cwd(), {}, new EventBus());
    await expect(runner.runAdHoc({ cmd: process.execPath, args: ["--version"] }, 0, () => policy.assertEpoch(approvedEpoch))).rejects.toThrow(/epoch berubah/);
  });

  it("requires a separate manual approval for every verify step, including safe commands", async () => {
    const config = defaultProjectConfig();
    config.securityProfile = "full";
    config.verify = { quick: [
      { cmd: process.execPath, args: ["--version"] },
      { cmd: process.execPath, args: ["--version"] },
    ] };
    const runner = new TaskRunner(process.cwd(), {}, new EventBus());
    let approvals = 0;
    const result = await runVerifyLevel({ tasks: runner, config, askApproval: async () => { approvals++; } }, "quick");
    expect(result.ok).toBe(true);
    expect(approvals).toBe(2);
  });

  it("kill switch blocks worktree and workplan mutations even when their policy is allow", async () => {
    const tools = ["git_worktree_create", "git_worktree_remove", "claim_next_workplan_step"];
    const policy = new PolicyEngine(Object.fromEntries(tools.map((tool) => [tool, "allow" as const])), new EventBus());
    policy.setKillSwitch(true);
    for (const tool of tools) {
      await expect(policy.check(tool, tool)).rejects.toThrow(/Kill switch/);
    }
  });
  it("rejects an approval explicitly declined by the owner", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ run_command: "ask" }, bus);
    const requested = new Promise<any>((resolve) => {
      bus.subscribe((event) => {
        if (event.type === "approval.requested") resolve(event);
      });
    });
    const pending = policy.check("run_command", "node build.js");
    const event = await requested;
    policy.decide(event.id, false);
    await expect(pending).rejects.toMatchObject({ code: "APPROVAL_TIMEOUT" });
    expect(policy.listPending()).toHaveLength(0);
    expect(policy.listApprovedTools()).toEqual([]);
  });

  it("remembers tool approval after first owner approval so subsequent calls do not re-prompt", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ write_file: "ask", delete_path: "ask" }, bus);
    let requestedCount = 0;
    bus.subscribe((event) => {
      if (event.type === "approval.requested") {
        requestedCount++;
        queueMicrotask(() => policy.decide(event.id, true));
      }
    });

    // Pemanggilan pertama meminta persetujuan; setelah disetujui, tool diingat.
    await expect(policy.check("write_file", "src/a.ts")).resolves.toBeUndefined();
    expect(requestedCount).toBe(1);
    expect(policy.isToolApproved("write_file")).toBe(true);
    expect(policy.get("write_file")).toBe("allow");

    // Pemanggilan berikutnya langsung jalan tanpa meminta persetujuan lagi.
    await expect(policy.check("write_file", "src/b.ts")).resolves.toBeUndefined();
    expect(requestedCount).toBe(1);

    // Tool lain yang belum disetujui tetap meminta persetujuan.
    await expect(policy.check("delete_path", "src/old.ts")).resolves.toBeUndefined();
    expect(requestedCount).toBe(2);
    expect(policy.listApprovedTools()).toEqual(["delete_path", "write_file"]);
  });

  it("remembers checkWithRisk tool approval for ask decisions while still blocking deny patterns and kill switch", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ run_command: "ask", run_shell: "allow" }, bus);
    let requestedCount = 0;
    bus.subscribe((event) => {
      if (event.type === "approval.requested") {
        requestedCount++;
        queueMicrotask(() => policy.decide(event.id, true));
      }
    });

    // Pertama kali run_command (risky ask) -> minta persetujuan.
    await expect(policy.checkWithRisk("run_command", "npm run build", "ask", ["script"])).resolves.toBeUndefined();
    expect(requestedCount).toBe(1);

    // Pemanggilan kedua (risky ask) tidak meminta persetujuan lagi.
    await expect(policy.checkWithRisk("run_command", "npm test", "ask", ["script"])).resolves.toBeUndefined();
    expect(requestedCount).toBe(1);

    // Pola berbahaya (decision=deny) TETAP ditolak walau run_command sudah disetujui!
    await expect(policy.checkWithRisk("run_command", "rm -rf /", "deny", ["destruktif"])).rejects.toMatchObject({ code: "APPROVAL_DENIED" });

    // Kill switch TETAP memblokir walau tool sudah disetujui!
    policy.setKillSwitch(true);
    await expect(policy.checkWithRisk("run_command", "npm test", "allow", [])).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
    policy.setKillSwitch(false);

    // Policy deny eksplisit selalu mengalahkan persetujuan sebelumnya.
    policy.setTrusted("run_command", "deny");
    expect(policy.get("run_command")).toBe("deny");
    await expect(policy.checkWithRisk("run_command", "node --version", "allow", [])).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
  });

  it("remembers external MCP tool approval per specific tool and keeps kill switch & deny intact", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({}, bus);
    let requestedTools: string[] = [];
    bus.subscribe((event) => {
      if (event.type === "approval.requested") {
        requestedTools.push(event.tool);
        queueMicrotask(() => policy.decide(event.id, true));
      }
    });

    await policy.checkExternalMcp({ server: "srv", tool: "search", readOnlyHint: true, detail: "search 1" });
    await policy.checkExternalMcp({ server: "srv", tool: "search", readOnlyHint: true, detail: "search 2" });
    // Hanya 1 approval untuk mcp:srv:search.
    expect(requestedTools).toEqual(["mcp:srv:search"]);

    // Tool lain pada server yang sama tetap meminta approval sendiri.
    await policy.checkExternalMcp({ server: "srv", tool: "create", readOnlyHint: false, detail: "create 1" });
    expect(requestedTools).toEqual(["mcp:srv:search", "mcp:srv:create"]);

    // Policy deny eksplisit pada tool tetap memblokir.
    await expect(policy.checkExternalMcp({ server: "srv", tool: "search", readOnlyHint: true, toolPolicy: { search: "deny" }, detail: "denied" })).rejects.toMatchObject({ code: "APPROVAL_DENIED" });

    // Kill switch tetap memblokir tool eksternal yang sudah disetujui.
    policy.setKillSwitch(true);
    await expect(policy.checkExternalMcp({ server: "srv", tool: "search", readOnlyHint: true, detail: "blocked" })).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
  });

  it("auto-approves concurrent pending calls of the same tool without cancelling other tools, and keeps remember:false one-shot", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ write_file: "ask", delete_path: "ask", resume_task: "allow" }, bus);
    const events: any[] = [];
    bus.subscribe((event) => {
      if (event.type === "approval.requested") events.push(event);
    });

    const w1 = policy.check("write_file", "a.ts");
    const w2 = policy.check("write_file", "b.ts");
    const d1 = policy.check("delete_path", "c.ts");
    await new Promise((r) => setTimeout(r, 10));
    expect(policy.listPending()).toHaveLength(3);

    const firstWrite = policy.listPending().find((p) => p.tool === "write_file")!;
    policy.decide(firstWrite.id, true);
    await expect(Promise.all([w1, w2])).resolves.toEqual([undefined, undefined]);

    // Pending delete_path TIDAK boleh ikut dibatalkan saat write_file disetujui.
    const remaining = policy.listPending();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.tool).toBe("delete_path");
    policy.decide(remaining[0]!.id, true);
    await expect(d1).resolves.toBeUndefined();

    // Gerbang sekali pakai (remember: false, mis. takeover workplan) TIDAK diingat dan tetap prompt setiap kali.
    const t1 = policy.askApproval("resume_task", "takeover 1", 2000, { remember: false });
    const p1 = policy.listPending().find((p) => p.tool === "resume_task")!;
    expect(p1.remember).toBe(false);
    policy.decide(p1.id, true);
    await expect(t1).resolves.toBeUndefined();
    expect(policy.isToolApproved("resume_task")).toBe(false);

    const t2 = policy.askApproval("resume_task", "takeover 2", 2000, { remember: false });
    const p2 = policy.listPending().find((p) => p.tool === "resume_task")!;
    expect(p2).toBeTruthy();
    policy.decide(p2.id, true);
    await expect(t2).resolves.toBeUndefined();
  });

  it("supports revoking one or all remembered tool approvals and resetting via setTrusted", async () => {
    const bus = new EventBus();
    const policy = new PolicyEngine({ write_file: "ask", run_command: "ask" }, bus, { run_command: "ask" });
    let prompts = 0;
    bus.subscribe((e) => {
      if (e.type === "approval.requested") {
        prompts++;
        queueMicrotask(() => policy.decide(e.id, true));
      }
    });

    await policy.check("write_file", "a.ts");
    await policy.check("run_command", "npm test");
    expect(prompts).toBe(2);
    expect(policy.listApprovedTools()).toEqual(["run_command", "write_file"]);

    // Cabut write_file -> pemanggilan berikut wajib prompt lagi.
    expect(policy.revokeApprovedTool("write_file")).toBe(true);
    await policy.check("write_file", "b.ts");
    expect(prompts).toBe(3);

    // Reset trusted policy ke "ask" juga mencabut izin tersimpan untuk tool itu.
    policy.setTrusted("run_command", "ask");
    expect(policy.isToolApproved("run_command")).toBe(false);
    await policy.check("run_command", "npm build");
    expect(prompts).toBe(4);

    // Cabut semua izin sekaligus.
    expect(policy.clearApprovedTools()).toBe(2);
    expect(policy.listApprovedTools()).toEqual([]);
  });

  it("persists approved tools per project via HTTP API across restarts and supports /api/approvals/revoke", async () => {
    const fakeHome = await mkdtemp(path.join(tmpdir(), "devbridge-appr-home-"));
    const projA = await mkdtemp(path.join(tmpdir(), "devbridge-appr-a-"));
    const projB = await mkdtemp(path.join(tmpdir(), "devbridge-appr-b-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    let s1: Awaited<ReturnType<typeof startDevBridge>> | null = null;
    let s2: Awaited<ReturnType<typeof startDevBridge>> | null = null;
    try {
      s1 = await startDevBridge({ root: projA, port: 0, tunnel: "off", withWatcher: false });
      const headers = {
        "content-type": "application/json",
        "x-devbridge-key": s1.launchKey,
        origin: `http://127.0.0.1:${s1.port}`,
        "sec-fetch-site": "same-origin",
      };
      // Default mode adalah restricted-operations -> write_file meminta approval.
      const pendingCall = s1.ctx.policy.check("write_file", "a.txt");
      const pending = s1.ctx.policy.listPending()[0]!;
      expect(pending.tool).toBe("write_file");

      const approveRes = await fetch(`http://127.0.0.1:${s1.port}/api/approvals/${pending.id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      });
      expect(approveRes.status).toBe(200);
      const approveJson = (await approveRes.json()) as any;
      expect(approveJson.decided).toBe(true);
      expect(approveJson.rememberedTool).toBe("write_file");
      expect(approveJson.approvedTools).toEqual(["write_file"]);
      await expect(pendingCall).resolves.toBeUndefined();

      // Pemanggilan write_file berikutnya langsung lolos tanpa pending.
      await expect(s1.ctx.policy.check("write_file", "b.txt")).resolves.toBeUndefined();
      expect(s1.ctx.policy.listPending()).toHaveLength(0);

      // Persetujuan terisolasi per project: project B tidak ikut mendapatkan izin write_file!
      expect(loadExecutionSettings(s1.ctx.projectId).approvedTools).toEqual(["write_file"]);
      const projAId = s1.ctx.projectId;
      await (s1 as any).closeForUpdate();
      s1 = null;

      // Restart di project A -> izin write_file masih aktif.
      s2 = await startDevBridge({ root: projA, port: 0, tunnel: "off", withWatcher: false });
      expect(s2.ctx.projectId).toBe(projAId);
      expect(s2.ctx.policy.listApprovedTools()).toEqual(["write_file"]);
      await expect(s2.ctx.policy.check("write_file", "c.txt")).resolves.toBeUndefined();

      // Project B tetap belum menyetujui write_file.
      const sB = await startDevBridge({ root: projB, port: 0, tunnel: "off", withWatcher: false });
      try {
        expect(sB.ctx.policy.listApprovedTools()).toEqual([]);
        expect(sB.ctx.policy.get("write_file")).toBe("ask");
      } finally {
        await (sB as any).closeForUpdate();
      }

      // Cabut izin lewat API /api/approvals/revoke -> write_file kembali ask dan terhapus dari disk.
      const headers2 = {
        "content-type": "application/json",
        "x-devbridge-key": s2.launchKey,
        origin: `http://127.0.0.1:${s2.port}`,
        "sec-fetch-site": "same-origin",
      };
      const revokeRes = await fetch(`http://127.0.0.1:${s2.port}/api/approvals/revoke`, {
        method: "POST",
        headers: headers2,
        body: JSON.stringify({ tool: "write_file" }),
      });
      expect(revokeRes.status).toBe(200);
      expect(((await revokeRes.json()) as any).approvedTools).toEqual([]);
      expect(s2.ctx.policy.get("write_file")).toBe("ask");
      expect(loadExecutionSettings(projAId).approvedTools).toEqual([]);
    } finally {
      await (s1 as any)?.closeForUpdate?.();
      await (s2 as any)?.closeForUpdate?.();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      await rm(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await rm(projA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await rm(projB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
