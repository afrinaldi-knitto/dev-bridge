import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { freshEnv } from "./commandEnv.js";
import { ToolError } from "./pathGuard.js";

export interface GitWorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  taskId?: string;
  agentSlug?: string;
}

function safeSegment(value: string, label: string): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!cleaned) throw new ToolError("INVALID_ARGS", `${label} tidak valid untuk nama worktree.`);
  return cleaned;
}

function isWithin(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class GitWorktreeManager {
  private repoRootPromise: Promise<string> | null = null;

  constructor(readonly root: string) {}

  private async git(args: string[], cwd = this.root): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile("git", args, {
        cwd,
        env: freshEnv(),
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 8_000_000,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || "Git command gagal").trim().slice(-2000);
          reject(new ToolError("GIT_WORKTREE_FAILED", detail, { args, exitCode: (error as NodeJS.ErrnoException & { code?: number }).code ?? null }));
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
  }

  private async repoRoot(): Promise<string> {
    if (!this.repoRootPromise) {
      this.repoRootPromise = this.git(["rev-parse", "--show-toplevel"]).then(({ stdout }) => path.resolve(stdout.trim()));
    }
    return this.repoRootPromise;
  }

  private managedRoot(repoRoot: string): string {
    return path.resolve(path.dirname(repoRoot), `${path.basename(repoRoot)}.devbridge-worktrees`);
  }

  async list(): Promise<GitWorktreeInfo[]> {
    const repoRoot = await this.repoRoot();
    const { stdout } = await this.git(["worktree", "list", "--porcelain"], repoRoot);
    const entries = stdout.trim().split(/\r?\n\r?\n/).filter(Boolean);
    const managedRoot = this.managedRoot(repoRoot);
    return entries.map((entry) => {
      const fields = new Map<string, string | true>();
      for (const line of entry.split(/\r?\n/)) {
        const space = line.indexOf(" ");
        if (space < 0) fields.set(line, true);
        else fields.set(line.slice(0, space), line.slice(space + 1));
      }
      const worktreePath = String(fields.get("worktree") ?? "");
      const branch = typeof fields.get("branch") === "string" ? String(fields.get("branch")) : null;
      const match = branch?.match(/^refs\/heads\/devbridge\/([^/]+)\/([^/]+)$/);
      return {
        path: worktreePath,
        head: String(fields.get("HEAD") ?? ""),
        branch,
        detached: fields.has("detached"),
        bare: fields.has("bare"),
        ...(isWithin(managedRoot, path.resolve(worktreePath)) && match
          ? { taskId: match[1], agentSlug: match[2].replace(/-[a-f0-9]{8}$/, "") }
          : {}),
      };
    });
  }

  async create(input: { taskId: string; agentId: string; baseRef?: string }): Promise<GitWorktreeInfo> {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(input.taskId)) {
      throw new ToolError("INVALID_ARGS", "task_id hanya boleh berisi huruf, angka, - dan _ (maksimal 80 karakter).");
    }
    const agentSlug = safeSegment(input.agentId, "agent_id");
    const repoRoot = await this.repoRoot();
    const { stdout: status } = await this.git(["status", "--porcelain=v1", "--untracked-files=all"], repoRoot);
    if (status.trim()) {
      throw new ToolError("GIT_WORKTREE_DIRTY", "Working tree utama masih memiliki perubahan. Amankan atau pindahkan perubahan terlebih dahulu sebelum membuat worktree.", {
        hint: "Commit, stash, atau selesaikan perubahan aktif; pembuatan worktree tidak menyalin perubahan lokal yang belum di-commit.",
      });
    }

    const baseRef = input.baseRef?.trim() || "HEAD";
    if (baseRef.length > 128 || baseRef.startsWith("-") || /[\r\n\0]/.test(baseRef)) {
      throw new ToolError("INVALID_ARGS", "base_ref tidak valid.");
    }
    const { stdout: baseSha } = await this.git(["rev-parse", "--verify", `${baseRef}^{commit}`], repoRoot);
    const taskSegment = safeSegment(input.taskId, "task_id");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
    const branch = `devbridge/${taskSegment}/${agentSlug}-${suffix}`;
    const managedRoot = this.managedRoot(repoRoot);
    const worktreePath = path.join(managedRoot, taskSegment, `${agentSlug}-${suffix}`);

    await mkdir(path.dirname(worktreePath), { recursive: true });
    await this.git(["worktree", "add", "-b", branch, worktreePath, baseSha.trim()], repoRoot);
    const created = (await this.list()).find((item) => path.resolve(item.path) === path.resolve(worktreePath));
    if (!created) throw new ToolError("GIT_WORKTREE_FAILED", "Git berhasil membuat worktree tetapi entry tidak ditemukan pada daftar worktree.");
    return { ...created, taskId: taskSegment, agentSlug };
  }

  async remove(input: { path: string; taskId: string; agentId: string }): Promise<{ removed: boolean; path: string; branch: string | null }> {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(input.taskId)) {
      throw new ToolError("INVALID_ARGS", "task_id tidak valid.");
    }
    const repoRoot = await this.repoRoot();
    const absolutePath = path.resolve(input.path);
    const managedRoot = this.managedRoot(repoRoot);
    if (!isWithin(managedRoot, absolutePath)) {
      throw new ToolError("PATH_DENIED", "Hanya worktree di direktori managed DevBridge yang dapat dihapus.");
    }
    const entry = (await this.list()).find((item) => path.resolve(item.path) === absolutePath);
    if (!entry) throw new ToolError("NOT_FOUND", "Worktree tidak ditemukan pada git worktree list.");
    const expectedPrefix = `refs/heads/devbridge/${safeSegment(input.taskId, "task_id")}/${safeSegment(input.agentId, "agent_id")}-`;
    if (!entry.branch?.startsWith(expectedPrefix)) {
      throw new ToolError("WORKTREE_OWNER_MISMATCH", "Worktree ini bukan milik agent/task yang sedang diautentikasi.");
    }
    await this.git(["worktree", "remove", absolutePath], repoRoot);
    return { removed: true, path: absolutePath, branch: entry.branch };
  }
}
