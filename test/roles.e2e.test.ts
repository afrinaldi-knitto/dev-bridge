import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";
import { addSkill, setTargets } from "../src/server/core/skillLibrary.js";
import { addRole, setRoleAssignment } from "../src/server/core/roleLibrary.js";

let started: StartedDevBridge;
let tmp = "";
let remote: Server;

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

async function folder(name: string, file: string, content: string) {
  const dir = path.join(tmp, "src", name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, file), content);
  return dir;
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "roles-"));
  process.env.USERPROFILE = path.join(tmp, "home");
  process.env.HOME = path.join(tmp, "home");
  process.env.DEVBRIDGE_SKILLS_DIR = path.join(tmp, "skills");
  process.env.DEVBRIDGE_ROLES_DIR = path.join(tmp, "roles");
  for (const s of ["plan", "code"]) {
    await addSkill(await folder(s, "SKILL.md", `---\nname: ${s}\ndescription: uji\n---\nikuti`));
  }
  await setTargets("plan", "*"); // "code" sengaja tidak dipasang: hanya datang dari role
  await addRole(await folder("programmer", "ROLE.md", "---\nname: programmer\ndescription: koding\nskills: [code, hilang]\n---\nTulis kode."));
  const root = path.join(tmp, "proj");
  await mkdir(root);
  await writeFile(path.join(root, "devbridge.config.json"), JSON.stringify({ mcpToolMode: "full" }));
  remote = createServer(async (req, res) => {
    const mcp = new McpServer({ name: "remote", version: "1.0.0" });
    for (const [tool, readOnlyHint] of [["lihat", true], ["ubah", false]] as const) {
      mcp.registerTool(tool, { description: tool, inputSchema: {}, annotations: { readOnlyHint } }, async () => ({ content: [{ type: "text" as const, text: tool }] }));
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    let body = "";
    for await (const c of req) body += c;
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise<void>((r) => remote.listen(0, "127.0.0.1", r));
  started = await startDevBridge({
    root, port: 0, tunnel: "off", withWatcher: false,
    mcpGlobalFile: path.join(tmp, "mcp.json"), mcpTrustFile: path.join(tmp, "trust.json"), vaultFile: path.join(tmp, "vault.json"),
  });
  const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}/mcp`;
  const added = await fetch(`http://127.0.0.1:${started.port}/api/mcp/servers`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `devbridge_session=${started.launchKey}` },
    body: JSON.stringify({ name: "luar", scope: "global", def: { transport: "http", url, readOnlyPolicy: "allow", toolPolicy: { ubah: "allow" } } }),
  });
  expect(added.status).toBe(200);
  started.ctx.executionMode = "autonomous-safe";
  started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));
});

afterAll(async () => {
  await started?.close();
  await new Promise<void>((r) => remote.close(() => r()));
});

