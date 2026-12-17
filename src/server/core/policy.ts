import { randomUUID } from "node:crypto";
import { ToolError } from "./pathGuard.js";
import type { EventBus } from "../util/eventBus.js";
import type { PolicyValue } from "../config/schema.js";

export interface PendingApproval {
  id: string;
  tool: string;
  detail: string;
  requestedAt: string;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MUTATING = new Set([
  "write_file", "str_replace", "make_dir", "move_path", "delete_path",
  "git_checkpoint", "git_restore", "run_task", "cancel_task",
  "write_binary_file", "begin_binary_upload", "append_binary_chunk",
  "commit_binary_upload", "abort_binary_upload",
  "register_task", "unregister_task",
  "run_command", "run_shell",
]);

export class PolicyEngine {
  /** Kill switch: menolak semua mutasi agent seketika. */
  killSwitch = false;
  private pending = new Map<string, PendingApproval>();
  constructor(
    private policy: Record<string, PolicyValue>,
    private bus: EventBus,
  ) {}

  get(tool: string): PolicyValue {
    return this.policy[tool] ?? "allow";
  }
  set(tool: string, v: PolicyValue) {
    this.policy[tool] = v;
  }
  all() {
    return { ...this.policy };
  }

  listPending() {
    return [...this.pending.values()].map(({ id, tool, detail, requestedAt }) => ({ id, tool, detail, requestedAt }));
  }

  decide(id: string, approve: boolean): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(approve);
    this.bus.emitEvent({ type: "approval.resolved", id, decision: approve ? "approve" : "deny" });
    return true;
  }

  /** Paksa jalur approval (dipakai policy per-task, mis. install=ask, yang di luar peta policy tool). */
  async askApproval(tool: string, detail: string, timeoutMs = 45_000): Promise<void> {
    const id = randomUUID();
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
        this.bus.emitEvent({ type: "approval.resolved", id, decision: "timeout" });
      }, timeoutMs);
      this.pending.set(id, { id, tool, detail, requestedAt: new Date().toISOString(), resolve, timer });
      this.bus.emitEvent({ type: "approval.requested", id, tool, detail });
    });
    if (!approved) throw new ToolError("APPROVAL_TIMEOUT", `Aksi ${tool} tidak disetujui tepat waktu / ditolak pengguna.`, { hint: "Jelaskan alasannya ke pengguna; setelah disetujui di UI, coba lagi." });
  }

  /** Periksa policy; untuk "ask" tunggu keputusan UI (default 45 dtk). Melempar ToolError bila ditolak/timeout. */
  async check(tool: string, detail: string, timeoutMs = 45_000): Promise<void> {
    if (this.killSwitch && MUTATING.has(tool)) {
      throw new ToolError("APPROVAL_DENIED", "Kill switch aktif: semua mutasi agent ditolak.", { hint: "Matikan kill switch di UI bila ingin melanjutkan." });
    }
    const mode = this.get(tool);
    if (mode === "allow") return;
    if (mode === "deny") throw new ToolError("APPROVAL_DENIED", `Tool ${tool} dinonaktifkan oleh policy.`);
    // ask
    const id = randomUUID();
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
        this.bus.emitEvent({ type: "approval.resolved", id, decision: "timeout" });
      }, timeoutMs);
      this.pending.set(id, { id, tool, detail, requestedAt: new Date().toISOString(), resolve, timer });
      this.bus.emitEvent({ type: "approval.requested", id, tool, detail });
    });
    if (!approved) {
      throw new ToolError("APPROVAL_TIMEOUT", `Aksi ${tool} tidak disetujui tepat waktu / ditolak pengguna.`, {
        hint: "Jelaskan alasannya ke pengguna; setelah disetujui di UI, coba lagi.",
      });
    }
  }
}
