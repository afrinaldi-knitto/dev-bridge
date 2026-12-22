import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";

const roots: string[] = [];
const servers: StartedDevBridge[] = [];

async function makeProject(name: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), `devbridge-switch-${name}-`));
  roots.push(root);
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: `project-${name}` }), "utf8");
  await writeFile(path.join(root, "project.txt"), name, "utf8");
  return root;
}

async function switchRequest(started: StartedDevBridge, root: string) {
  return fetch(`http://127.0.0.1:${started.port}/api/project/switch`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-devbridge-key": started.launchKey },
    body: JSON.stringify({ root }),
  });
}

afterEach(async () => {
  for (const started of servers.splice(0)) await started.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("runtime project root switching", () => {
  it("mengganti root tanpa mengganti HTTP server, EventBus, atau TunnelManager", async () => {
    const rootA = await makeProject("alpha");
    const rootB = await makeProject("beta");
    const started = await startDevBridge({
      root: rootA, port: 0, tunnel: "off", withWatcher: true, launchKey: "project-switch-test-key",
    });
    servers.push(started);

    const ctx = started.ctx;
    const server = started.server;
    const bus = ctx.bus;
    const tunnel = ctx.tunnel;
    const watcher = ctx.watcher;
    expect(watcher).toBeDefined();
    const tunnelStart = vi.spyOn(tunnel, "start");
    const tunnelStop = vi.spyOn(tunnel, "stop");
    tunnel.status = "connected";
    tunnel.mode = "quick";
    tunnel.publicUrl = "https://stable.trycloudflare.com";
    const tunnelInfo = tunnel.info();
    const expectedRoot = await import("node:fs/promises").then((fs) => fs.realpath(rootB));

    const response = await switchRequest(started, rootB);
    expect(response.status).toBe(200);
    const body = await response.json() as { root: string; projectName: string; tunnel: { status: string } };
    expect(body.root).toBe(expectedRoot);
    expect(body.projectName).toBe("project-beta");
    expect(body.tunnel).toEqual(tunnelInfo);

    expect(started.ctx).toBe(ctx);
    expect(ctx.root).toBe(expectedRoot);
    expect(ctx.bus).toBe(bus);
    expect(ctx.tunnel).toBe(tunnel);
    expect(ctx.watcher).toBeDefined();
    expect(ctx.watcher).not.toBe(watcher);
    expect(started.server).toBe(server);
    expect(server.listening).toBe(true);
    expect(tunnelStart).not.toHaveBeenCalled();
    expect(tunnelStop).not.toHaveBeenCalled();

    const projectResponse = await fetch(`http://127.0.0.1:${started.port}/api/project`, {
      headers: { "x-devbridge-key": started.launchKey },
    });
    expect(projectResponse.status).toBe(200);
    expect((await projectResponse.json() as { root: string }).root).toBe(expectedRoot);
  });

  it("menolak pergantian root saat proses task masih berjalan", async () => {
    const rootA = await makeProject("busy");
    const rootB = await makeProject("target");
    const expectedRootA = await import("node:fs/promises").then((fs) => fs.realpath(rootA));
    const started = await startDevBridge({
      root: rootA, port: 0, tunnel: "off", withWatcher: false, launchKey: "project-switch-test-key",
    });
    servers.push(started);

    const job = await started.ctx.tasks.runAdHoc({
      cmd: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
    }, 0);
    expect(job.status).toBe("running");

    const response = await switchRequest(started, rootB);
    expect(response.status).not.toBe(200);
    expect(started.ctx.root).toBe(expectedRootA);
    expect(started.ctx.tasks.runningJobs().length).toBeGreaterThan(0);

    if (typeof job.job_id === "string") {
      started.ctx.tasks.cancel(job.job_id);
      await started.ctx.tasks.getJob(job.job_id)?.promise;
    }
  });
});
