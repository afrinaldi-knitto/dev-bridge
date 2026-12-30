import { z } from "zod";

export const PolicyValue = z.enum(["allow", "ask", "deny"]);
export type PolicyValue = z.infer<typeof PolicyValue>;

export const TaskDefSchema = z.object({
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().optional(),
  parser: z.enum(["tsc", "none"]).optional(),
  policy: PolicyValue.optional(),
  description: z.string().optional(),
  // nama argumen yang boleh diteruskan caller, mis. { pattern: "string" }.
  // Nilai divalidasi ketat di TaskRunner (hanya [A-Za-z0-9._\-/ ]).
  argsSchema: z.record(z.string(), z.enum(["string"])).optional(),
  // Env tambahan proses anak; nilai "vault:NAMA" diambil dari vault lokal server (model tidak melihat nilainya).
  env: z.record(z.string(), z.string()).optional(),
});
export type TaskDef = z.infer<typeof TaskDefSchema>;

export const SecurityProfile = z.enum(["safe", "dev", "full"]);
export type SecurityProfileValue = z.infer<typeof SecurityProfile>;

/** Mode eksekusi owner-level; disimpan terpusat di ~/.devbridge/config.json. */
export const ExecutionMode = z.enum(["autonomous-safe", "autonomous-developer", "restricted-operations"]);
export type ExecutionModeValue = z.infer<typeof ExecutionMode>;

/** Satu langkah verifikasi: nama task allowlist ATAU perintah langsung. */
export const VerifyStepSchema = z.object({
  task: z.string().min(1).optional(),
  cmd: z.string().min(1).optional(),
  args: z.array(z.string()).default([]).optional(),
  parser: z.enum(["tsc", "none"]).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type VerifyStep = z.infer<typeof VerifyStepSchema>;

/** Smoke test: jalankan perintah, tunggu pola siap / URL menjawab, lalu hentikan. */
export const SmokeDefSchema = z.object({
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]).optional(),
  readyPattern: z.string().optional(),
  url: z.string().url().optional(),
  timeoutMs: z.number().int().positive().optional(),
  stopAfter: z.boolean().optional(),
});
export type SmokeDef = z.infer<typeof SmokeDefSchema>;

