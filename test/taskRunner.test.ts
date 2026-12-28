import { describe, expect, it } from "vitest";
import { TaskRunner, cleanEnv } from "../src/server/core/taskRunner.js";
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

  it("snapshot pada output >8000 char menyertakan head dan tail sekaligus, dan since>0 tetap bisa paging", async () => {
    const r = runner();
    const script = [
      "console.log('HEAD_ROOT_CAUSE_ERROR');",
      "console.log('M'.repeat(12000));",
      "console.log('TAIL_FINAL_SUMMARY');",
    ].join(" ");
    const out: any = await r.runAdHoc({ cmd: process.execPath, args: ["-e", script] }, 10);
    expect(out.status).toBe("done");
    expect(out.truncated).toBe(true);
    expect(out.output).toContain("HEAD_ROOT_CAUSE_ERROR");
    expect(out.output).toContain("TAIL_FINAL_SUMMARY");
    expect(out.output).toContain("since=2500");

    // Paging eksplisit dari since=2500 tetap mengembalikan potongan tengah secara berurutan.
    const job = r.getJob(out.job_id)!;
    const mid = r.snapshot(job, 2500);
    expect(mid.output.length).toBeGreaterThan(0);
    expect(mid.output).toContain("MMMM");
    expect(mid.nextOffset).toBeGreaterThan(2500);
  });

  it("cleanEnv meneruskan direktori profil/konfigurasi (case-insensitive) tetapi tetap membuang secret", () => {
    const out = cleanEnv({
      PATH: "C:\\Windows\\System32",
      AppData: "C:\\Users\\demo\\AppData\\Roaming",
      LocalAppData: "C:\\Users\\demo\\AppData\\Local",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\demo",
      USERPROFILE: "C:\\Users\\demo",
      ProgramData: "C:\\ProgramData",
      ProgramFiles: "C:\\Program Files",
      XDG_CONFIG_HOME: "/home/demo/.config",
      GH_CONFIG_DIR: "/home/demo/.config/gh",
      GH_HOST: "github.com",
      GH_TOKEN: "should-strip",
      GITHUB_TOKEN: "should-strip",
      MY_API_KEY: "should-strip",
      APP_SECRET: "should-strip",
      AWS_ACCESS_KEY_ID: "should-strip",
      CUSTOM_UNLISTED: "should-strip",
    });

    expect(out.AppData).toBe("C:\\Users\\demo\\AppData\\Roaming");
    expect(out.LocalAppData).toBe("C:\\Users\\demo\\AppData\\Local");
    expect(out.HOMEDRIVE).toBe("C:");
    expect(out.HOMEPATH).toBe("\\Users\\demo");
    expect(out.USERPROFILE).toBe("C:\\Users\\demo");
    expect(out.ProgramData).toBe("C:\\ProgramData");
    expect(out.ProgramFiles).toBe("C:\\Program Files");
    expect(out.XDG_CONFIG_HOME).toBe("/home/demo/.config");
    expect(out.GH_CONFIG_DIR).toBe("/home/demo/.config/gh");
    expect(out.GH_HOST).toBe("github.com");

    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.MY_API_KEY).toBeUndefined();
    expect(out.APP_SECRET).toBeUndefined();
    expect(out.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(out.CUSTOM_UNLISTED).toBeUndefined();
  });
});
