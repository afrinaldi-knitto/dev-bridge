import { describe, expect, it } from "vitest";
import { TaskRunner } from "../src/server/core/taskRunner.js";
import { EventBus } from "../src/server/util/eventBus.js";

function runner() {
  return new TaskRunner(process.cwd(), {
    ok: { cmd: process.execPath, args: ["-e", "console.log('halo')"], timeoutMs: 30_000 },
    gagal: { cmd: process.execPath, args: ["-e", "console.error('boom'); process.exit(3)"], timeoutMs: 30_000 },
    lama: { cmd: process.execPath, args: ["-e", "setTimeout(()=>console.log('selesai'), 60000)"], timeoutMs: 1_500 },
    denganArg: { cmd: process.execPath, args: ["-e", "console.log(process.argv[1])"], timeoutMs: 30_000, argsSchema: { nama: "string" } },
  }, new EventBus());
}

describe("TaskRunner", () => {
  it("exit 0 -> done dengan output", async () => {
    const r = runner();
    const out: any = await r.run("ok", {}, 10);
    expect(out.status).toBe("done");
    expect(out.exitCode).toBe(0);
    expect(out.output).toContain("halo");
  });

  it("exit non-zero -> failed", async () => {
    const r = runner();
    const out: any = await r.run("gagal", {}, 10);
    expect(out.status).toBe("failed");
    expect(out.exitCode).toBe(3);
  });

  it("task di luar allowlist ditolak", async () => {
    const r = runner();
    await expect(r.run("rm-rf", {}, 1)).rejects.toMatchObject({ code: "TASK_NOT_ALLOWED" });
  });

  it("argumen di luar argsSchema / berisi metakarakter shell ditolak", async () => {
    const r = runner();
    await expect(r.run("denganArg", { jahat: "x" }, 1)).rejects.toMatchObject({ code: "TASK_NOT_ALLOWED" });
    await expect(r.run("denganArg", { nama: "a; rm -rf /" }, 1)).rejects.toMatchObject({ code: "TASK_NOT_ALLOWED" });
  });

  it("runAdHoc tanpa allowlist: argv langsung jalan", async () => {
    const r = runner();
    const out: any = await r.runAdHoc({ cmd: process.execPath, args: ["-e", "console.log('langsung-jalan')"] }, 10);
    expect(out.status).toBe("done");
    expect(out.exitCode).toBe(0);
    expect(out.output).toContain("langsung-jalan");
    expect(out.command).toContain("langsung-jalan");
  });

  it("runAdHoc shell: pipeline shell berfungsi", async () => {
    const r = runner();
    const out: any = await r.runAdHoc({ shellCommand: "echo halo-shell" }, 10);
    expect(out.status).toBe("done");
    expect(out.output.toLowerCase()).toContain("halo-shell");
  });

  it("runAdHoc menolak cmd kosong dan NUL", async () => {
    const r = runner();
    await expect(r.runAdHoc({ cmd: "  " }, 1)).rejects.toMatchObject({ code: "TASK_NOT_ALLOWED" });
    await expect(r.runAdHoc({ cmd: process.execPath, args: ["a\0b"] }, 1)).rejects.toMatchObject({ code: "TASK_NOT_ALLOWED" });
  });

  it("job lama -> running + bisa dipoll, lalu timeout", async () => {
    const r = runner();
    const out: any = await r.run("lama", {}, 0);
    // waitSeconds=0: langsung snapshot running
    expect(out.status === "running" || out.status === "timeout").toBe(true);
    const job = r.getJob(out.job_id);
    await job!.promise;
    expect(["timeout", "failed", "done"]).toContain(job!.status);
    if (job!.status === "running") r.cancel(job!.id);
  });
});
