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
  argsSchema: z.record(z.enum(["string"])).optional(),
});
export type TaskDef = z.infer<typeof TaskDefSchema>;

export const ProjectConfigSchema = z.object({
  // false (default): edit LANGSUNG ke file sasaran, tanpa backup otomatis.
  // true: backup per-file ke .devbridge/backups sebelum mutasi pertama per sesi.
  autoCheckpoint: z.boolean().optional(),
  // OAuth (untuk Gemini): discovery + DCR + authorization-code+PKCE.
  // false = hanya Bearer token statis / secret-path yang diterima di /mcp.
  oauthEnabled: z.boolean().optional(),
  tasks: z.record(TaskDefSchema).default({}),
  policy: z.record(PolicyValue).default({}),
  limits: z
    .object({
      maxReadBytes: z.number().int().positive().default(262_144),
      maxOutputBytes: z.number().int().positive().default(1_048_576),
      maxWriteBytes: z.number().int().positive().default(2_097_152),
      // Batas file BINER (gambar/audio/video dari Gemini, mis. Nano Banana/Lyria/Speech).
      // Default 64 MB total per file; naikkan (mis. 524288000 = 500 MB) di devbridge.config.json untuk video besar.
      maxBinaryBytes: z.number().int().positive().default(67_108_864),
      maxChunkBytes: z.number().int().positive().default(1_048_576),
    })
    .default({}),
  denylist: z.array(z.string()).optional(),
  tunnel: z
    .object({
      mode: z.enum(["quick", "named", "off"]).default("off"),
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
