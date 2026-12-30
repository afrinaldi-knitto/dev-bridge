import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

let started: StartedDevBridge;
let base = "";
let workRoot = "";
let authHeaders: Record<string, string> = {};

beforeAll(async () => {
  const fakeHome = path.join(tmpdir(), `devbridge-raw-home-${Date.now()}`);
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;

  workRoot = path.join(tmpdir(), `devbridge-raw-${Date.now()}`);
  await mkdir(workRoot, { recursive: true });
  await writeFile(path.join(workRoot, "sample.bin"), Buffer.from("0123456789ABCDEF"));
  await writeFile(path.join(workRoot, "sample.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(path.join(workRoot, "sample.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
  await writeFile(path.join(workRoot, ".env"), "SECRET=1", "utf8");

  started = await startDevBridge({ root: workRoot, port: 0, tunnel: "off", withWatcher: false });
  base = `http://127.0.0.1:${started.port}`;
  authHeaders = { cookie: `devbridge_session=${started.launchKey}` };
});

afterAll(async () => {
  if (started) await started.close();
  if (workRoot) await rm(workRoot, { recursive: true, force: true }).catch(() => {});
});

describe("GET /api/file/raw", () => {
  it("menolak request tanpa sesi lokal (401)", async () => {
    const r = await fetch(`${base}/api/file/raw?path=sample.png`);
    expect(r.status).toBe(401);
  });

  it("mengembalikan file penuh dengan header MIME, nosniff, dan Accept-Ranges", async () => {
    const r = await fetch(`${base}/api/file/raw?path=sample.png`, { headers: authHeaders });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    const buf = Buffer.from(await r.arrayBuffer());
    expect(buf.length).toBe(8);
  });

  it("mendukung HTTP Range (206 Partial Content) untuk seek audio/video", async () => {
    const r = await fetch(`${base}/api/file/raw?path=sample.bin`, {
      headers: { ...authHeaders, range: "bytes=2-5" },
    });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(r.headers.get("content-length")).toBe("4");
    expect(await r.text()).toBe("2345");
  });

  it("menolak Range tidak valid dengan 416", async () => {
    const r = await fetch(`${base}/api/file/raw?path=sample.bin`, {
      headers: { ...authHeaders, range: "bytes=50-60" },
    });
    expect(r.status).toBe(416);
    expect(r.headers.get("content-range")).toBe("bytes */16");
  });

  it("mengembalikan 404 untuk file yang tidak ada", async () => {
    const r = await fetch(`${base}/api/file/raw?path=tidak-ada.mp4`, { headers: authHeaders });
    expect(r.status).toBe(404);
  });

  it("menolak path traversal dan file denylist (.env) dengan 403", async () => {
    const r1 = await fetch(`${base}/api/file/raw?path=${encodeURIComponent("../outside.txt")}`, { headers: authHeaders });
    expect(r1.status).toBe(403);
    const r2 = await fetch(`${base}/api/file/raw?path=.env`, { headers: authHeaders });
    expect(r2.status).toBe(403);
  });

  it("melayani aset vendor lokal highlight.js dan marked", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain('id="tabView"');
    expect(html).toContain('id="viewPane"');
    expect(html).toContain("/vendor/highlight.min.js");
    expect(html).toContain("/vendor/github-dark.min.css");
    expect(html).toContain("/vendor/marked.min.js");

    const rJs = await fetch(`${base}/vendor/highlight.min.js`);
    expect(rJs.status).toBe(200);
    const rMd = await fetch(`${base}/vendor/marked.min.js`);
    expect(rMd.status).toBe(200);
  });
});
