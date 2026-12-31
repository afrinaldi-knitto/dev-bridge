import { createHash, randomUUID } from "node:crypto";
import { ToolError } from "./pathGuard.js";
import type { EventBus } from "../util/eventBus.js";
import type { ExecutionModeValue, PolicyValue, SecurityProfileValue } from "../config/schema.js";

export interface PendingApproval {
  id: string;
  tool: string;
  detail: string;
  requestedAt: string;
  expiresAt: string;
  requesterPrincipal: string;
  requesterLabel?: string;
  projectId?: string;
  projectName?: string;
  fingerprint: string;
  epoch: number;
  /** Bila true (default), persetujuan pemilik mengingat tool ini agar pemanggilan berikutnya tidak perlu persetujuan ulang. */
  remember: boolean;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RequesterInfo {
  id: string;
  label?: string;
  projectId?: string;
  projectName?: string;
}

const MUTATING = new Set([
  "write_file", "str_replace", "make_dir", "move_path", "delete_path",
  "git_checkpoint", "git_restore", "git_worktree_create", "git_worktree_remove",
  "run_task", "cancel_task",
  "write_binary_file", "begin_binary_upload", "append_binary_chunk",
  "commit_binary_upload", "abort_binary_upload",
  "register_task", "unregister_task",
  "begin_task", "update_workplan", "claim_next_workplan_step", "resume_task", "end_task", "set_agent_status",
  "acquire_file_lock", "release_file_lock", "resolve_file_lock_conflict", "handoff_workplan",
  "run_command", "run_shell", "run_skill_script", "verify_project", "inspect_ui_layout",
  "save_role", "delete_role", "attach_role",
]);

const RESTRICTED_SAFE_CONTROLS = new Set([
  "cancel_task", "abort_binary_upload", "release_file_lock", "set_agent_status",
  "git_checkpoint", "begin_task", "update_workplan", "claim_next_workplan_step",
  "resume_task", "end_task", "handoff_workplan", "acquire_file_lock", "resolve_file_lock_conflict",
]);

export function securityProfileForMode(mode: ExecutionModeValue): SecurityProfileValue {
  return mode === "autonomous-developer" ? "dev" : "safe";
}

export function policyForExecutionMode(mode: ExecutionModeValue): Record<string, PolicyValue> {
  if (mode === "restricted-operations") {
    return Object.fromEntries([...MUTATING].filter((tool) => !RESTRICTED_SAFE_CONTROLS.has(tool)).map((tool) => [tool, "ask"])) as Record<string, PolicyValue>;
  }
  // Safe/developer modes allow the execution entry points, but commandRisk remains an independent gate.
  return { run_task: "allow", run_command: "allow", run_shell: "allow" };
}

export class PolicyEngine {
  /** Kill switch: menolak semua mutasi agent seketika. */
  killSwitch = false;
  private securityEpoch = 0;
  private principalProvider: () => string = () => "unknown";
  private requesterProvider: (() => RequesterInfo) | null = null;
  private pending = new Map<string, PendingApproval>();
  /** Daftar tool yang sudah disetujui pemilik di project ini; berlaku otomatis sampai dicabut atau ditimpa deny. */
  private approvedTools: Set<string>;
  /** Persetujuan script skill per isi (nama@hash): sengaja hanya di memori, tidak masuk config global. */
  private approvedScripts = new Set<string>();
  constructor(
    private policy: Record<string, PolicyValue>,
    private bus: EventBus,
    private trustedPolicy: Record<string, PolicyValue> = {},
    private modePolicy: Record<string, PolicyValue> = {},
    initialApprovedTools: Iterable<string> = [],
  ) {
    this.approvedTools = new Set(initialApprovedTools);
  }

  private baseMode(tool: string): PolicyValue {
    // Explicit owner overrides > explicit project deny (never weakened by mode) > selected execution mode > project legacy policy.
    if (this.trustedPolicy[tool] !== undefined) return this.trustedPolicy[tool]!;
    if (this.policy[tool] === "deny") return "deny";
    return this.modePolicy[tool] ?? this.policy[tool] ?? "deny";
  }

  get(tool: string): PolicyValue {
    const base = this.baseMode(tool);
    if (base === "deny") return "deny";
    if (this.approvedTools.has(tool)) return "allow";
    return base;
  }

