import type { ProjectConfig } from "./schema.js";

/** Denylist default: pola terhadap path relatif POSIX. Baca `.env*`/`*.key`/`*.pem` ditolak TOTAL. */
export const DEFAULT_DENYLIST: string[] = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_rsa.*",
  "id_ed25519*",
  ".git/config",
  ".git/credentials",
];

export const DEFAULT_POLICY: Record<string, "allow" | "ask" | "deny"> = {
  get_project_info: "allow",
  list_files: "allow",
  read_file: "allow",
  search: "allow",
  get_diagnostics: "allow",
  git_status: "allow",
  git_diff: "allow",
  get_task_output: "allow",
  get_activity_log: "allow",
  list_tasks: "allow",
  write_file: "allow",
  str_replace: "allow",
  make_dir: "allow",
  move_path: "allow",
  delete_path: "ask",
  git_checkpoint: "allow",
  git_restore: "ask",
  run_task: "allow",
  cancel_task: "allow",
  write_binary_file: "allow",
  begin_binary_upload: "allow",
  append_binary_chunk: "allow",
  commit_binary_upload: "allow",
  abort_binary_upload: "allow",
  get_binary_upload_status: "allow",
  read_binary_file: "allow",
  get_file_info: "allow",
  set_agent_status: "allow",
  register_task: "allow",
  unregister_task: "allow",
  run_command: "allow",
  run_shell: "allow",
  begin_task: "allow",
  update_workplan: "allow",
  resume_task: "allow",
  end_task: "allow",
  verify_project: "allow",
  get_skill: "allow",
  review_changes: "allow",
  audit_project: "allow",
  get_handoff: "allow",
  impact_analysis: "allow",
};

export const DEFAULT_LIMITS = {
  maxReadBytes: 262_144,
  maxOutputBytes: 1_048_576,
  maxWriteBytes: 2_097_152,
  maxBinaryBytes: 67_108_864,
  maxChunkBytes: 1_048_576,
  maxBackupTotalBytes: 2_147_483_648,
};

export function defaultProjectConfig(): ProjectConfig {
  return {
    autoCheckpoint: false,
    autoVerify: true,
    securityProfile: "dev",
    oauthEnabled: true,
    tasks: {},
    policy: { ...DEFAULT_POLICY },
    limits: { ...DEFAULT_LIMITS },
    denylist: [...DEFAULT_DENYLIST],
  };
}
