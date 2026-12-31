import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ToolError } from "./pathGuard.js";
import { assignedSkills, libraryDir, listSkillFiles, readFileInSkill } from "./skillLibrary.js";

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
  source?: "project" | "library" | "builtin";
}

export interface ProjectRules {
  text: string;
  sources: string[];
  truncated: boolean;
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
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars) + "\n[…rules dipangkas; baca file lengkapnya dengan read_file]";
  return { text, sources, truncated };
}

export function parseFrontMatter(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return out;
  let key = "";
  for (const line of m[1]!.split(/\r?\n/)) {
    if (key && /^\s+\S/.test(line)) {
      out[key] = `${out[key]} ${line.trim()}`.trim();
      continue;
    }
    key = "";
    const kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (kv) {
      key = kv[1]!.toLowerCase();
      out[key] = kv[2]!.trim().replace(/^[>|][+-]?$/, "").replace(/^["']|["']$/g, "");
    }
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

TIDAK PERNAH dipotong: validasi di trust boundary, error handling pencegah hilang data, keamanan, aksesibilitas, kalibrasi hardware nyata, kualitas visual/tata letak/spacing/responsivitas pada tugas desain UI (gunakan skill \`ui-design\`), apa pun yang diminta pengguna.

## Level (gaya respons, bukan alat)
- lite: bangun yang diminta; sebutkan opsi lebih kecil dalam satu baris dan biarkan pengguna memilih.
- full (default): aturan di atas.
- ultra: pertanyakan juga permintaannya — sebelum membangun, tolak bagian yang tidak dibenarkan kebutuhan.`,
  },
  "ui-design": {
    description: "Standar desain UI profesional & anti-overlap: wajib susun Design Brief terstruktur sebelum coding, aturan Flexbox/Grid normal flow, skala spacing/tipografi, kontras, responsif, dan verifikasi visual dengan inspect_ui_layout.",
    when: "membuat atau merombak tampilan, halaman web, dashboard, landing page, form, kartu, modal, atau styling CSS/UI apa pun",
    content: `# UI Design — Standar Desain Presisi & Anti-Overlap

Aturan Ponytail ("kode seminimal mungkin") berlaku untuk mencegah over-engineering arsitektur/dependensi, BUKAN alasan memangkas kualitas visual, tata letak, spacing, responsivitas, atau estetika UI.

## 1. Wajib susun Design Brief sebelum menulis kode UI
Ubah permintaan singkat pengguna menjadi spesifikasi singkat yang tegas dulu:
1. **Tujuan & hierarki visual (3 tingkat):** elemen utama (hero/KPI/aksi primer) -> konten kerja utama -> metadata/aksi sekunder.
2. **Sistem token konsisten:** ikuti CSS/design token project bila sudah ada; bila mulai baru, tentukan variabel warna (latar kanvas, surface kartu, border halus, teks primer/sekunder, 1 aksen utama, warna status ok/warn/error) dengan kontras teks >= 4.5:1 (WCAG AA).
3. **Tipografi & ritme spacing:** skala ukuran font jelas (judul, subjudul, body, caption) dan spacing kelipatan 4px/8px (\`padding: 16-24px\` pada kartu, \`gap: 12-20px\` antar blok — jangan menempelkan teks ke tepi kotak).
4. **Struktur layout & responsif:** tentukan grid/kolom desktop (1280px) dan mobile (390px), plus state \`default\`, \`empty\`, \`loading\`, \`error\`, \`hover/focus\`.

## 2. Aturan CSS Anti-Bertumpuk (WAJIB)
- **Normal flow dulu:** susun halaman, header, sidebar, kartu, form, dan daftar dengan **Flexbox** atau **CSS Grid** — DILARANG memakai \`position: absolute\` atau koordinat \`top/left\` tetap untuk menata komponen layout utama.
- \`position: absolute/fixed\` hanya untuk overlay sejati (modal, tooltip, dropdown, sticky bar yang ruang bawahnya dikompensasi).
- **Anti-meluber & anti-tabrakan teks:** selalu pasang \`box-sizing: border-box\`, beri \`min-width: 0\` pada item Flex/Grid yang memuat teks/tabel/kode (dan \`min-height: 0\` untuk kontainer scroll), plus \`overflow-wrap: break-word\` atau \`text-overflow: ellipsis\` eksplisit bila memang ingin 1 baris.
- **Jangan kunci \`height\` px pada kartu berteks dinamis:** gunakan \`min-height\` + \`padding\` + \`gap\` agar teks panjang bertumbuh ke bawah dengan aman tanpa menimpa elemen di bawahnya.
- **Responsif & media aman:** gunakan \`grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr))\`, \`max-width: 100%\` pada gambar/SVG/chart, dan hindari lebar pixel tetap yang lebih besar dari viewport mobile.
- **Layering teratur:** jangan memakai \`z-index\` acak; pisahkan lapisan konten (0), sticky bar (10), dropdown (20), modal (50).

## 3. Verifikasi Visual Wajib (\`inspect_ui_layout\`)
- Setelah menulis/mengubah UI, panggil \`inspect_ui_layout\` pada file HTML (\`path\`) atau dev server lokal (\`url\`, mis. \`http://127.0.0.1:5173\`).
- Periksa hasil audit DOM (desktop & mobile) dan screenshot yang dikembalikan:
  - **0 overlap** (tidak ada komponen/teks yang saling bertumpuk),
  - **0 horizontal overflow** (tidak ada scroll samping tak disengaja),
  - **0 clipped text / broken image / console error**.
- Jika ada temuan overlap/overflow atau tampilan screenshot masih berantakan, **perbaiki lalu panggil \`inspect_ui_layout\` lagi** sampai bersih sebelum melaporkan selesai.`,
  },
};

/** `only` = daftar skill role aktif: hanya itu yang ditawarkan (tanpa warisan skill lain). */
export async function listSkills(root: string, projectId?: string, only?: string[]): Promise<SkillSummary[]> {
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
      source: "project",
    });
  }
  // Pustaka pemilik (global / per project). Skill milik repo menang bila namanya sama.
  for (const id of only ?? (projectId ? assignedSkills(projectId) : [])) {
    const head = await readIfExists(path.join(libraryDir(), id, "SKILL.md"));
    if (head === null || out.some((x) => x.name.toLowerCase() === id.toLowerCase())) continue;
    const fm = parseFrontMatter(head.slice(0, 3000));
    out.push({ name: id, description: fm.description || "", when: fm.when || "", path: `(pustaka) ${id}`, source: "library" });
  }
  // Skill bawaan server selalu ditawarkan (bila project tidak menimpanya).
  for (const [name, s] of Object.entries(BUILTIN_SKILLS)) {
    if (!out.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      out.push({ name, description: s.description, when: s.when, path: "(bawaan server DevBridge)", source: "builtin" });
    }
  }
  if (!only) return out;
  const allowed = new Set(only.map((n) => n.toLowerCase()));
  return out.filter((s) => allowed.has(s.name.toLowerCase()));
}