  set(tool: string, v: PolicyValue) {
    const hadApproved = v === "deny" && this.approvedTools.delete(tool);
    if (this.policy[tool] !== v || hadApproved) {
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

  setRequesterProvider(provider: () => RequesterInfo): void { this.requesterProvider = provider; }

  private currentRequester(): RequesterInfo {
    try {
      const r = this.requesterProvider?.();
      if (r?.id) return r;
    } catch { /* fallback ke principal provider */ }
    const id = this.principalProvider();
    return { id, label: id };
  }

  setKillSwitch(on: boolean): void {
    if (this.killSwitch === on) return;
    this.killSwitch = on;
    this.securityEpoch++;
    if (on) this.clearPendingAll();
  }
  all() {
    const out: Record<string, PolicyValue> = { ...this.policy, ...this.modePolicy, ...this.trustedPolicy };
    for (const tool of Object.keys(out)) out[tool] = this.get(tool);
    return out;
  }

  listApprovedTools(): string[] {
    return [...this.approvedTools].sort();
  }

  isToolApproved(tool: string): boolean {
    return this.approvedTools.has(tool);
  }

  revokeApprovedTool(tool: string): boolean {
    if (!this.approvedTools.delete(tool)) return false;
    this.securityEpoch++;
    this.clearPendingAll();
    return true;
  }

  clearApprovedTools(): number {
    this.approvedScripts.clear();
    const count = this.approvedTools.size;
    if (!count) return 0;
    this.approvedTools.clear();
    this.securityEpoch++;
    this.clearPendingAll();
    return count;
  }

  setModePolicy(next: Record<string, PolicyValue>): void {
    if (JSON.stringify(this.modePolicy) === JSON.stringify(next)) return;
    this.modePolicy = { ...next };
    this.securityEpoch++;
    this.clearPendingAll();
  }

  setTrusted(tool: string, v: PolicyValue): void {
    const hadApproved = v !== "allow" && this.approvedTools.delete(tool);
    if (this.trustedPolicy[tool] === v && !hadApproved) return;
    this.trustedPolicy[tool] = v;
    this.securityEpoch++;
    this.clearPendingAll();
  }

  listPending() {
    return [...this.pending.values()].map(({ id, tool, detail, requestedAt, expiresAt, requesterPrincipal, requesterLabel, projectId, projectName, fingerprint, epoch, remember }) => ({ id, tool, detail, requestedAt, expiresAt, requesterPrincipal, requesterLabel: requesterLabel ?? null, projectId: projectId ?? null, projectName: projectName ?? null, fingerprint, epoch, remember }));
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
    if (approve && p.remember && !this.killSwitch) {
      this.approvedTools.add(p.tool);
    }
    p.resolve(approve);
    this.bus.emitEvent({ type: "approval.resolved", id, decision: approve ? "approve" : "deny" });
    // Jika tool kini sudah disetujui pemilik, langsung luluskan antrean paralel lain untuk tool yang sama.
    if (approve && p.remember && !this.killSwitch) {
      for (const other of [...this.pending.values()]) {
        if (other.tool === p.tool && other.remember && other.epoch === this.securityEpoch) {
          clearTimeout(other.timer);
          this.pending.delete(other.id);
          other.resolve(true);
          this.bus.emitEvent({ type: "approval.resolved", id: other.id, decision: "approve" });
        }
      }
    }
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

  private async awaitApproval(tool: string, detail: string, timeoutMs: number, remember = true): Promise<void> {
    this.assertKillSwitch(tool);
    const approvalEpoch = this.securityEpoch;
    const requester = this.currentRequester();
    const requesterPrincipal = requester.id;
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
      this.pending.set(id, { id, tool, detail, requestedAt: requestedAt.toISOString(), expiresAt, requesterPrincipal, requesterLabel: requester.label, projectId: requester.projectId, projectName: requester.projectName, fingerprint, epoch: approvalEpoch, remember, resolve, timer });
      this.bus.emitEvent({ type: "approval.requested", id, tool, detail, requesterPrincipal, requesterLabel: requester.label, projectId: requester.projectId, projectName: requester.projectName, fingerprint, epoch: approvalEpoch, expiresAt });
    });
    if (!approved) throw new ToolError("APPROVAL_TIMEOUT", `Aksi ${tool} tidak disetujui tepat waktu / ditolak pengguna.`, { hint: "Jelaskan alasannya ke pengguna; setelah disetujui di UI, coba lagi." });
    if (approvalEpoch !== this.securityEpoch) {
      throw new ToolError("APPROVAL_DENIED", `Persetujuan ${tool} kedaluwarsa karena konfigurasi keamanan berubah. Minta persetujuan baru.`);
    }
    this.assertKillSwitch(tool);
  }

  /**
   * Jalur approval eksplisit (mis. langkah verify_project atau takeover workplan).
   * Bila `remember: true` (default) dan tool sudah pernah disetujui pemilik, langsung lolos.
   * Set `remember: false` untuk gerbang sekali pakai seperti pengambilalihan workplan agent lain.
   */
  async askApproval(tool: string, detail: string, timeoutMs = 45_000, opts: { remember?: boolean } = {}): Promise<void> {
    this.assertKillSwitch(tool);
    const remember = opts.remember ?? true;
    if (remember && this.approvedTools.has(tool)) return;
    await this.awaitApproval(tool, detail, timeoutMs, remember);
  }

  /** Script skill: policy run_skill_script, lalu approval sekali per versi skill. */
  async checkSkillScript(key: string, detail: string, timeoutMs = 45_000): Promise<void> {
    this.assertKillSwitch("run_skill_script");
    const mode = this.get("run_skill_script");
    if (mode === "deny") throw new ToolError("APPROVAL_DENIED", "Tool run_skill_script dinonaktifkan oleh policy.");
    if (mode === "allow" || this.approvedScripts.has(key)) return;
    await this.awaitApproval("run_skill_script", `${detail} [${key}]`, timeoutMs, false);
    this.approvedScripts.add(key);
  }

  /**
   * Gerbang berbasis klasifikasi risiko (commandRisk):
   * - Policy "deny" pada tool dan pola berbahaya `decision === "deny"` SELALU ditolak.
   * - Bila pemilik sudah pernah menyetujui tool ini, pemanggilan berikutnya (termasuk `ask`)
   *   langsung berjalan tanpa approval ulang, selama bukan pola berbahaya dan kill switch mati.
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
    if (this.approvedTools.has(tool)) return;
    if (decision === "ask" || mode === "ask") {
      const suffix = reasons.length ? ` (${reasons.join("; ")})` : "";
      await this.awaitApproval(tool, `${detail}${suffix}`, timeoutMs, true);
    }
  }

  /** Periksa policy; untuk "ask" tunggu keputusan UI (default 45 dtk). Melempar ToolError bila ditolak/timeout. */
  async check(tool: string, detail: string, timeoutMs = 45_000): Promise<void> {
    this.assertKillSwitch(tool);
    const mode = this.get(tool);
    if (mode === "allow") return;
    if (mode === "deny") throw new ToolError("APPROVAL_DENIED", `Tool ${tool} dinonaktifkan oleh policy.`);
    await this.awaitApproval(tool, detail, timeoutMs, true);
  }

  /**
   * Gerbang policy untuk tool MCP eksternal (`ext__<server>__<tool>`).
   * readOnlyHint berasal dari server remote dan hanya metadata informatif; bukan otorisasi.
   * - Kill switch menolak semua panggilan eksternal karena mutabilitas remote tidak dapat dibuktikan.
   * - Prioritas policy: trustedPolicy/policy per-tool -> toolPolicy[tool] -> per-server -> default ask.
   * - Bila tool eksternal sudah pernah disetujui pemilik dan bukan "deny", pemanggilan berikutnya lolos otomatis.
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
    if (this.killSwitch) {
      throw new ToolError("APPROVAL_DENIED", "Kill switch aktif: semua panggilan MCP eksternal ditolak.", {
        hint: "Matikan kill switch di UI bila ingin melanjutkan.",
      });
    }
    const perToolKey = `mcp:${opts.server}:${opts.tool}`;
    const perServerKey = `mcp:${opts.server}`;
    const mode: PolicyValue =
      this.trustedPolicy[perToolKey] ??
      this.policy[perToolKey] ??
      opts.toolPolicy?.[opts.tool] ??
      this.trustedPolicy[perServerKey] ??
      this.policy[perServerKey] ??
      (opts.readOnlyHint ? (opts.readOnlyPolicy ?? "ask") : (opts.mutatingPolicy ?? "ask"));

    if (mode === "deny") {
      throw new ToolError("APPROVAL_DENIED", `Tool MCP eksternal ${opts.server}:${opts.tool} ditolak oleh policy.`);
    }
    if (mode === "allow" || this.approvedTools.has(perToolKey)) {
      this.assertEpoch(securityEpoch);
      return;
    }
    await this.awaitApproval(perToolKey, opts.detail, opts.timeoutMs ?? 45_000, true);
    this.assertEpoch(securityEpoch);
  }
}
