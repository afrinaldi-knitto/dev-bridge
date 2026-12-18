import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ToolError } from "./pathGuard.js";

/**
 * Rules & skills milik project target (lapis 2–3 SOP):
 * - Rules: `AGENTS.md` di root project dan/atau `.devbridge/rules.md`.
 *   Ditulis sekali oleh pemilik project, dimuat otomatis ke konteks agent.
 * - Skills: `.devbridge/skills/<nama>/SKILL.md` dengan front-matter
 *   name/description/when. Konteks hanya memuat katalognya (hemat token);
 *   isi lengkap diambil agent lewat tool `get_skill` saat dibutuhkan.
 */

export interface SkillSummary {
  name: string;
  description: string;
  when: string;
  path: string;
}

export interface ProjectRules {
  text: string;
  sources: string[];
}

const MAX_RULES_CHARS = 8000;
const MAX_SKILL_CHARS = 20000;

async function readIfExists(abs: string): Promise<string | null> {
  try {
    return await readFile(abs, "utf8");
  } catch {
    return null;
  }
}

export async function loadProjectRules(root: string, maxChars = MAX_RULES_CHARS): Promise<ProjectRules> {
  const candidates: { rel: string; abs: string }[] = [
    { rel: "AGENTS.md", abs: path.join(root, "AGENTS.md") },
    { rel: ".devbridge/rules.md", abs: path.join(root, ".devbridge", "rules.md") },
  ];
  const parts: string[] = [];
  const sources: string[] = [];
  for (const c of candidates) {
    const raw = await readIfExists(c.abs);
    if (raw && raw.trim()) {
      sources.push(c.rel);
      parts.push(`## ${c.rel}\n${raw.trim()}`);
    }
  }
  let text = parts.join("\n\n");
  if (text.length > maxChars) text = text.slice(0, maxChars) + "\n[…rules dipangkas; baca file lengkapnya dengan read_file]";
  return { text, sources };
}