export async function getSkill(root: string, name: string, projectId?: string, only?: string[]): Promise<{ name: string; description: string; when: string; path: string; content: string; truncated: boolean; files?: string[]; directory?: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name ?? "")) {
    throw new ToolError("INVALID_SKILL", `nama skill tidak valid: ${JSON.stringify(name)}`);
  }
  const skills = await listSkills(root, projectId, only);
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
  const dir = skillDir(root, found);
  const raw = await readFile(path.join(dir, "SKILL.md"), "utf8");
  const truncated = raw.length > MAX_SKILL_CHARS;
  return {
    name: found.name,
    description: found.description,
    when: found.when,
    path: found.path,
    content: truncated ? raw.slice(0, MAX_SKILL_CHARS) + "\n[…dipangkas; lanjutkan dengan read_skill_file]" : raw,
    truncated,
    files: await listSkillFiles(dir),
    directory: dir,
  };
}

const INTERPRETERS: Record<string, string[]> = {
  ".js": [process.execPath], ".mjs": [process.execPath], ".cjs": [process.execPath],
  ".py": [process.platform === "win32" ? "python" : "python3"],
  ".sh": ["bash"],
  ".ps1": ["powershell", "-NoProfile", "-File"],
};

/** Siapkan eksekusi satu file script di dalam folder skill; hash mencakup seluruh isi folder. */
export async function resolveSkillScript(root: string, name: string, file: string, projectId?: string, only?: string[]) {
  const found = (await listSkills(root, projectId, only)).find((s) => s.name === name);
  if (!found || found.source === "builtin") throw new ToolError("NOT_FOUND", `skill tanpa script: ${name}`);
  const dir = skillDir(root, found);
  const { absolute_path } = await readFileInSkill(dir, file);
  const interpreter = INTERPRETERS[path.extname(absolute_path).toLowerCase()];
  if (!interpreter) {
    throw new ToolError("INVALID_ARGS", `tipe script tidak didukung: ${file}`, { hint: `Didukung: ${Object.keys(INTERPRETERS).join(" ")}. Lainnya jalankan lewat run_command.` });
  }
  const hash = createHash("sha256");
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const f of entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort()) {
    hash.update(path.relative(dir, f)).update(await readFile(f));
  }
  const [cmd, ...preArgs] = interpreter as [string, ...string[]];
  return { cmd, args: [...preArgs, absolute_path], hash: hash.digest("hex").slice(0, 16) };
}

function skillDir(root: string, s: SkillSummary): string {
  return s.source === "library" ? path.join(libraryDir(), s.name) : path.dirname(path.join(root, ...s.path.split("/")));
}

export async function readSkillFile(root: string, name: string, file: string, offset: number, projectId?: string, only?: string[]) {
  const found = (await listSkills(root, projectId, only)).find((s) => s.name === name);
  if (!found || found.source === "builtin") throw new ToolError("NOT_FOUND", `skill tanpa file pendukung: ${name}`);
  return readFileInSkill(skillDir(root, found), file, offset);
}
