import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_DENYLIST } from "../src/server/config/defaults.js";
import { policyForExecutionMode } from "../src/server/core/policy.js";
import { getSkill, listSkills } from "../src/server/core/projectRules.js";
import { assertLoopbackHttpUrl, findLocalBrowser, inspectUiLayout } from "../src/server/core/uiInspector.js";
import { startDevBridge } from "../src/server/index.js";
import { SERVER_INSTRUCTIONS } from "../src/server/mcp/buildServer.js";

const hasBrowser = !!findLocalBrowser();

describe("UI Design skill, Ponytail exemption & MCP Prompt", () => {
  it("menyertakan skill bawaan ui-design dan pengecualian kualitas UI pada ponytail & SERVER_INSTRUCTIONS", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-uiskill-"));
    try {
      const skills = await listSkills(root);
      const names = skills.map((s) => s.name);
      expect(names).toContain("ponytail");
      expect(names).toContain("ui-design");

      const uiSkill = await getSkill(root, "ui-design");
      expect(uiSkill.content).toContain("Design Brief");
      expect(uiSkill.content).toContain("inspect_ui_layout");
      expect(uiSkill.content).toContain("position: absolute");

      const ponySkill = await getSkill(root, "ponytail");
      expect(ponySkill.content).toContain("ui-design");

      expect(SERVER_INSTRUCTIONS).toContain("ui-design");
      expect(SERVER_INSTRUCTIONS).toContain("inspect_ui_layout");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("memvalidasi URL secara ketat: hanya loopback http/https yang diizinkan (anti-SSRF)", () => {
    expect(assertLoopbackHttpUrl("http://127.0.0.1:5173/app").hostname).toBe("127.0.0.1");
    expect(assertLoopbackHttpUrl("http://localhost:3000").hostname).toBe("localhost");
    expect(assertLoopbackHttpUrl("http://[::1]:8080/test").hostname).toBe("[::1]");

    expect(() => assertLoopbackHttpUrl("https://example.com")).toThrow(/Host non-lokal/);
    expect(() => assertLoopbackHttpUrl("http://169.254.169.254/latest/meta-data")).toThrow(/Host non-lokal/);
    expect(() => assertLoopbackHttpUrl("file:///C:/Windows/win.ini")).toThrow(/Skema URL tidak diizinkan/);
    expect(() => assertLoopbackHttpUrl("not-a-url")).toThrow(/URL tidak valid/);
  });

  it("menolak path traversal dan file denylist sebelum menjalankan browser", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-uisec-"));
    try {
      await writeFile(path.join(root, ".env"), "SECRET=123\n", "utf8");
      await expect(inspectUiLayout({ root, denylist: DEFAULT_DENYLIST, filePath: "../outside.html" })).rejects.toMatchObject({ code: "OUTSIDE_ROOT" });
      await expect(inspectUiLayout({ root, denylist: DEFAULT_DENYLIST, filePath: ".env" })).rejects.toMatchObject({ code: "DENIED_PATH" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasBrowser)("inspectUiLayout (headless browser nyata)", () => {
  it("halaman Flexbox/Grid bersih lulus 0 overlap, 0 overflow, dan mengembalikan screenshot PNG", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-uiclean-"));
    try {
      await writeFile(
        path.join(root, "clean.html"),
        `<!doctype html><html lang="id"><head><meta charset="utf-8"><style>
          * { box-sizing: border-box; margin: 0; }
          body { font-family: system-ui, sans-serif; padding: 20px; background: #0f172a; color: #f8fafc; }
          .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 16px; margin-top: 16px; }
          .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
          button { padding: 8px 14px; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; align-self: flex-start; }
        </style></head><body>
          <h1>Dashboard Bersih</h1>
          <div class="grid">
            <section class="card"><h2>Kartu Satu</h2><p>Tata letak rapi tanpa tumpang tindih.</p><button>Buka</button></section>
            <section class="card"><h2>Kartu Dua</h2><p>Responsif di desktop maupun mobile.</p><button>Detail</button></section>
          </div>
        </body></html>`,
        "utf8",
      );

      const res = await inspectUiLayout({ root, denylist: DEFAULT_DENYLIST, filePath: "clean.html", screenshot: "desktop", waitMs: 100 });
      expect(res.report.ok).toBe(true);
      expect(res.report.totalIssues).toBe(0);
      expect(res.report.viewports).toHaveLength(2);
      expect(res.report.viewports[0]!.overlaps).toEqual([]);
      expect(res.report.viewports[1]!.overlaps).toEqual([]);
      expect(res.report.viewports[0]!.horizontalOverflowPx).toBe(0);
      expect(res.report.viewports[1]!.horizontalOverflowPx).toBe(0);
      expect(res.images).toHaveLength(1);
      expect(res.images[0]!.mimeType).toBe("image/png");
      // Header PNG base64 selalu diawali iVBORw0KGgo
      expect(res.images[0]!.data.startsWith("iVBORw0KGgo")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("mendeteksi komponen saling bertumpuk (overlap), overflow horizontal, dan teks terpotong", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-uibroken-"));
    try {
      await writeFile(
        path.join(root, "broken.html"),
        `<!doctype html><html lang="id"><head><meta charset="utf-8"><style>
          body { margin: 0; font-family: sans-serif; }
          .a { position: absolute; top: 20px; left: 20px; width: 220px; height: 60px; background: #fee2e2; }
          .b { position: absolute; top: 30px; left: 40px; width: 220px; height: 60px; background: #dbeafe; }
          .wide { margin-top: 120px; width: 1600px; height: 40px; background: #fef3c7; }
          .clip { margin-top: 20px; width: 80px; height: 20px; overflow: hidden; white-space: nowrap; }
        </style></head><body>
          <button class="a">Tombol Bertumpuk A</button>
          <button class="b">Tombol Bertumpuk B</button>
          <div class="wide">Konten terlalu lebar keluar layar</div>
          <p class="clip">Teks yang sangat panjang sekali sehingga pasti terpotong oleh overflow hidden tanpa ellipsis</p>
        </body></html>`,
        "utf8",
      );

      const res = await inspectUiLayout({
        root,
        denylist: DEFAULT_DENYLIST,
        filePath: "broken.html",
        viewports: [{ name: "desktop", width: 1000, height: 700 }],
        screenshot: "none",
        waitMs: 100,
      });
      expect(res.report.ok).toBe(false);
      const vp = res.report.viewports[0]!;
      expect(vp.overlaps.length).toBeGreaterThan(0);
      expect(vp.horizontalOverflowPx).toBeGreaterThan(0);
      expect(vp.clippedElements.length).toBeGreaterThan(0);
      expect(res.images).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("MCP e2e: prompts/list + prompts/get design_ui, inspect_ui_layout mengembalikan teks+gambar, dan kill switch memblokir", async () => {
    const fakeHome = await mkdtemp(path.join(tmpdir(), "devbridge-uimcp-home-"));
    const root = await mkdtemp(path.join(tmpdir(), "devbridge-uimcp-root-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    let started: Awaited<ReturnType<typeof startDevBridge>> | null = null;
    try {
      await writeFile(
        path.join(root, "page.html"),
        `<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif"><h1>Halo UI</h1><p>Halaman rapi.</p></body></html>`,
        "utf8",
      );
      started = await startDevBridge({ root, port: 0, tunnel: "off", withWatcher: false });
      started.ctx.executionMode = "autonomous-safe";
      started.ctx.policy.setModePolicy(policyForExecutionMode("autonomous-safe"));

      const rpc = async (method: string, params: unknown) => {
        const r = await fetch(`http://127.0.0.1:${started!.port}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${started!.ctx.token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }),
        });
        return (await r.json()) as any;
      };

      // 1. MCP Prompt design_ui terdaftar dan memperkuat brief desain.
      const promptsList = await rpc("prompts/list", {});
      expect(promptsList.result.prompts.map((p: any) => p.name)).toContain("design_ui");

      const promptGet = await rpc("prompts/get", {
        name: "design_ui",
        arguments: { request: "buatkan dashboard penjualan", target_path: "page.html" },
      });
      const promptText = promptGet.result.messages[0].content.text;
      expect(promptText).toContain("dashboard penjualan");
      expect(promptText).toContain("ui-design");
      expect(promptText).toContain("inspect_ui_layout");

      // 2. inspect_ui_layout lewat MCP mengembalikan JSON report + image PNG block.
      const inspected = await rpc("tools/call", {
        name: "inspect_ui_layout",
        arguments: { path: "page.html", viewports: [{ name: "desktop", width: 1024, height: 640 }], screenshot: "desktop", wait_ms: 50 },
      });
      expect(inspected.result.isError, inspected.result.content?.[0]?.text).toBeFalsy();
      expect(inspected.result.content).toHaveLength(2);
      const report = JSON.parse(inspected.result.content[0].text);
      expect(inspected.result.structuredContent).toMatchObject({ ok: true });
      expect(report.ok).toBe(true);
      expect(inspected.result.content[1].type).toBe("image");
      expect(inspected.result.content[1].mimeType).toBe("image/png");

      // 3. Kill switch memblokir inspect_ui_layout.
      started.ctx.policy.setKillSwitch(true);
      const blocked = await rpc("tools/call", { name: "inspect_ui_layout", arguments: { path: "page.html" } });
      expect(blocked.result.isError).toBe(true);
      expect(JSON.parse(blocked.result.content[0].text).error).toBe("APPROVAL_DENIED");
    } finally {
      await (started as any)?.closeForUpdate?.();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      await rm(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 35_000);
});
