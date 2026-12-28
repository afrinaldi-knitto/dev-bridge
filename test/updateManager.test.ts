import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateManager } from "../src/server/core/updateManager.js";
import { EventBus } from "../src/server/util/eventBus.js";

const roots: string[] = [];
const managers: UpdateManager[] = [];

async function makeRoot(withBuildScript = false): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "devbridge-update-mgr-"));
  roots.push(root);
  await mkdir(path.join(root, "dist/server/http"), { recursive: true });
  await mkdir(path.join(root, "dist/server/mcp"), { recursive: true });
  await writeFile(path.join(root, "dist/server/index.js"), "export const v = 1;\n", "utf8");
  if (withBuildScript) {
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "update-mgr-fixture",
      private: true,
      scripts: { build: "node build.cjs" },
    }), "utf8");
    await writeFile(path.join(root, "build.cjs"),
      "const fs=require('fs'),path=require('path');fs.mkdirSync('dist/server',{recursive:true});fs.writeFileSync('dist/server/index.js','export const built = \"'+Date.now()+'-lokal\";\\n');",
      "utf8");
  }
  return root;
}

function makeManager(root: string, opts: { busy?: () => boolean } = {}) {
  const requestRestart = vi.fn(async () => {});
  const mgr = new UpdateManager({
    root,
    bus: new EventBus(),
    getGate: () => opts.busy?.() ? { busy: true, reasons: ["test_busy"] } : { busy: false, reasons: [] },
    requestRestart,
  });
  managers.push(mgr);
  return { mgr, requestRestart };
}

afterEach(async () => {
  while (managers.length) managers.pop()!.dispose();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("UpdateManager lokal (tanpa commit Git/GitHub)", () => {
  it("check mendeteksi build lokal yang sudah selesai dan applyReady menerapkannya tanpa build ulang", async () => {
    const root = await makeRoot();
    const { mgr, requestRestart } = makeManager(root);
    mgr.setAutoApplyWhenIdle(false);

    const initial = await mgr.check();
    expect(initial.currentCommit).toBeNull();
    expect(initial.pendingApply).toBe(false);

    // Simulasikan user/agent menyelesaikan npm run build di luar UI setelah server berjalan.
    await writeFile(path.join(root, "dist/server/index.js"), "export const v = 2; // hasil build lokal baru yang lebih panjang\n", "utf8");
    const detected = await mgr.check();
    expect(detected.build.ok).toBe(true);
    expect(detected.pendingApply).toBe(true);
    expect(detected.status).toBe("ready_to_apply");
    expect(requestRestart).not.toHaveBeenCalled();

    const applied = await mgr.applyReady("test");
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(applied.pendingApply).toBe(false);
  });

  it("tombol buildAndApply langsung menerapkan dist baru tanpa npm run build ulang (tanpa package.json pun sukses)", async () => {
    const root = await makeRoot(false); // tanpa package.json: bila build ulang dipaksa pasti gagal
    let busy = false;
    const { mgr, requestRestart } = makeManager(root, { busy: () => busy });
    mgr.setAutoApplyWhenIdle(false);
    await mgr.check();

    await writeFile(path.join(root, "dist/server/index.js"), "export const v = 'hasil build sebelumnya yang sudah lengkap dan lebih panjang';\n", "utf8");
    busy = true;
    const held = await mgr.buildAndApply("ui");
    expect(held.build.ok).toBe(true);
    expect(held.pendingApply).toBe(true);
    expect(held.status).toBe("waiting_idle");
    expect(held.build.steps[0]?.name).toContain("dilewati");

    busy = false;
    const applied = await mgr.applyReady("ui");
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(applied.status).toBe("applied");
  });

  it("menjalankan npm run build sungguhan tanpa spawn EINVAL bila belum ada dist baru", async () => {
    const root = await makeRoot(true);
    const { mgr, requestRestart } = makeManager(root);
    mgr.setAutoApplyWhenIdle(false);
    await mgr.check();

    const result = await mgr.buildAndApply("test");
    expect(result.build.steps[0]?.exitCode).toBe(0);
    expect(result.build.ok).toBe(true);
    expect(result.status).toBe("applied");
    expect(requestRestart).toHaveBeenCalledTimes(1);
    const built = await readFile(path.join(root, "dist/server/index.js"), "utf8");
    expect(built).toContain("lokal");
  }, 60_000);
});
