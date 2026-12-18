import { cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSrc = path.join(here, "fixtures", "ts-sample");

let started: StartedDevBridge;
let base = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  const fakeHome = path.join(tmpdir(), `devbridge-shutdown-home-${Date.now()}`);
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  const workRoot = path.join(tmpdir(), `devbridge-shutdown-e2e-${Date.now()}`);
  await mkdir(workRoot, { recursive: true });
  await cp(fixtureSrc, workRoot, { recursive: true });
  started = await startDevBridge({ root: workRoot, port: 0, tunnel: "off", withWatcher: false });
  base = `http://127.0.0.1:${started.port}`;
});

afterAll(async () => {
  // Server mungkin sudah ditutup oleh test close() di bawah.
  try {
    await started?.close();
  } catch {
    /* abaikan */
  }
});

describe("tombol Berhenti + shutdown anti-hang", () => {
  it("UI memuat tombol shutdown", async () => {
    const ui = await (await fetch(`${base}/`)).text();
    expect(ui).toContain('id="shutdownBtn"');
    expect(ui).toContain("/api/system/shutdown");
  });

  it("endpoint shutdown: tanpa launch key 401; dengan key memanggil handler sekali", async () => {
    const noKey = await fetch(`${base}/api/system/shutdown`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noKey.status).toBe(401);

    const spy = vi.fn();
    started.ctx.onShutdownRequest = spy;
    const r = await fetch(`${base}/api/system/shutdown`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-devbridge-key": started.launchKey },
      body: "{}",
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).ok).toBe(true);
    await sleep(600); // handler dipanggil setelah jeda 300ms di server
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("close() selesai cepat MESKIPUN koneksi SSE browser masih terbuka (regresi hang Ctrl+C)", async () => {
    const ac = new AbortController();
    const sse = await fetch(`${base}/api/events`, { headers: { "x-devbridge-key": started.launchKey }, signal: ac.signal });
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false); // stream benar-benar terbuka & mengalir

    const t0 = Date.now();
    await started.close();
    expect(Date.now() - t0).toBeLessThan(4000);
    ac.abort();
  });

  it("close() kedua langsung selesai (idempoten, tidak hang)", async () => {
    const t0 = Date.now();
    await started.close();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
