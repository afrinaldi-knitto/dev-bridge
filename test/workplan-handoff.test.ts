import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkplanStore } from "../src/server/core/workplan.js";
import { EventBus } from "../src/server/util/eventBus.js";

const roots: string[] = [];
async function root() {
  const value = await mkdtemp(path.join(tmpdir(), "devbridge-workplan-handoff-"));
  roots.push(value);
  return value;
}
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("Workplan assignment and handoff", () => {
  it("mempertahankan konteks, memindahkan assignment, dan menolak tulis dari agent lama setelah handoff", async () => {
    const store = new WorkplanStore(await root(), new EventBus());
    const started = await store.begin({ label: "Implement auth", agent: "oauth:claude", steps: ["Edit", "Test"] });
    if (started.conflict) throw new Error("unexpected workplan conflict");
    expect(started.workplan.createdByAgent).toBe("oauth:claude");
    expect(started.workplan.assignedAgent).toBe("oauth:claude");

    const handed = await store.handoff({
      taskId: started.workplan.id,
      fromAgent: "oauth:claude",
      toAgent: "oauth:gemini",
      note: "Lanjutkan review dan test",
    });
    expect(handed.status).toBe("paused");
    expect(handed.assignedAgent).toBe("oauth:gemini");
    expect(handed.assignmentHistory?.at(-1)?.fromAgent).toBe("oauth:claude");

    const resumed = await store.resume({ taskId: handed.id, agent: "oauth:gemini" });
    expect(resumed.workplan.status).toBe("in_progress");
    expect(resumed.workplan.handoffCount).toBe(1);

    await expect(store.update({ taskId: handed.id, agent: "oauth:claude", nextAction: "override" })).rejects.toThrow(/ditugaskan/);
    const updated = await store.update({ taskId: handed.id, agent: "oauth:gemini", nextAction: "Selesaikan test" });
    expect(updated.workplan.nextAction).toBe("Selesaikan test");
    const completed = await store.complete({ taskId: handed.id, agent: "oauth:gemini", guidance: "Done" });
    expect(completed.status).toBe("completed");
    store.dispose();
  });

  it("mengambil alih assignment lama yang belum memiliki principal autentikasi", async () => {
    const store = new WorkplanStore(await root(), new EventBus());
    const started = await store.begin({ label: "Legacy task", agent: "chatgpt" });
    if (started.conflict) throw new Error("unexpected workplan conflict");
    const resumed = await store.resume({ taskId: started.workplan.id, agent: "static:shared" });
    expect(resumed.workplan.assignedAgent).toBe("static:shared");
    expect(resumed.workplan.assignmentHistory?.at(-1)?.note).toContain("Migrasi assignment legacy");
    store.dispose();
  });

  it("resume mengambil alih workplan in_progress tanpa task_id maupun persetujuan", async () => {
    const store = new WorkplanStore(await root(), new EventBus());
    const started = await store.begin({ label: "Tugas agent lama", agent: "oauth:dyn_owner_lama", steps: ["Langkah A", "Langkah B"] });
    if (started.conflict) throw new Error("unexpected workplan conflict");

    await expect(store.handoff({ taskId: started.workplan.id, fromAgent: "oauth:agent_baru", toAgent: "oauth:agent_baru" })).rejects.toThrow(/WORKPLAN_ASSIGNED|Hanya agent/);

    const taken = await store.resume({ agent: "oauth:agent_baru" });
    expect(taken.workplan.assignedAgent).toBe("oauth:agent_baru");
    expect(taken.workplan.createdByAgent).toBe("oauth:dyn_owner_lama");
    expect(taken.workplan.steps.map((s) => s.title)).toEqual(["Langkah A", "Langkah B"]);
    expect(taken.workplan.assignmentHistory?.at(-1)).toMatchObject({ fromAgent: "oauth:dyn_owner_lama", toAgent: "oauth:agent_baru" });

    await store.update({ taskId: taken.workplan.id, agent: "oauth:agent_baru", status: "in_progress", nextAction: "Lanjut dari checkpoint" });
    const done = await store.complete({ taskId: taken.workplan.id, agent: "oauth:agent_baru", guidance: "Selesai oleh pengganti" });
    expect(done.status).toBe("completed");
    store.dispose();
  });

  it("menolak takeover bila agent masih memegang workplan lain, agar tidak hilang", async () => {
    const store = new WorkplanStore(await root(), new EventBus());
    const a = await store.begin({ label: "Tugas A", agent: "oauth:a" });
    const b = await store.begin({ label: "Tugas B", agent: "oauth:b" });
    if (a.conflict || b.conflict) throw new Error("unexpected workplan conflict");
    await expect(store.resume({ taskId: a.workplan.id, agent: "oauth:b" })).rejects.toThrow(/masih memegang/);
    expect(store.activesList()).toHaveLength(2);
    store.dispose();
  });

  it("allowReassign memungkinkan caller menjadi tujuan takeover dan mencatat pemegang lama di history", async () => {
    const store = new WorkplanStore(await root(), new EventBus());
    const started = await store.begin({ label: "Owner recovery", agent: "oauth:dyn_mati", steps: ["Edit"] });
    if (started.conflict) throw new Error("unexpected workplan conflict");

    const reassigned = await store.handoff({
      taskId: started.workplan.id,
      fromAgent: "oauth:agent_baru",
      toAgent: "oauth:agent_baru",
      note: "User meminta saya mengambil alih",
      allowReassign: true,
    });
    expect(reassigned.assignedAgent).toBe("oauth:agent_baru");
    expect(reassigned.assignmentHistory?.at(-1)?.fromAgent).toBe("oauth:dyn_mati");
    expect(reassigned.assignmentHistory?.at(-1)?.note).toContain("diambil alih");
    store.dispose();
  });
});