describe("role", () => {
  it("hanya bisa dipakai bila terpasang, dan menggantikan skill project tanpa warisan", async () => {
    expect((await call("set_role", { name: "programmer" })).error).toBe("NOT_FOUND");
    await setRoleAssignment("programmer", "*", true);
    expect((await call("get_project_info")).roles).toEqual([{ name: "programmer", description: "koding" }]);
    await call("get_skill", { name: "plan" });

    const role = await call("set_role", { name: "programmer" });
    expect(role.instructions).toBe("Tulis kode.");
    expect(role.requiredSkills).toEqual(["code"]);
    expect(role.missingSkills).toEqual(["hilang"]);
    expect((await call("get_skill", { name: "plan" })).error).toBe("NOT_FOUND");
    expect((await call("write_file", { path: "a.txt", content: "x" })).error).toBe("SKILL_REQUIRED");
    await call("get_skill", { name: "code" });
    expect((await call("write_file", { path: "a.txt", content: "x" })).error).toBeUndefined();

    // Keluar dari role: skill project berlaku lagi dan harus dimuat ulang.
    expect((await call("set_role")).requiredSkills).toEqual(["plan"]);
  });

  it("mengikuti role langkah workplan dan membawa handoff ringkas", async () => {
    await addRole(await folder("pm", "ROLE.md", "---\nname: pm\ndescription: rencana\nskills: [plan]\n---\nSusun rencana."));
    await setRoleAssignment("pm", "*", true);
    expect((await call("begin_task", { label: "x", steps: [{ title: "a", role: "tidak-ada" }] })).error).toBe("NOT_FOUND");

    const begun = await call("begin_task", { label: "fitur", steps: [
      { id: "s1", title: "rencana", role: "pm" },
      { id: "s2", title: "koding", role: "programmer", depends_on: ["s1"] },
    ] });
    expect(begun.roleSwitch.role).toBe("pm");
    expect(begun.roleSwitch.requiredSkills).toEqual(["plan"]);

    const same = await call("update_workplan", { steps: [{ id: "s1", note: "kriteria: lulus test" }] });
    expect(same.roleSwitch).toBeUndefined(); // role tetap: skill tidak dimuat ulang
    await call("update_workplan", { steps: [{ id: "s1", status: "done" }] });
    const next = await call("claim_next_workplan_step");
    expect(next).toMatchObject({ claimed: true });
    expect(next.roleSwitch.role).toBe("programmer");
    expect(next.roleSwitch.handoff.done).toMatchObject([{ id: "s1", role: "pm", note: "kriteria: lulus test" }]);

    // Chat baru: orientasi mengosongkan role, resume_task memulihkannya dari workplan.
    await call("get_project_info");
    const resumed = await call("resume_task");
    expect(resumed.roleSwitch.role).toBe("programmer");
    expect(resumed.projectId).toBe(started.ctx.projectId);

    await call("end_task", { verify_level: "none" });
    expect((await call("get_project_info")).requiredSkills).toEqual(["plan"]);
  });

  it("menegakkan access read dan allowlist mcp saat tool dipanggil", async () => {
    const add = async (name: string, extra: string) => {
      await addRole(await folder(name, "ROLE.md", `---\nname: ${name}\nskills: []\n${extra}\n---\nisi`));
      await setRoleAssignment(name, "*", true);
    };
    await add("peninjau", "access: read\nmcp: [luar]");
    await add("penulis", "mcp: [luar__ubah]");
    await add("tertutup", "mcp: []");
    const ext = (tool: string) => call("invoke_tool", { name: `ext__luar__${tool}`, arguments: {} });

    expect(await call("set_role", { name: "peninjau" })).toMatchObject({ access: "read", mcp: ["luar"] });
    expect((await call("write_file", { path: "b.txt", content: "x" })).error).toBe("ROLE_FORBIDDEN");
    expect((await call("run_command", { cmd: "node", args: ["-v"] })).error).toBe("ROLE_FORBIDDEN");
    expect((await call("read_file", { path: "a.txt" })).error).toBeUndefined();
    expect((await ext("lihat")).ok).toBe(true);
    expect((await ext("ubah")).error).toBe("ROLE_FORBIDDEN");

    await call("set_role", { name: "penulis" });
    expect((await ext("ubah")).ok).toBe(true);
    expect((await ext("lihat")).error).toBe("ROLE_FORBIDDEN");

    await call("set_role", { name: "tertutup" });
    expect((await ext("lihat")).error).toBe("ROLE_FORBIDDEN");

    await call("set_role");
    await call("get_skill", { name: "plan" });
    expect((await ext("ubah")).ok).toBe(true);
  });

  it("agent mengelola Pustaka Role tanpa approval, dan UI pemilik memakai API yang sama", async () => {
    const content = "---\nname: dba\ndescription: basis data\nskills: []\n---\nPeriksa query.";
    await call("set_role");
    await call("get_skill", { name: "plan" });

    expect((await call("save_role", { name: "../x", content, create: true })).error).toBe("INVALID_ROLE");
    expect((await call("save_role", { name: "dba", content, create: true })).saved).toBe("dba");
    expect((await call("save_role", { name: "dba", content, create: true })).error).toBe("INVALID_ROLE");
    expect((await call("get_project_info")).unattachedRoles).toContainEqual({ name: "dba", description: "basis data" });

    await call("get_skill", { name: "plan" });
    expect((await call("attach_role", { name: "dba" })).attached).toBe(true);
    expect((await call("set_role", { name: "dba" })).role).toBe("dba");
    await call("set_role");

    await call("save_role", { name: "dba", content: content.replace("Periksa query.", "Periksa indeks.") });
    expect((await call("list_role_library", { name: "dba" })).content).toContain("indeks");

    // Role read tidak boleh mengubah pustaka (termasuk melonggarkan dirinya sendiri).
    await call("set_role", { name: "peninjau" });
    expect((await call("delete_role", { name: "dba" })).error).toBe("ROLE_FORBIDDEN");
    await call("set_role");

    const ui = (url: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${started.port}${url}`, {
      ...init, headers: { "content-type": "application/json", cookie: `devbridge_session=${started.launchKey}` },
    });
    expect((await fetch(`http://127.0.0.1:${started.port}/api/roles`)).status).toBe(401);
    expect((await ui("/api/roles/dba", { method: "PUT", body: JSON.stringify({ target: "*" }) })).status).toBe(200);
    const listed: any = await (await ui("/api/roles")).json();
    expect(listed.roles.find((r: any) => r.name === "dba")).toMatchObject({ target: "*", access: "write", error: null });

    await call("get_skill", { name: "plan" });
    expect((await call("delete_role", { name: "dba" })).trash).toContain(".trash");
    expect((await call("set_role", { name: "dba" })).error).toBe("NOT_FOUND");
  });

  it("memaksa role always: true selalu aktif dan melarang dilepas/diganti", async () => {
    await addRole(await folder("penjaga", "ROLE.md", "---\nname: penjaga\ndescription: selalu aktif\nskills: [code]\nalways: true\n---\nSelalu jalankan aturan penjaga."));
    await setRoleAssignment("penjaga", "*", true);
    try {
      const info = await call("get_project_info");
      expect(info.activeRole).toMatchObject({
        name: "penjaga",
        always: true,
        instructions: "Selalu jalankan aturan penjaga.",
        requiredSkills: ["code"],
      });
      expect(info.requiredSkills).toEqual(["code"]);
      expect((await call("write_file", { path: "c.txt", content: "x" })).error).toBe("SKILL_REQUIRED");
      expect((await call("set_role")).error).toBe("ROLE_FORBIDDEN");
      expect((await call("set_role", { name: "programmer" })).error).toBe("ROLE_FORBIDDEN");
      expect((await call("set_role", { name: "penjaga" })).role).toBe("penjaga");
    } finally {
      await setRoleAssignment("penjaga", "*", false);
    }
  });

  it("ditolak bila access, mcp, atau always salah tulis", async () => {
    for (const line of ["access: baca", "access:", "mcp:", "mcp:\n  - luar", "always: ya", "always:"]) {
      const dir = await folder("salah", "ROLE.md", `---\nname: salah\n${line}\n---\nisi`);
      await expect(addRole(dir, true)).rejects.toThrow(/pada role salah/);
    }
  });

  it("ditolak bila daftar skills tidak terbaca", async () => {
    const bad = await folder("bad", "ROLE.md", "---\nname: bad\nskills:\n- code\n---\nisi");
    await expect(addRole(bad)).rejects.toThrow("tidak terbaca");
  });

  it("mendaftarkan, memasang, memuat, dan mengaktifkan professor-ui-ux", async () => {
    await call("set_role");
    const skillSource = path.resolve("examples/skills/professor-ui-ux");
    const roleSource = path.resolve("examples/roles/professor-ui-ux");
    await addSkill(skillSource);
    await setTargets("professor-ui-ux", [started.ctx.projectId]);
    await addRole(roleSource);
    await setRoleAssignment("professor-ui-ux", started.ctx.projectId, true);

    const info = await call("get_project_info");
    expect(info.roles.some((entry: { name: string }) => entry.name === "professor-ui-ux")).toBe(true);

    const role = await call("set_role", { name: "professor-ui-ux" });
    expect(role.role).toBe("professor-ui-ux");
    expect(role.requiredSkills).toEqual(["professor-ui-ux"]);

    const loaded = await call("get_skill", { name: "professor-ui-ux" });
    expect(loaded.content).toContain("Double Diamond");
    expect(loaded.content).toContain("WCAG 2.2");
    expect(loaded.content).toContain("Arah estetika dan kreativitas");
    await call("set_role");
  });
});
