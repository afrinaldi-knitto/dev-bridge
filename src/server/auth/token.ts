import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { atomicWrite } from "../core/atomicWrite.js";
import type { ExecutionModeValue, PolicyValue } from "../config/schema.js";

export function globalConfigDir(): string {
  return path.join(homedir(), ".devbridge");
}

export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function loadOrCreateToken(): Promise<string> {
  const dir = globalConfigDir();
  const file = path.join(dir, "config.json");
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (typeof raw.token === "string" && raw.token.length >= 16) return raw.token;
  } catch {
    /* belum ada / rusak → buat baru */
  }
  const token = generateToken();
  await persistGlobal({ token });
  return token;
}

export async function persistGlobal(patch: Record<string, unknown>): Promise<void> {
  const dir = globalConfigDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
  const file = path.join(dir, "config.json");
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(await readFile(file, "utf8"));
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) throw new Error("global config bukan object");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("global config rusak; perubahan tidak disimpan agar token/config tidak hilang", { cause: error });
  }
  const next = { ...cur, ...patch };
  await atomicWrite(file, JSON.stringify(next, null, 2));
  try {
    await chmod(file, 0o600);
  } catch {
    /* Windows: chmod semantics terbatas — abaikan */
  }
}

export interface ExecutionSettings {
  mode: ExecutionModeValue;
  modeConfigured: boolean;
  policyOverrides: Record<string, PolicyValue>;
  /** Daftar tool yang sudah disetujui pemilik untuk project ini (berlaku persisten sampai dicabut). */
  approvedTools: string[];
  warning?: string;
}

const DEFAULT_EXECUTION_MODE: ExecutionModeValue = "restricted-operations";
const EXECUTION_MODES = new Set<ExecutionModeValue>(["autonomous-safe", "autonomous-developer", "restricted-operations"]);
const STD_TOOL_RE = /^[a-z][a-z0-9_]{0,63}$/;
const EXT_MCP_TOOL_RE = /^mcp:[A-Za-z0-9][A-Za-z0-9_-]{0,31}:[^\x00-\x1f\s]{1,128}$/;

export function validApprovedToolKey(key: string): boolean {
  return STD_TOOL_RE.test(key) || EXT_MCP_TOOL_RE.test(key);
}

function validPolicyMap(value: unknown): value is Record<string, PolicyValue> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([k, v]) => STD_TOOL_RE.test(k) && (v === "allow" || v === "ask" || v === "deny"));
}

function validApprovedToolsMap(value: unknown): value is Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([pid, tools]) =>
    /^[a-zA-Z0-9_-]{1,128}$/.test(pid) &&
    Array.isArray(tools) &&
    tools.length <= 256 &&
    tools.every((t) => typeof t === "string" && validApprovedToolKey(t)),
  );
}

let globalWriteQueue: Promise<unknown> = Promise.resolve();
function enqueueGlobalWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = globalWriteQueue.then(fn, fn);
  globalWriteQueue = next.catch(() => {});
  return next;
}

