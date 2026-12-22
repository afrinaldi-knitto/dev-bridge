import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/server/util/eventBus.js";
import { projectIdOf, WorkplanStore } from "../src/server/core/workplan.js";
import { CheckpointStore } from "../src/server/core/checkpoint.js";

const dirs: string[] = [];
async function tmpDir(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe("WorkplanStore — persistensi & isolasi per-project", () => {
  it("memisahkan workplan antar project berdasarkan root", async () => {
    const rootA = await tmpDir("db-wp-a-");
    const rootB = await tmpDir("db-wp-b-");
    const wpA = new WorkplanStore(rootA, new EventBus(), { projectName: "ProjectA" });
    const wpB = new WorkplanStore(rootB, new EventBus(), { projectName: "ProjectB" });
    expect(wpA.projectId).not.toBe(wpB.projectId);
    expect(projectIdOf(rootA)).toBe(wpA.projectId);

    const startedA = await wpA.begin({ label: "Fitur A", steps: ["Langkah A1", "Langkah A2"] });
    expect(startedA.conflict).toBe(false);
    expect(wpB.getActive()).toBeNull();

    await wpB.load();
    expect(wpB.getActive()).toBeNull();

    const startedB = await wpB.begin({ label: "Fitur B", steps: ["Langkah B1"] });
    expect(startedB.conflict).toBe(false);

    const snapA = wpA.snapshot();
    const snapB = wpB.snapshot();
    expect(snapA.active?.label).toBe("Fitur A");
    expect(snapB.active?.label).toBe("Fitur B");
    expect(snapA.projectName).toBe("ProjectA");
    expect(snapB.projectName).toBe("ProjectB");
    wpA.dispose();
    wpB.dispose();
  });

  it("write-ahead ke disk & recovery otomatis menjadi interrupted setelah crash/restart", async () => {
    const root = await tmpDir("db-wp-crash-");
    const s1 = new WorkplanStore(root, new EventBus(), { projectName: "CrashProj" });
    await s1.begin({ label: "Refactor OAuth", steps: ["Baca kode", "Edit handler", "Test"] });
    s1.recordFileChanged("src/oauth.ts");
    s1.recordTool("str_replace", "Mengedit src/oauth.ts", true);
    s1.recordVerify("quick", false, "typecheck:failed", [{ file: "src/oauth.ts", line: 12, message: "TS2322" }]);
    await s1.flush();
    s1.dispose();

    // Simulasi server baru start ulang setelah crash: status in_progress -> interrupted
    const s2 = new WorkplanStore(root, new EventBus(), { projectName: "CrashProj" });
    const loaded = await s2.load();
    expect(loaded.active).not.toBeNull();
    expect(loaded.active?.status).toBe("interrupted");
    expect(loaded.active?.freezeReason).toBe("server_shutdown");
    expect(loaded.active?.touchedFiles).toContain("src/oauth.ts");
    expect(loaded.active?.steps[0]?.touchedFiles).toContain("src/oauth.ts");
    expect(loaded.active?.lastDiagnostics[0]?.message).toBe("TS2322");

    // Resume menaikkan handoffCount dan mengembalikan status in_progress
    const resumed = await s2.resume({ agent: "claude" });
    expect(resumed.previousStatus).toBe("interrupted");
    expect(resumed.workplan.handoffCount).toBe(1);
    expect(resumed.workplan.status).toBe("in_progress");
    expect(resumed.workplan.lastAgent).toBe("claude");
    s2.dispose();
  });

  it("mencegah overwrite diam-diam dan mendukung forceNew yang mengarsipkan task lama", async () => {
    const root = await tmpDir("db-wp-conflict-");
    const store = new WorkplanStore(root, new EventBus(), { projectName: "ConflictProj" });
    await store.begin({ label: "Task 1", steps: ["S1"] });

    const conflict = await store.begin({ label: "Task 2" });
    expect(conflict.conflict).toBe(true);
    if (conflict.conflict) expect(conflict.active.label).toBe("Task 1");

    const forced = await store.begin({ label: "Task 2", forceNew: true });
    expect(forced.conflict).toBe(false);
    const snap = store.snapshot();
    expect(snap.active?.label).toBe("Task 2");
    expect(snap.history).toHaveLength(1);
    expect(snap.history[0]?.label).toBe("Task 1");
    expect(snap.history[0]?.status).toBe("aborted");
    store.dispose();
  });

  it("auto-capture meredaksi secret dan membatasi ukuran timeline", async () => {
    const root = await tmpDir("db-wp-redact-");
    const store = new WorkplanStore(root, new EventBus());
    await store.begin({ label: "Uji redaksi" });
    for (let i = 0; i < 30; i++) {
      store.recordTool("run_command", `cmd ${i} token=sk-secret1234567890`, true);
    }
    await store.flush();
    const raw = await readFile(path.join(root, ".devbridge", "workplan", "active.json"), "utf8");
    expect(raw).not.toContain("sk-secret1234567890");
    expect(store.getActive()?.recentTimeline.length).toBeLessThanOrEqual(20);
    store.dispose();
  });

  it("freeze menyimpan status paused/interrupted dan menyinkronkan ke handoff.json", async () => {
    const root = await tmpDir("db-wp-freeze-");
    const store = new WorkplanStore(root, new EventBus(), { projectName: "FreezeProj" });
    await store.begin({ label: "Deploy skrip", steps: ["Siapkan", "Uji"] });
    const frozen = await store.freeze("project_switch", { diffStat: "1 file changed" });
    expect(frozen?.status).toBe("paused");
    expect(frozen?.freezeReason).toBe("project_switch");
    expect(frozen?.freezeDiffStat).toContain("1 file changed");

    const handoffRaw = JSON.parse(await readFile(path.join(root, ".devbridge", "handoff.json"), "utf8"));
    expect(handoffRaw.entries.at(-1)?.label).toBe("Deploy skrip");
    store.dispose();
  });

  it("update_workplan memperbarui steps, decisions, dan nextAction serta arsip saat aborted", async () => {
    const root = await tmpDir("db-wp-upd-");
    const store = new WorkplanStore(root, new EventBus());
    await store.begin({ label: "Build modul", steps: ["Desain", "Kode", "Uji"] });
    const u1 = await store.update({
      steps: [{ id: "s1", status: "done", note: "Skema selesai" }, { id: "s2", status: "in_progress" }],
      decisions: ["Pakai atomicWrite"],
      nextAction: "Implementasikan parser",
    });
    expect(u1.newlyDoneStepIds).toEqual(["s1"]);
    expect(u1.workplan.decisions).toEqual(["Pakai atomicWrite"]);
    expect(u1.workplan.nextAction).toBe("Implementasikan parser");

    const u2 = await store.update({ status: "aborted" });
    expect(u2.archived).toBe(true);
    expect(store.getActive()).toBeNull();
    expect(store.snapshot().history[0]?.status).toBe("aborted");
    store.dispose();
  });
});

describe("CheckpointStore — checkpoint berlapis untuk workplan", () => {
  it("ensureTaskCheckpoint menjaga isi asli file dalam satu checkpoint per taskId", async () => {
    const root = await tmpDir("db-cp-task-");
    const fileA = path.join(root, "a.txt");
    const fileB = path.join(root, "b.txt");
    await writeFile(fileA, "awal-A", "utf8");
    await writeFile(fileB, "awal-B", "utf8");

    const store = new CheckpointStore(root);
    const id1 = await store.ensureTaskCheckpoint("task-123", "s1", "a.txt", fileA);
    await writeFile(fileA, "ubah-A", "utf8");
    const id2 = await store.ensureTaskCheckpoint("task-123", "s2", "b.txt", fileB);
    await writeFile(fileB, "ubah-B", "utf8");
    expect(id1).toBe(id2); // tidak terpecah jendela 30 detik

    await store.restore(id1);
    expect(await readFile(fileA, "utf8")).toBe("awal-A");
    expect(await readFile(fileB, "utf8")).toBe("awal-B");
  });

  it("backupFileList membuat snapshot delta (baseline/milestone/freeze) yang aman direstore", async () => {
    const root = await tmpDir("db-cp-delta-");
    const fileA = path.join(root, "src.ts");
    await writeFile(fileA, "const v = 1;", "utf8");
    const store = new CheckpointStore(root);

    const ms = await store.backupFileList(["src.ts"], { taskId: "task-1", stepId: "s1", kind: "milestone", label: "Step 1 hijau" });
    expect(ms.files).toBe(1);
    await writeFile(fileA, "const v = 999;", "utf8");

    const m = await store.readManifest(ms.id);
    expect(m.kind).toBe("milestone");
    expect(m.taskId).toBe("task-1");
    expect(m.stepId).toBe("s1");

    await store.restore(ms.id);
    expect(await readFile(fileA, "utf8")).toBe("const v = 1;");
  });
});
