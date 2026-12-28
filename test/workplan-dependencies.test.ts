import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/server/util/eventBus.js";
import { WorkplanStore } from "../src/server/core/workplan.js";

const dirs: string[] = [];
async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "db-workplan-deps-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Workplan dependency scheduler", () => {
  it("only makes steps ready after all dependencies are done and claims one atomically", async () => {
    const store = new WorkplanStore(await tmpDir(), new EventBus());
    const started = await store.begin({
      label: "DAG",
      agent: "agent-a",
      steps: [
        { id: "base", title: "Base" },
        { id: "api", title: "API", dependsOn: ["base"] },
        { id: "ui", title: "UI", dependsOn: ["base"] },
        { id: "release", title: "Release", dependsOn: ["api", "ui"] },
      ],
    });
    expect(started.conflict).toBe(false);
    expect(store.listReadySteps("agent-a")).toEqual([]);

    const current = await store.claimNextStep("agent-a");
    expect(current.claimed).toBe(false);
    expect(current.step?.id).toBe("base");
    expect(current.step?.assignedAgent).toBe("agent-a");

    await store.update({ agent: "agent-a", steps: [{ id: "base", status: "done" }] });
    expect(store.listReadySteps("agent-a").map((step) => step.id)).toEqual(["api", "ui"]);

    const claimed = await store.claimNextStep("agent-a");
    expect(claimed.claimed).toBe(true);
    expect(claimed.step?.id).toBe("api");
    expect(store.listReadySteps("agent-a")).toEqual([]);

    await expect(store.claimNextStep("agent-b")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await store.update({ agent: "agent-a", steps: [{ id: "api", status: "done" }] });
    expect(store.listReadySteps("agent-a").map((step) => step.id)).toEqual(["ui"]);

    await store.update({ agent: "agent-a", steps: [{ id: "ui", status: "done" }] });
    expect(store.listReadySteps("agent-a").map((step) => step.id)).toEqual(["release"]);
    store.dispose();
  });

  it("rejects unknown dependencies and cycles without creating an active workplan", async () => {
    const store = new WorkplanStore(await tmpDir(), new EventBus());
    await expect(store.begin({
      label: "Unknown",
      steps: [{ id: "a", title: "A", dependsOn: ["missing"] }],
    })).rejects.toMatchObject({ code: "INVALID_WORKPLAN_DEPENDENCY" });
    expect(store.getActive()).toBeNull();

    await expect(store.begin({
      label: "Cycle",
      steps: [
        { id: "a", title: "A", dependsOn: ["b"] },
        { id: "b", title: "B", dependsOn: ["a"] },
      ],
    })).rejects.toMatchObject({ code: "WORKPLAN_DEPENDENCY_CYCLE" });
    expect(store.getActive()).toBeNull();
    store.dispose();
  });

  it("rolls back an invalid dependency update", async () => {
    const store = new WorkplanStore(await tmpDir(), new EventBus());
    await store.begin({
      label: "Update",
      steps: [
        { id: "a", title: "A" },
        { id: "b", title: "B" },
      ],
    });
    await expect(store.update({
      steps: [{ id: "b", dependsOn: ["missing"] }],
    })).rejects.toMatchObject({ code: "INVALID_WORKPLAN_DEPENDENCY" });
    expect(store.getActive()?.steps.find((step) => step.id === "b")?.dependsOn).toEqual([]);
    store.dispose();
  });

  it("rejects manually starting a step before its dependencies are done", async () => {
    const store = new WorkplanStore(await tmpDir(), new EventBus());
    await expect(store.begin({
      label: "Blocked start",
      steps: [
        { id: "base", title: "Base", status: "pending" },
        { id: "dependent", title: "Dependent", status: "in_progress", dependsOn: ["base"] },
      ],
    })).rejects.toMatchObject({ code: "WORKPLAN_DEPENDENCY_BLOCKED" });
    expect(store.getActive()).toBeNull();
    store.dispose();
  });

  it("rejects more than one in-progress step", async () => {
    const store = new WorkplanStore(await tmpDir(), new EventBus());
    await expect(store.begin({
      label: "Concurrent steps",
      steps: [
        { id: "a", title: "A" },
        { id: "b", title: "B", status: "in_progress" },
      ],
    })).rejects.toMatchObject({ code: "WORKPLAN_STEP_CONCURRENCY" });
    expect(store.getActive()).toBeNull();
    store.dispose();
  });
});
