import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectRegistry, isTempProjectPath } from "../src/server/core/projectRegistry.js";
import { startDevBridge, type StartedDevBridge } from "../src/server/index.js";
import { globalConfigDir } from "../src/server/auth/token.js";

const dirs: string[] = [];
const servers: StartedDevBridge[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("ProjectRegistry: filter folder temp", () => {
  it("isTempProjectPath mengenali tmpdir dan subfoldernya, tetapi tidak false positive sibling", () => {
    const base = tmpdir();
    expect(isTempProjectPath(base)).toBe(true);
    expect(isTempProjectPath(path.join(base, "db-an-e2e-v57"))).toBe(true);
    expect(isTempProjectPath(`${base}-bukan-temp`)).toBe(false);
    const repoRoot = path.resolve(".");
    expect(isTempProjectPath(repoRoot)).toBe(false);
  });

  it("ignoreTempProjects membuang entri temp lama saat load dan menolak persist lewat ensure", async () => {
    const holder = await mkdtemp(path.join(tmpdir(), "devbridge-reg-test-"));
    dirs.push(holder);
    const regFile = path.join(holder, "projects.json");
    const realRoot = path.resolve(".");
    const tempRoot = path.join(tmpdir(), "db-wp-ui-urIJ");
    const anotherTemp = path.join(tmpdir(), "db-an-e2e-v57");

    await writeFile(regFile, JSON.stringify({
      version: 1,
      projects: [
        { id: "real1", root: realRoot, name: "devbridge", addedAt: "2026-01-01T00:00:00.000Z", lastUsedAt: "2026-01-01T00:00:00.000Z" },
        { id: "tmp1", root: tempRoot, name: "db-wp-ui-urIJ", addedAt: "2026-01-01T00:00:00.000Z", lastUsedAt: "2026-01-01T00:00:00.000Z" },
      ],
    }), "utf8");

    const reg = new ProjectRegistry(regFile, { ignoreTempProjects: true });
    expect(reg.list().map((p) => p.root)).toEqual([realRoot]);

    // File di disk ikut dibersihkan dari entri temp
    const saved = JSON.parse(await readFile(regFile, "utf8"));
    expect(saved.projects.map((p: { root: string }) => p.root)).toEqual([realRoot]);

    // ensure() pada path temp tidak mem-persist ke registry
    reg.ensure(anotherTemp, "db-an-e2e-v57");
    expect(reg.list().map((p) => p.root)).toEqual([realRoot]);
    const savedAfter = JSON.parse(await readFile(regFile, "utf8"));
    expect(savedAfter.projects.map((p: { root: string }) => p.root)).toEqual([realRoot]);
  });

  it("startDevBridge di Vitest tanpa projectsFile tidak menulis ke projects.json global", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "db-iso-check-"));
    dirs.push(tempRoot);
    const globalProjects = path.join(globalConfigDir(), "projects.json");
    let before = "";
    try { before = await readFile(globalProjects, "utf8"); } catch { before = ""; }

    const srv = await startDevBridge({ root: tempRoot, port: 0, tunnel: "off", withWatcher: false });
    servers.push(srv);
    await srv.close();
    servers.pop();

    let after = "";
    try { after = await readFile(globalProjects, "utf8"); } catch { after = ""; }
    expect(after).toBe(before);
  });
});
