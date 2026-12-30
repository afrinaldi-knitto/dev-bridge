import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkplanStore } from "../src/server/core/workplan.js";
import { EventBus } from "../src/server/util/eventBus.js";

const roots: string[] = [];
async function newStore() {
  const root = await mkdtemp(path.join(tmpdir(), "devbridge-workplan-auto-"));
  roots.push(root);
  const store = new WorkplanStore(root, new EventBus());
  await store.load();
  return store;
}
afterEach(async () => {
  vi.useRealTimers();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("Workplan otomatis", () => {
  it("dibuat saat agent mengubah file tanpa begin_task, lalu bisa diambil alih", async () => {
    const store = await newStore();
    store.recordFileChanged("src/a.ts", "oauth:a");
    const wp = store.getActive("oauth:a")!;
    expect(wp).toMatchObject({ auto: true, goal: "", touchedFiles: ["src/a.ts"] });
    expect(store.takeAutoNotice("oauth:a")).toBe(wp.id);
    expect(store.takeAutoNotice("oauth:a")).toBeNull();

    await store.update({ agent: "oauth:a", goal: "Perbaiki validasi" });
    const taken = await store.resume({ agent: "oauth:b" });
    expect(taken.workplan).toMatchObject({ id: wp.id, label: "Perbaiki validasi", assignedAgent: "oauth:b" });
    store.dispose();
  });

  it("tidak dibuat untuk perubahan dari editor UI", async () => {
    const store = await newStore();
    store.recordFileChanged("src/a.ts", "oauth:a", false);
    expect(store.activesList()).toHaveLength(0);
    store.dispose();
  });

  it("diserap oleh begin_task tanpa kehilangan id dan file tersentuh", async () => {
    const store = await newStore();
    store.recordFileChanged("src/a.ts", "oauth:a");
    const id = store.getActive("oauth:a")!.id;
    const started = await store.begin({ label: "Tugas penuh", agent: "oauth:a", steps: ["Edit"] });
    if (started.conflict) throw new Error("unexpected workplan conflict");
    expect(started.workplan).toMatchObject({ id, auto: false, label: "Tugas penuh", touchedFiles: ["src/a.ts"] });
    store.dispose();
  });

  it("mengarsipkan workplan otomatis yang lama menganggur sebelum membuat yang baru", async () => {
    const store = await newStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    store.recordFileChanged("lama.ts", "oauth:a");
    const old = store.getActive("oauth:a")!.id;
    vi.setSystemTime(Date.now() + 3 * 3600_000);
    store.recordFileChanged("baru.ts", "oauth:a");
    const next = store.getActive("oauth:a")!;
    expect(next.id).not.toBe(old);
    expect(next.touchedFiles).toEqual(["baru.ts"]);
    expect(store.snapshot().history.map((h) => h.id)).toContain(old);
    await store.flush();
    store.dispose();
  });
});