export const VerifyConfigSchema = z.object({
  quick: z.array(VerifyStepSchema).optional(),
  full: z.array(VerifyStepSchema).optional(),
  smoke: SmokeDefSchema.optional(),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const WorkplanConfigSchema = z.object({
  // Batas idle tanpa aktivitas MCP sebelum workplan aktif dibekukan otomatis ke status interrupted.
  idleFreezeMinutes: z.number().int().min(1).max(120).default(5),
  // Backup file inkremental otomatis terikat taskId saat ada workplan aktif.
  autoBackupOnActiveTask: z.boolean().default(true),
  // Maksimal entri riwayat workplan per project.
  maxHistory: z.number().int().min(1).max(100).default(20),
});
export type WorkplanConfig = z.infer<typeof WorkplanConfigSchema>;

export const McpServerNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/, "nama server MCP harus alfanumerik/_/- (maks 32 karakter)")
  .refine((s) => !s.includes("__"), "nama server MCP tidak boleh mengandung '__'");

const McpHttpUrlSchema = z
  .string()
  .url("URL MCP tidak valid")
  .refine((u) => {
    try {
      const proto = new URL(u).protocol;
      return proto === "http:" || proto === "https:";
    } catch {
      return false;
    }
  }, "URL MCP hanya mendukung skema http:// atau https://");

const McpBaseServerFields = {
  enabled: z.boolean().default(true).optional(),
  timeoutMs: z.number().int().min(1_000).max(180_000).optional(),
  description: z.string().max(400).optional(),
  // Metadata readOnlyHint remote tidak memberi izin; default semua tool eksternal adalah ask.
  // Pemilik dapat memilih allow secara eksplisit per server.
  readOnlyPolicy: z.enum(["allow", "ask"]).optional(),
  mutatingPolicy: z.enum(["ask", "deny"]).optional(),
  toolPolicy: z.record(z.string(), PolicyValue).optional(),
};

export const McpStdioServerSchema = z.object({
  transport: z.literal("stdio"),
  command: z.string().min(1).max(512),
  args: z.array(z.string().max(1024)).max(64).default([]).optional(),
  cwd: z.string().min(1).max(1024).optional(),
  env: z.record(z.string(), z.string().max(16_384)).optional(),
  ...McpBaseServerFields,
});

export const McpHttpServerSchema = z.object({
  transport: z.enum(["http", "sse"]),
  url: McpHttpUrlSchema,
  headers: z.record(z.string(), z.string().max(16_384)).optional(),
  // Hanya relevan untuk transport "http": fallback otomatis ke SSE bila server tidak mendukung Streamable HTTP.
  fallbackSse: z.boolean().optional(),
  ...McpBaseServerFields,
});

export const McpServerDefSchema = z.discriminatedUnion("transport", [
  McpStdioServerSchema,
  McpHttpServerSchema,
]);
export type McpServerDef = z.infer<typeof McpServerDefSchema>;

export const ProjectConfigSchema = z.object({
  // false (default): edit LANGSUNG ke file sasaran, tanpa backup otomatis.
  // true: backup per-file ke .devbridge/backups sebelum mutasi pertama per sesi.
  autoCheckpoint: z.boolean().optional(),
  // true (default): server otomatis menjalankan verify quick (ter-debounce) setelah batch edit agent.
  autoVerify: z.boolean().optional(),
  mcpToolMode: z.enum(["full", "balanced", "compact"]).optional(),
  // Pengaturan workplan & handoff per-project (<root>/.devbridge/workplan/).
  workplan: WorkplanConfigSchema.optional(),
  // Profil keamanan perintah bebas: safe (default, ketat) / dev (risky=ask) / full (legacy opt-in).
  securityProfile: SecurityProfile.optional(),
  // Profil verifikasi deterministik untuk tool verify_project (quick/full/smoke).
  verify: VerifyConfigSchema.optional(),
  // OAuth (untuk Gemini): discovery + DCR + authorization-code+PKCE.
  // false = hanya Bearer token statis / secret-path yang diterima di /mcp.
  oauthEnabled: z.boolean().optional(),
  // false: matikan jalur secret-path /mcp/<token> (token ikut terekam di log URL; default true hanya untuk kompatibilitas).
  allowSecretPath: z.boolean().optional(),
  tasks: z.record(z.string(), TaskDefSchema).default({}),
  // Definisi server MCP eksternal scope project (wajib disetujui pemilik di UI sebelum aktif).
  mcpServers: z.record(z.string(), McpServerDefSchema).optional(),
  policy: z.record(z.string(), PolicyValue).default({}),
  limits: z
    .object({
      maxReadBytes: z.number().int().positive().default(262_144),
      maxOutputBytes: z.number().int().positive().default(1_048_576),
      maxWriteBytes: z.number().int().positive().default(2_097_152),
      // Batas file BINER (gambar/audio/video dari Gemini, mis. Nano Banana/Lyria/Speech).
      // Default 64 MB total per file; naikkan (mis. 524288000 = 500 MB) di devbridge.config.json untuk video besar.
      maxBinaryBytes: z.number().int().positive().default(67_108_864),
      maxChunkBytes: z.number().int().positive().default(1_048_576),
      // Batas total ukuran .devbridge/backups; prune membuang checkpoint tertua melewati ini.
      maxBackupTotalBytes: z.number().int().positive().default(2_147_483_648),
    })
    .prefault({}),
  denylist: z.array(z.string()).optional(),
  tunnel: z
    .object({
      mode: z.enum(["quick", "named", "tailscale", "off"]).default("off"),
      name: z.string().optional(),
      hostname: z.string().optional(),
    })
    .optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const GlobalConfigSchema = z.object({
  token: z.string().optional(),
  launchKey: z.string().optional(),
  port: z.number().int().positive().optional(),
});
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;
