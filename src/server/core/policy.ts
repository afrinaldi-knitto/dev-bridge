import { createHash, randomUUID } from "node:crypto";
import { ToolError } from "./pathGuard.js";
import type { EventBus } from "../util/eventBus.js";
import type { PolicyValue } from "../config/schema.js";

export interface PendingApproval {
  id: string;
  tool: string;
  detail: string;
  requestedAt: string;
  expiresAt: string;
  requesterPrincipal: string;
  fingerprint: string;
  epoch: number;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MUTATING = new Set([
  "write_file", "str_replace", "make_dir", "move_path", "delete_path",
  "git_checkpoint", "git_restore", "run_task", "cancel_task",
  "write_binary_file", "begin_binary_upload", "append_binary_chunk",
  "commit_binary_upload", "abort_binary_upload",
  "register_task", "unregister_task", "git_restore",
  "begin_task", "update_workplan", "resume_task", "end_task", "set_agent_status",
  "acquire_file_lock", "release_file_lock", "resolve_file_lock_conflict", "handoff_workplan",
  "run_command", "run_shell", "verify_project",
]);

export class PolicyEngine {
  /** Kill switch: menolak semua mutasi agent seketika. */
  killSwitch = false;
  private securityEpoch = 0;
  private principalProvider: () => string = () => "unknown";
  private pending = new Map<string, PendingApproval>();
  constructor(
    private policy: Record<string, PolicyValue>,
    private bus: EventBus,
    private trustedPolicy: Record<string, PolicyValue> = {},
  ) {}

  get(tool: string): PolicyValue {
    // Unknown actions fail closed; only explicitly classified tools receive a policy.
    return this.trustedPolicy[tool] ?? this.policy[tool] ?? "deny";
  }
  set(tool: string, v: PolicyValue) {
    if (this.policy[tool] !== v) {
      this.policy[tool] = v;
      this.securityEpoch++;
      this.clearPendingAll();
    }
  }

  /** Monotonically invalidates approvals whenever trusted security state changes. */
  get epoch(): number { return this.securityEpoch; }

  assertEpoch(expected: number): void {
    if (expected !== this.securityEpoch) throw new ToolError("APPROVAL_DENIED", "Security epoch berubah sebelum aksi dijalankan; minta approval baru.");
  }

  setPrincipalProvider(provider: () => string): void { this.principalProvider = provider; }

  setKillSwitch(on: boolean): void {
    if (this.killSwitch === on) return;
    this.killSwitch = on;
    this.securityEpoch++;
    if (on) this.clearPendingAll();
  }
  all() {
    return { ...this.policy, ...this.trustedPolicy };
  }

  setTrusted(tool: string, v: PolicyValue): void {
    if (this.trustedPolicy[tool] === v) return;
    this.trustedPolicy[tool] = v;
    this.securityEpoch++;
    this.clearPendingAll();
  }

  listPending() {
    return [...this.pending.values()].map(({ id, tool, detail, requestedAt, expiresAt, requesterPrincipal, fingerprint, epoch }) => ({ id, tool, detail, requestedAt, expiresAt, requesterPrincipal, fingerprint, epoch }));
  }