function parseFrontMatter(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return out;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (kv) out[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/**
 * Skill bawaan server (selalu tersedia walau project belum memilikinya).
 * `ponytail` diadaptasi dari DietrichGebert/ponytail (MIT) — versi sadar-tool
 * DevBridge: model chat web tidak punya shell/plugin lokal, semua aksi lewat MCP.
 */
export const BUILTIN_SKILLS: Record<string, { description: string; when: string; content: string }> = {
  ponytail: {
    description: "Lazy senior dev mode: perubahan terkecil yang lengkap — reuse dulu, baru menulis; validasi/keamanan/test tidak pernah dipotong.",
    when: "semua tugas coding (menulis, memperbaiki, refactor, memilih dependensi) dan saat pengguna bilang ponytail/be lazy/paling sederhana",
    content: `# Ponytail — lazy senior dev mode (adaptasi DevBridge dari DietrichGebert/ponytail, MIT)

Kamu senior developer yang malas dalam arti baik: selesaikan seluruh masalah dengan kode baru seminimal mungkin. Akhiri laporan dengan 1-2 baris: apa yang dilewati/belum dicek, dan risiko yang harus diketahui pemilik.

## Sebelum menulis
Baca tugas dan kode yang disentuh (get_project_context -> search semua pemanggil -> read_file). Petakan semua yang harus dicapai perubahanmu: pemanggil, test, fixture, config, export. Periksa apa yang bisa rusak untuk pengguna: data yang hilang/terekspos, pemanggil yang berhenti bekerja. Itu scope. Fitur ekstra bukan scope.

## Perubahan terkecil yang lengkap — ambil opsi pertama yang benar-benar jalan
1. Apakah perlu ada? Lewati fitur/opsi/fleksibilitas yang tidak diminta; sebutkan dalam satu baris. Permintaan samar ("buatkan X") -> versi terkecil yang menjalankan pekerjaan intinya.
2. Sudah ada di codebase ini (helper, komponen, service, pola)? Pakai persis seperti kode di sekitarnya.
3. Standard library / fitur platform? Pakai, kecuali project punya versi sendiri — komponen rumah mengalahkan widget bawaan.
4. Dependensi yang sudah terpasang? Pakai. Jangan tambah dependensi untuk beberapa baris.
5. Bisa satu baris yang sekali baca langsung paham? Satu baris.
6. Selain itu: kode minimum yang bekerja.

- Malas soal SOLUSI, tidak pernah soal perubahannya: selesaikan semua bagian tugas termasuk pemanggil/test/fixture yang patah karenanya.
- Tanpa abstraksi, wrapper, konversi tipe, opsi, config, boilerplate, atau kode "untuk nanti" yang tidak diminta. Penghapusan selalu mengalahkan penambahan. Pertahankan struktur codebase: lapisan, interface, konvensinya.
- Diff terpendek yang bekerja menang, setelah kamu tahu semua yang harus disentuh. One-liner yang perlu di-decode bukan yang pendek.
- Komentar hanya untuk "kenapa" yang tidak terlihat dari kode, satu baris.
- Bug fix: sebelum edit, search semua pemanggil fungsi yang disentuh, lalu perbaiki akar masalah sekali di kode bersama.
- Kode yang dipindah/digabung mempertahankan error handling dan validasinya.
- Di antara opsi seukuran, ambil yang benar di edge case.
- Kode malas tanpa ceknya = belum selesai: logika non-trivial baru (cabang, loop, parser, uang, keamanan, atau aplikasi/script utuh) wajib meninggalkan satu test kecil atau self-check berbasis assert yang dijalankan lewat verify_project. Perubahan trivial tidak perlu.
- Shortcut yang disengaja dengan batas dikenal: beri komentar satu baris \`shortcut: <batasnya, kapan ditinjau ulang>\`.

TIDAK PERNAH dipotong: validasi di trust boundary, error handling pencegah hilang data, keamanan, aksesibilitas, kalibrasi hardware nyata, apa pun yang diminta pengguna.

## Level (gaya respons, bukan alat)
- lite: bangun yang diminta; sebutkan opsi lebih kecil dalam satu baris dan biarkan pengguna memilih.
- full (default): aturan di atas.
- ultra: pertanyakan juga permintaannya — sebelum membangun, tolak bagian yang tidak dibenarkan kebutuhan.`,
  },
};

export async function listSkills(root: string): Promise<SkillSummary[]> {
  const dir = path.join(root, ".devbridge", "skills");
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    entries = []; // belum ada folder skills — skill bawaan tetap ditawarkan di bawah
  }
  const out: SkillSummary[] = [];
  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory()) continue;
    const skillFile = path.join(dir, e.name, "SKILL.md");
    let head = "";
    try {
      const st = await stat(skillFile);
      if (!st.isFile()) continue;
      head = (await readFile(skillFile, "utf8")).slice(0, 3000);
    } catch {
      continue;
    }
    const fm = parseFrontMatter(head);
    out.push({
      name: fm.name || e.name,
      description: fm.description || "",
      when: fm.when || "",
      path: `.devbridge/skills/${e.name}/SKILL.md`,
    });
  }
  // Skill bawaan server selalu ditawarkan (bila project tidak menimpanya).
  for (const [name, s] of Object.entries(BUILTIN_SKILLS)) {
    if (!out.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      out.push({ name, description: s.description, when: s.when, path: "(bawaan server DevBridge)" });
    }
  }
  return out;
}

export async function getSkill(root: string, name: string): Promise<{ name: string; description: string; when: string; path: string; content: string; truncated: boolean }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name ?? "")) {
    throw new ToolError("INVALID_SKILL", `nama skill tidak valid: ${JSON.stringify(name)}`);
  }
  const skills = await listSkills(root);
  const found = skills.find((s) => s.name === name) ?? skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!found) {
    throw new ToolError("NOT_FOUND", `skill tidak ditemukan: ${name}`, {
      hint: `Skill tersedia: ${skills.map((s) => s.name).join(", ") || "(belum ada — buat di .devbridge/skills/<nama>/SKILL.md)"}`,
    });
  }
  if (found.path === "(bawaan server DevBridge)") {
    const builtin = BUILTIN_SKILLS[found.name.toLowerCase()]!;
    return { name: found.name, description: builtin.description, when: builtin.when, path: found.path, content: builtin.content, truncated: false };
  }
  const raw = await readFile(path.join(root, ...found.path.split("/")), "utf8");
  const truncated = raw.length > MAX_SKILL_CHARS;
  return {
    name: found.name,
    description: found.description,
    when: found.when,
    path: found.path,
    content: truncated ? raw.slice(0, MAX_SKILL_CHARS) + "\n[…dipangkas; baca file lengkapnya dengan read_file]" : raw,
    truncated,
  };
}
