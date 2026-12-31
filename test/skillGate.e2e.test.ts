import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";
import { addSkill, readAssignments, saveSkillContent, setTargets } from "../src/server/core/skillLibrary.js";

let started: StartedDevBridge;
let source = "";

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${started.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${started.ctx.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  const json = JSON.parse(text.match(/data: (.*)/)?.[1] ?? text);
  return JSON.parse(json.result.content[0].text);
}

/** Jalankan script; setujui approval bila diminta dan kembalikan jumlahnya. */
async function runScript(args: Record<string, unknown>) {
  let done = false;
  let approvals = 0;
  const pending = call("run_skill_script", args).finally(() => { done = true; });
  while (!done) {
    const p = started.ctx.policy.listPending().find((x) => x.tool === "run_skill_script");
    if (p) { approvals++; started.ctx.policy.decide(p.id, true); }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { result: await pending, approvals };
}

beforeAll(async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "skill-gate-"));
  process.env.USERPROFILE = path.join(tmp, "home");
  process.env.HOME = path.join(tmp, "home");
  process.env.DEVBRIDGE_SKILLS_DIR = path.join(tmp, "lib");
  source = path.join(tmp, "demo");
  await mkdir(path.join(source, "scripts"), { recursive: true });
  await writeFile(path.join(source, "SKILL.md"), "---\nname: demo\ndescription: uji\n---\nikuti");
  await writeFile(path.join(source, "scripts", "hello.mjs"), "console.log('halo', process.argv[2])");
  await addSkill(source);
  await setTargets("demo", "*");
  const root = path.join(tmp, "proj");
  await mkdir(root);
  await writeFile(path.join(root, "devbridge.config.json"), JSON.stringify({ mcpToolMode: "full" }));
  started = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
  started.ctx.executionMode = "autonomous-safe";
  started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));
});

afterAll(async () => {
  await started?.close();
});

describe("skill terpasang wajib dibaca", () => {
  it("menahan mutasi sampai get_skill, lalu memuat ulang saat orientasi atau isi berubah", async () => {
    expect((await call("get_project_info")).requiredSkills).toEqual(["demo"]);
    const write = (file: string) => call("write_file", { path: file, content: "x" });
    expect((await write("a.txt")).error).toBe("SKILL_REQUIRED");
    await expect(readFile(path.join(started.ctx.root, "a.txt"))).rejects.toThrow();

    const skill = await call("get_skill", { name: "demo" });
    expect(skill.files).toContain("scripts/hello.mjs");
    expect(skill.directory).toContain("demo");
    expect((await write("a.txt")).error).toBeUndefined();

    await saveSkillContent("demo", "---\nname: demo\ndescription: uji\n---\nversi baru");
    expect((await write("b.txt")).error).toBe("SKILL_REQUIRED");
    await call("get_skill", { name: "demo" });
    expect((await write("b.txt")).error).toBeUndefined();

    await call("get_project_info");
    expect((await write("c.txt")).error).toBe("SKILL_REQUIRED");
  });

  it("run_skill_script: disetujui sekali per versi, menolak file di luar skill", async () => {
    const args = { name: "demo", file: "scripts/hello.mjs", args: ["dunia"] };
    expect((await call("run_skill_script", args)).error).toBe("SKILL_REQUIRED");
    await call("get_skill", { name: "demo" });

    const first = await runScript(args);
    expect(first.approvals).toBe(1);
    expect(first.result.exitCode).toBe(0);
    expect(first.result.output).toContain("halo dunia");
    expect((await runScript(args)).approvals).toBe(0);

    // Perbarui dari sumber: pemasangan tetap, approval lama gugur.
    await writeFile(path.join(source, "scripts", "hello.mjs"), "console.log('baru')");
    await addSkill(source, true);
    expect(readAssignments().demo).toBe("*");
    await call("get_skill", { name: "demo" });
    const updated = await runScript(args);
    expect(updated.approvals).toBe(1);
    expect(updated.result.output).toContain("baru");

    expect((await call("run_skill_script", { name: "demo", file: "../demo/../../proj/a.txt" })).error).toBeDefined();
  });
});
