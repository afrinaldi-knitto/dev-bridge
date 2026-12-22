import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../src/server/core/agentRegistry.js";
import { EventBus } from "../src/server/util/eventBus.js";

const roots: string[] = [];
async function root() {
  const value = await mkdtemp(path.join(tmpdir(), "devbridge-agents-"));
  roots.push(value);
  return value;
}
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("AgentRegistry", () => {
  it("mengisolasi principal paralel dan menyimpan status/riwayat masing-masing", async () => {
    const dir = await root();
    const bus = new EventBus();
    const events: string[] = [];
    bus.subscribe((event) => { if (event.type === "agents.updated") events.push("updated"); });
    const agents = new AgentRegistry(dir, bus);

    await Promise.all([
      agents.withAgent({ id: "oauth:claude", label: "Claude" }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(agents.current().id).toBe("oauth:claude");
        agents.setStatus("Review kode", "testing");
        agents.recordTool("read_file", "Membaca source", true);
      }),
      agents.withAgent({ id: "oauth:gemini", label: "Gemini" }, async () => {
        expect(agents.current().id).toBe("oauth:gemini");
        agents.setStatus("Analisis", "reading");
        agents.recordTool("search", "Mencari simbol", true);
      }),
    ]);

    const list = agents.list();
    expect(list.map((x) => x.id).sort()).toEqual(["oauth:claude", "oauth:gemini"]);
    expect(list.find((x) => x.id === "oauth:claude")?.history.at(-1)?.tool).toBe("read_file");
    expect(list.find((x) => x.id === "oauth:gemini")?.history.at(-1)?.tool).toBe("search");
    expect(events.length).toBeGreaterThan(0);

    await agents.flush();
    const restored = new AgentRegistry(dir);
    expect(restored.list()).toHaveLength(2);
    expect(restored.list().find((x) => x.id === "oauth:gemini")?.history.at(-1)?.tool).toBe("search");
    agents.dispose();
    restored.dispose();
  });

  it("menggunakan principal bersama untuk bearer statis yang tidak membedakan client", async () => {
    const agents = new AgentRegistry(await root());
    expect(agents.current().id).toBe("static:shared");
    agents.dispose();
  });
});
