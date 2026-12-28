import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitWorktreeManager } from "../src/server/core/gitWorktrees.js";

const dirs: string[] = [];
async function repoDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "db-git-worktree-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "DevBridge Test"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "devbridge-test@example.invalid"], { cwd: dir, stdio: "pipe" });
  await writeFile(path.join(dir, "README.md"), "base\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "pipe" });
  return dir;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("GitWorktreeManager", () => {
  it("creates, lists and removes an isolated task/agent worktree without deleting its branch", async () => {
    const root = await repoDir();
    const manager = new GitWorktreeManager(root);
    const created = await manager.create({ taskId: "task-123", agentId: "oauth:agent-1" });

    expect(created.path).toContain(".devbridge-worktrees");
    expect(created.branch).toMatch(/^refs\/heads\/devbridge\/task-123\/oauth-agent-1-/);
    expect((await manager.list()).some((entry) => entry.path === created.path)).toBe(true);

    await expect(manager.remove({ path: created.path, taskId: "task-123", agentId: "oauth:other" }))
      .rejects.toMatchObject({ code: "WORKTREE_OWNER_MISMATCH" });

    const removed = await manager.remove({ path: created.path, taskId: "task-123", agentId: "oauth:agent-1" });
    expect(removed.removed).toBe(true);
    expect((await manager.list()).some((entry) => entry.path === created.path)).toBe(false);
    const branches = execFileSync("git", ["branch", "--list", "devbridge/task-123/*"], { cwd: root, encoding: "utf8" });
    expect(branches).toContain("devbridge/task-123/oauth-agent-1-");
  });

  it("refuses to create a worktree from a dirty primary checkout", async () => {
    const root = await repoDir();
    await writeFile(path.join(root, "README.md"), "uncommitted\n", "utf8");
    const manager = new GitWorktreeManager(root);
    await expect(manager.create({ taskId: "task-dirty", agentId: "oauth:agent-1" }))
      .rejects.toMatchObject({ code: "GIT_WORKTREE_DIRTY" });
  });

  it("does not force-remove a dirty worktree", async () => {
    const root = await repoDir();
    const manager = new GitWorktreeManager(root);
    const created = await manager.create({ taskId: "task-dirty-remove", agentId: "oauth:agent-1" });
    await writeFile(path.join(created.path, "README.md"), "changed in worktree\n", "utf8");
    await expect(manager.remove({ path: created.path, taskId: "task-dirty-remove", agentId: "oauth:agent-1" }))
      .rejects.toMatchObject({ code: "GIT_WORKTREE_FAILED" });
    expect((await manager.list()).some((entry) => entry.path === created.path)).toBe(true);
    expect(await readFile(path.join(created.path, "README.md"), "utf8")).toBe("changed in worktree\n");
  });

  it("rejects paths outside the managed worktree directory", async () => {
    const root = await repoDir();
    const manager = new GitWorktreeManager(root);
    await expect(manager.remove({ path: path.dirname(root), taskId: "task-1", agentId: "oauth:agent-1" }))
      .rejects.toMatchObject({ code: "PATH_DENIED" });
  });
});