function readGlobalConfigSync(): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(globalConfigDir(), "config.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("global config bukan object");
    return raw as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Mode + owner policy dibaca dari satu pusat konfigurasi global; nilai lama tetap dibaca untuk migrasi. */
export function loadExecutionSettings(projectId: string): ExecutionSettings {
  try {
    const raw = readGlobalConfigSync();
    if (!raw) return { mode: DEFAULT_EXECUTION_MODE, modeConfigured: false, policyOverrides: {}, approvedTools: [] };
    const execution = raw.execution;
    if (execution !== undefined && (!execution || typeof execution !== "object" || Array.isArray(execution))) {
      throw new Error("execution config invalid");
    }
    const exec = (execution ?? {}) as Record<string, unknown>;
    const projectModes = exec.projectModes;
    if (projectModes !== undefined && (!projectModes || typeof projectModes !== "object" || Array.isArray(projectModes))) {
      throw new Error("execution.projectModes invalid");
    }
    const projectMode = (projectModes as Record<string, unknown> | undefined)?.[projectId];
    const rawMode = projectMode ?? exec.defaultMode;
    const modeConfigured = rawMode !== undefined;
    const mode = rawMode === undefined ? DEFAULT_EXECUTION_MODE : EXECUTION_MODES.has(rawMode as ExecutionModeValue)
      ? rawMode as ExecutionModeValue : DEFAULT_EXECUTION_MODE;
    const legacyPolicy = raw.trustedPolicy;
    const canonicalPolicy = exec.policyOverrides;
    if (legacyPolicy !== undefined && !validPolicyMap(legacyPolicy)) throw new Error("trustedPolicy invalid");
    if (canonicalPolicy !== undefined && !validPolicyMap(canonicalPolicy)) throw new Error("execution.policyOverrides invalid");
    const rawApproved = exec.approvedTools;
    if (rawApproved !== undefined && !validApprovedToolsMap(rawApproved)) throw new Error("execution.approvedTools invalid");
    const approvedTools = [...new Set(((rawApproved as Record<string, string[]> | undefined)?.[projectId] ?? []))].sort();
    return {
      mode,
      modeConfigured: modeConfigured && EXECUTION_MODES.has(mode),
      policyOverrides: { ...((legacyPolicy as Record<string, PolicyValue> | undefined) ?? {}), ...((canonicalPolicy as Record<string, PolicyValue> | undefined) ?? {}) },
      approvedTools,
      ...((rawMode !== undefined && !EXECUTION_MODES.has(rawMode as ExecutionModeValue)) ? { warning: "Mode eksekusi global tidak valid; Restricted Operations diterapkan." } : {}),
    };
  } catch {
    return {
      mode: DEFAULT_EXECUTION_MODE,
      modeConfigured: false,
      policyOverrides: {
        write_file: "deny", str_replace: "deny", make_dir: "deny", move_path: "deny", delete_path: "deny", git_restore: "deny",
        write_binary_file: "deny", begin_binary_upload: "deny", append_binary_chunk: "deny", commit_binary_upload: "deny", abort_binary_upload: "deny",
        run_task: "deny", run_command: "deny", run_shell: "deny", run_skill_script: "deny", register_task: "deny", unregister_task: "deny", verify_project: "deny",
        acquire_file_lock: "deny", release_file_lock: "deny", resolve_file_lock_conflict: "deny", handoff_workplan: "deny",
        begin_task: "deny", update_workplan: "deny", claim_next_workplan_step: "deny", resume_task: "deny", end_task: "deny", set_agent_status: "deny",
      },
      approvedTools: [],
      warning: "Konfigurasi global rusak atau tidak valid; operasi mutasi ditolak sampai diperbaiki.",
    };
  }
}

async function readGlobalForUpdate(): Promise<Record<string, unknown>> {
  const file = path.join(globalConfigDir(), "config.json");
  try {
    const current = JSON.parse(await readFile(file, "utf8"));
    if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error("global config bukan object");
    return current as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("global config rusak; perubahan tidak disimpan agar token/config tidak hilang", { cause: error });
  }
}

async function writeGlobalConfig(next: Record<string, unknown>): Promise<void> {
  const dir = globalConfigDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* Windows ACL profil pengguna berlaku */ }
  const file = path.join(dir, "config.json");
  await atomicWrite(file, JSON.stringify(next, null, 2));
  try { await chmod(file, 0o600); } catch { /* Windows: chmod semantics terbatas */ }
}

/** Trusted owner policy is stored in the same owner-level execution config as the mode. */
export function loadTrustedPolicy(): Record<string, PolicyValue> {
  return loadExecutionSettings("").policyOverrides;
}


function readExecutionObjectForUpdate(current: Record<string, unknown>): Record<string, unknown> {
  const value = current.execution;
  if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("execution config rusak; perubahan tidak disimpan");
  const execution = (value ?? {}) as Record<string, unknown>;
  const legacy = current.trustedPolicy;
  const canonical = execution.policyOverrides;
  if (legacy !== undefined && !validPolicyMap(legacy)) throw new Error("trustedPolicy memiliki entry tidak valid; perubahan tidak disimpan");
  if (canonical !== undefined && !validPolicyMap(canonical)) throw new Error("execution.policyOverrides memiliki entry tidak valid; perubahan tidak disimpan");
  const projectModes = execution.projectModes;
  if (projectModes !== undefined && (!projectModes || typeof projectModes !== "object" || Array.isArray(projectModes))) {
    throw new Error("execution.projectModes invalid; perubahan tidak disimpan");
  }
  const rawApproved = execution.approvedTools;
  if (rawApproved !== undefined && !validApprovedToolsMap(rawApproved)) {
    throw new Error("execution.approvedTools invalid; perubahan tidak disimpan");
  }
  const approvedTools: Record<string, string[]> = {};
  for (const [pid, list] of Object.entries((rawApproved as Record<string, string[]> | undefined) ?? {})) {
    const clean = [...new Set(list)].sort();
    if (clean.length) approvedTools[pid] = clean;
  }
  return {
    ...execution,
    policyOverrides: {
      ...((legacy as Record<string, PolicyValue> | undefined) ?? {}),
      ...((canonical as Record<string, PolicyValue> | undefined) ?? {}),
    },
    projectModes: { ...((projectModes as Record<string, ExecutionModeValue> | undefined) ?? {}) },
    approvedTools,
  };
}

