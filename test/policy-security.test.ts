import { describe, expect, it } from "vitest";
import { EventBus } from "../src/server/util/eventBus.js";
import { PolicyEngine } from "../src/server/core/policy.js";
import { TaskRunner } from "../src/server/core/taskRunner.js";
import { runVerifyLevel } from "../src/server/core/verify.js";
import { defaultProjectConfig } from "../src/server/config/defaults.js";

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
  });

});
