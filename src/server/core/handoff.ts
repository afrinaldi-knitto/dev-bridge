import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Handoff sesi: ringkasan mesin dari end_task yang ditulis server ke
 * <root>/.devbridge/handoff.json (runtime state, tidak di-commit).
 * Sesi chat BARU membaca ini lewat tool get_handoff alih-alih mengulang
 * orientasi mahal dari nol. Daftar dibatasi 10 entri terakhir.
 */
export interface HandoffEntry {
  taskId: string;
  label: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  checkpointId: string | null;
  gitHead: string | null;
  touchedFiles: string[];
  verify: { ok: boolean; level: string; steps: { label: string; status: string; exitCode: number | null }[] } | null;
  autoVerify?: { status: string; ok: boolean | null; updatedAt: string | null } | null;
  guidance: string;
}

const MAX_ENTRIES = 10;

function fileOf(root: string) {
  return path.join(root, ".devbridge", "handoff.json");
}

export async function readHandoff(root: string): Promise<HandoffEntry[]> {
  try {
    const raw = JSON.parse(await readFile(fileOf(root), "utf8"));
    return Array.isArray(raw?.entries) ? raw.entries : [];
  } catch {
    return [];
  }
}

export async function appendHandoff(root: string, entry: HandoffEntry): Promise<void> {
  try {
    const existing = await readHandoff(root);
    const entries = [...existing.filter((e) => e.taskId !== entry.taskId), entry].slice(-MAX_ENTRIES);
    await mkdir(path.dirname(fileOf(root)), { recursive: true });
    await writeFile(fileOf(root), JSON.stringify({ updatedAt: new Date().toISOString(), entries }, null, 2), "utf8");
  } catch {
    /* best-effort: handoff tidak boleh menggagalkan end_task */
  }
}

export function formatHandoff(entries: HandoffEntry[]): string {
  if (!entries.length) return "Belum ada handoff. Jalankan tugas dengan begin_task -> ... -> end_task; ringkasannya akan tersimpan di sini untuk sesi chat berikutnya.";
  const latest = entries[entries.length - 1]!;
  const lines: string[] = [
    `# Handoff sesi terakhir: ${latest.label}`,
    `Selesai: ${latest.endedAt} · durasi ${Math.round(latest.durationMs / 1000)}s · checkpoint: ${latest.checkpointId ?? "(repo git)"} · HEAD: ${latest.gitHead ?? "-"}`,
    `File tersentuh (${latest.touchedFiles.length}): ${latest.touchedFiles.join(", ") || "(tidak ada)"}`,
    latest.verify
      ? `Verify ${latest.verify.level}: ${latest.verify.ok ? "HIJAU" : "BELUM HIJAU"} — ${latest.verify.steps.map((s) => `${s.label}:${s.status}`).join("; ")}`
      : "Verify pada penutupan: dilewati.",
    latest.autoVerify ? `Auto-verify server: ${latest.autoVerify.status} (ok=${latest.autoVerify.ok ?? "?"}, ${latest.autoVerify.updatedAt ?? "-"})` : "",
    `Panduan sesi itu: ${latest.guidance}`,
  ];
  if (entries.length > 1) {
    lines.push(`\nSesi sebelumnya: ${entries.slice(0, -1).map((e) => `${e.label} (${e.endedAt})`).join(" · ")}`);
  }
  return lines.filter(Boolean).join("\n");
}