export async function persistExecutionMode(projectId: string, mode: ExecutionModeValue): Promise<ExecutionSettings> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) throw new Error("projectId tidak valid");
  if (!EXECUTION_MODES.has(mode)) throw new Error("mode eksekusi tidak valid");
  return enqueueGlobalWrite(async () => {
    const current = await readGlobalForUpdate();
    const execution = readExecutionObjectForUpdate(current);
    const projectModes = execution.projectModes as Record<string, ExecutionModeValue>;
    projectModes[projectId] = mode;
    const next: Record<string, unknown> = { ...current, execution: { ...execution, projectModes } };
    delete next.trustedPolicy;
    await writeGlobalConfig(next);
    const approvedMap = execution.approvedTools as Record<string, string[]>;
    return { mode, modeConfigured: true, policyOverrides: execution.policyOverrides as Record<string, PolicyValue>, approvedTools: approvedMap[projectId] ?? [] };
  });
}

export async function persistTrustedPolicy(tool: string, value: PolicyValue): Promise<Record<string, PolicyValue>> {
  if (!STD_TOOL_RE.test(tool)) throw new Error("nama policy tidak valid");
  return enqueueGlobalWrite(async () => {
    const current = await readGlobalForUpdate();
    const execution = readExecutionObjectForUpdate(current);
    const policyOverrides = { ...(execution.policyOverrides as Record<string, PolicyValue>), [tool]: value };
    const approvedMap = execution.approvedTools as Record<string, string[]>;
    // Bila pemilik secara eksplisit mengembalikan tool ke ask/deny, cabut persetujuan tersimpannya agar tidak hidup lagi saat restart.
    if (value !== "allow") {
      for (const pid of Object.keys(approvedMap)) {
        const filtered = approvedMap[pid]!.filter((t) => t !== tool);
        if (filtered.length) approvedMap[pid] = filtered;
        else delete approvedMap[pid];
      }
    }
    const next: Record<string, unknown> = { ...current, execution: { ...execution, policyOverrides, approvedTools: approvedMap } };
    delete next.trustedPolicy;
    await writeGlobalConfig(next);
    return policyOverrides;
  });
}

/** Simpan satu tool yang sudah disetujui pemilik untuk projectId tertentu (persisten antar restart). */
export async function persistApprovedTool(projectId: string, tool: string): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) throw new Error("projectId tidak valid");
  if (!validApprovedToolKey(tool)) throw new Error("nama tool persetujuan tidak valid");
  return enqueueGlobalWrite(async () => {
    const current = await readGlobalForUpdate();
    const execution = readExecutionObjectForUpdate(current);
    const approvedMap = execution.approvedTools as Record<string, string[]>;
    const nextList = [...new Set([...(approvedMap[projectId] ?? []), tool])].sort();
    approvedMap[projectId] = nextList;
    const next: Record<string, unknown> = { ...current, execution: { ...execution, approvedTools: approvedMap } };
    delete next.trustedPolicy;
    await writeGlobalConfig(next);
    return nextList;
  });
}

/** Cabut satu atau seluruh tool yang tersimpan persetujuannya untuk projectId tertentu. */
export async function revokePersistedApprovedTools(projectId: string, tool?: string): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) throw new Error("projectId tidak valid");
  if (tool !== undefined && !validApprovedToolKey(tool)) throw new Error("nama tool persetujuan tidak valid");
  return enqueueGlobalWrite(async () => {
    const current = await readGlobalForUpdate();
    const execution = readExecutionObjectForUpdate(current);
    const approvedMap = execution.approvedTools as Record<string, string[]>;
    let nextList: string[] = [];
    if (tool !== undefined) {
      nextList = (approvedMap[projectId] ?? []).filter((t) => t !== tool);
      if (nextList.length) approvedMap[projectId] = nextList;
      else delete approvedMap[projectId];
    } else {
      delete approvedMap[projectId];
    }
    const next: Record<string, unknown> = { ...current, execution: { ...execution, approvedTools: approvedMap } };
    delete next.trustedPolicy;
    await writeGlobalConfig(next);
    return nextList;
  });
}

export async function rotateToken(): Promise<string> {
  const t = generateToken();
  await persistGlobal({ token: t });
  return t;
}

export function maskToken(t: string): string {
  if (t.length <= 8) return "********";
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}
