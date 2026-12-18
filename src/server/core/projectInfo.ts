import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { TaskDef } from "../config/schema.js";
import { freshEnv, resolveCommand } from "./commandEnv.js";

export function detectPackageManager(root: string): Promise<string> {
  return (async () => {
    const files: [string, string][] = [
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
      ["package-lock.json", "npm"],
    ];
    for (const [f, name] of files) {
      try {
        await stat(path.join(root, f));
        return name;
      } catch { /* lanjut */ }
    }
    return "unknown";
  })();
}

/** Allowlist task bawaan dari isi project; ditimpa devbridge.config.json bila ada. */
export async function defaultTasks(root: string): Promise<Record<string, TaskDef>> {
  const tasks: Record<string, TaskDef> = {};
  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    scripts = pkg.scripts ?? {};
  } catch { /* project non-node: tasks hanya dari config */ }

  let hasTsconfig = false;
  try {
    await stat(path.join(root, "tsconfig.json"));
    hasTsconfig = true;
  } catch { /* abaikan */ }

  const pm = await detectPackageManager(root);
  const runner = pm === "pnpm" ? "pnpm" : pm === "yarn" ? "yarn" : "npm";

  if (hasTsconfig) {
    tasks.typecheck = { cmd: resolveCmd("npx"), args: ["tsc", "--noEmit", "--pretty", "false"], timeoutMs: 180_000, parser: "tsc", description: "TypeScript typecheck (tsc --noEmit)" };
  }
  if (scripts.test) tasks.test = { cmd: resolveCmd(runner), args: runner === "npm" ? ["test", "--silent"] : ["test"], timeoutMs: 300_000, parser: "none", description: "Jalankan test suite project" };
  if (scripts.build) tasks.build = { cmd: resolveCmd(runner), args: ["run", "build"], timeoutMs: 300_000, parser: "none", description: "Build project" };
  if (scripts.lint) tasks.lint = { cmd: resolveCmd(runner), args: ["run", "lint"], timeoutMs: 120_000, parser: "none", description: "Lint project" };
  return tasks;
}

/**
 * Di Windows, `npm`/`npx` adalah `.cmd` sehingga perlu sufiks eksplisit saat spawn tanpa shell.
 * Resolve sungguhan lewat PATH+PATHEXT; fallback sufiks .cmd khusus shim yang umum.
 */
export function resolveCmd(cmd: string): string {
  if (process.platform !== "win32") return cmd;
  const resolved = resolveCommand(cmd);
  if (resolved) return resolved;
  if (/^(npm|npx|pnpm|yarn|tsc)$/.test(cmd)) return `${cmd}.cmd`;
  return cmd;
}

export async function gitInfo(root: string): Promise<{ branch: string | null; dirty: boolean; isRepo: boolean }> {
  const run = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile("git", args, { cwd: root, env: freshEnv(), windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    }).catch(() => null);
  const branch = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) return { branch: null, dirty: false, isRepo: false };
  const status = await run(["status", "--porcelain"]);
  return { branch: branch.trim(), dirty: !!status?.trim(), isRepo: true };
}

export async function gitDiff(root: string, p?: string, against?: string): Promise<string> {
  const args = ["diff", "--no-color"];
  if (against) args.push(against);
  args.push("--");
  if (p) args.push(p);
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, maxBuffer: 2_000_000, env: freshEnv(), windowsHide: true }, (err, stdout, stderr) => {
      if (err) resolve(`(git diff gagal: ${String(stderr || err.message).slice(0, 500)})`);
      else resolve(stdout);
    });
  });
}

/** Ringkasan file berubah (git diff --stat) — kecil, selalu disertakan bersama diff yang dipangkas. */
export async function gitDiffStat(root: string, p?: string, against?: string): Promise<string> {
  const args = ["diff", "--stat", "--no-color"];
  if (against) args.push(against);
  args.push("--");
  if (p) args.push(p);
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, maxBuffer: 200_000, env: freshEnv(), windowsHide: true }, (err, stdout) => resolve(err ? "" : stdout));
  });
}

export async function gitStatus(root: string): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["status", "--porcelain=v1", "--branch"], { cwd: root, maxBuffer: 1_000_000, env: freshEnv(), windowsHide: true }, (err, stdout) => {
      resolve(err ? "(bukan repo git / git tidak tersedia)" : stdout);
    });
  });
}