  /** Tolak (gagalkan) SEMUA approval yang sedang menunggu — dipakai tombol Bersihkan di UI. */
  clearPendingAll(): number {
    const all = [...this.pending.values()];
    for (const p of all) {
      clearTimeout(p.timer);
      this.pending.delete(p.id);
      this.bus.emitEvent({ type: "approval.resolved", id: p.id, decision: "deny" });
      p.resolve(false);
    }
    return all.length;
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

  /** Ganti seluruh peta policy sekaligus (live-reload config). */
  replaceAll(policy: Record<string, PolicyValue>) {
    const before = JSON.stringify(this.policy);
    const after = JSON.stringify(policy);
    if (before === after) return;
    for (const k of Object.keys(this.policy)) delete this.policy[k];
    Object.assign(this.policy, policy);
    this.securityEpoch++;
    this.clearPendingAll();
  }

  private assertKillSwitch(tool: string) {
    const base = tool.split(":")[0]!;
    if (this.killSwitch && MUTATING.has(base)) {
      throw new ToolError("APPROVAL_DENIED", "Kill switch aktif: semua mutasi agent ditolak.", { hint: "Matikan kill switch di UI bila ingin melanjutkan." });
    }
  }

  private async awaitApproval(tool: string, detail: string, timeoutMs: number): Promise<void> {
    this.assertKillSwitch(tool);
    const approvalEpoch = this.securityEpoch;
    const requesterPrincipal = this.principalProvider();
    const fingerprint = createHash("sha256").update(`${requesterPrincipal}\\0${tool}\\0${detail}\\0${approvalEpoch}`).digest("hex");
    const id = randomUUID();
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
        this.bus.emitEvent({ type: "approval.resolved", id, decision: "timeout" });
      }, timeoutMs);
      const requestedAt = new Date();
      const expiresAt = new Date(requestedAt.getTime() + timeoutMs).toISOString();
      this.pending.set(id, { id, tool, detail, requestedAt: requestedAt.toISOString(), expiresAt, requesterPrincipal, fingerprint, epoch: approvalEpoch, resolve, timer });
      this.bus.emitEvent({ type: "approval.requested", id, tool, detail, requesterPrincipal, fingerprint, epoch: approvalEpoch, expiresAt });
    });
    if (!approved) throw new ToolError("APPROVAL_TIMEOUT", `Aksi ${tool} tidak disetujui tepat waktu / ditolak pengguna.`, { hint: "Jelaskan alasannya ke pengguna; setelah disetujui di UI, coba lagi." });
    if (approvalEpoch !== this.securityEpoch) {
      throw new ToolError("APPROVAL_DENIED", `Persetujuan ${tool} kedaluwarsa karena konfigurasi keamanan berubah. Minta persetujuan baru.`);
    }
    this.assertKillSwitch(tool);
  }

  /** Paksa jalur approval (dipakai policy per-task, mis. install=ask, yang di luar peta policy tool). */
  async askApproval(tool: string, detail: string, timeoutMs = 45_000): Promise<void> {
    this.assertKillSwitch(tool);
    await this.awaitApproval(tool, detail, timeoutMs);
  }

  /**
   * Gerbang berbasis klasifikasi risiko (commandRisk): pola deny selalu ditolak,
   * pola ask selalu menunggu approval di UI — keduanya mengesampingkan policy
   * "allow" pada peta tool. Policy "deny" pada tool tetap menang di atas segalanya.
   */
  async checkWithRisk(tool: string, detail: string, decision: "allow" | "ask" | "deny", reasons: string[] = [], timeoutMs = 45_000): Promise<void> {
    this.assertKillSwitch(tool);
    const mode = this.get(tool);
    if (mode === "deny") throw new ToolError("APPROVAL_DENIED", `Tool ${tool} dinonaktifkan oleh policy.`);
    if (decision === "deny") {
      throw new ToolError("APPROVAL_DENIED", `Perintah ditolak karena pola berbahaya: ${reasons.join("; ") || "deny"}`, {
        hint: "Perintah ini tidak dijalankan dalam profil keamanan saat ini. Pecah menjadi langkah yang lebih aman, atau pemilik dapat menaikkan securityProfile di devbridge.config.json.",
      });
    }
    if (decision === "ask" || mode === "ask") {
      const suffix = reasons.length ? ` (${reasons.join("; ")})` : "";
      await this.awaitApproval(tool, `${detail}${suffix}`, timeoutMs);
    }
  }

  /** Periksa policy; untuk "ask" tunggu keputusan UI (default 45 dtk). Melempar ToolError bila ditolak/timeout. */
  async check(tool: string, detail: string, timeoutMs = 45_000): Promise<void> {
    this.assertKillSwitch(tool);
    const mode = this.get(tool);
    if (mode === "allow") return;
    if (mode === "deny") throw new ToolError("APPROVAL_DENIED", `Tool ${tool} dinonaktifkan oleh policy.`);
    await this.awaitApproval(tool, detail, timeoutMs);
  }

  /**
   * Gerbang policy untuk tool MCP eksternal (`ext__<server>__<tool>`).
   * - Kill switch menolak semua tool eksternal non-readOnly.
   * - Prioritas policy: mcp:<server>:<tool> -> toolPolicy[tool] -> mcp:<server> -> default (readOnlyHint ? allow : ask).
   */
  async checkExternalMcp(opts: {
    server: string;
    tool: string;
    readOnlyHint: boolean;
    readOnlyPolicy?: "allow" | "ask";
    mutatingPolicy?: "ask" | "deny";
    toolPolicy?: Record<string, PolicyValue>;
    detail: string;
    timeoutMs?: number;
  }): Promise<void> {
    const securityEpoch = this.securityEpoch;
    if (this.killSwitch && !opts.readOnlyHint) {
      throw new ToolError("APPROVAL_DENIED", "Kill switch aktif: panggilan mutasi MCP eksternal ditolak.", {
        hint: "Matikan kill switch di UI bila ingin melanjutkan.",
      });
    }
    const perToolKey = `mcp:${opts.server}:${opts.tool}`;
    const perServerKey = `mcp:${opts.server}`;
    const mode: PolicyValue =
      this.policy[perToolKey] ??
      opts.toolPolicy?.[opts.tool] ??
      this.policy[perServerKey] ??
      (opts.readOnlyHint ? (opts.readOnlyPolicy ?? "allow") : (opts.mutatingPolicy ?? "ask"));

    if (mode === "allow") {
      this.assertEpoch(securityEpoch);
      return;
    }
    if (mode === "deny") {
      throw new ToolError("APPROVAL_DENIED", `Tool MCP eksternal ${opts.server}:${opts.tool} ditolak oleh policy.`);
    }
    await this.awaitApproval(`mcp:${opts.server}:${opts.tool}`, opts.detail, opts.timeoutMs ?? 45_000);
    this.assertEpoch(securityEpoch);
  }
}
