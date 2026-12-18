/**
 * Klasifikasi risiko perintah bebas (run_command / run_shell / run_task ad-hoc).
 *
 * Kebijakan akses file DevBridge (denylist .env, larangan tulis .git/, dll.)
 * bisa dilewati shell bila tidak ada gerbang di sini. Klasifikasi ini:
 * - "safe"  : read-only / tidak berpengaruh — langsung allow.
 * - "risky" : mutasi, hapus, install, publish, eksekusi kode arbitrer, redirect tulis — wajib approval
 *             kecuali profil "full" (pemilik sudah menyatakan percaya penuh).
 * - "deny"  : pola berbahaya / menyebut path rahasia / katastrofik — ditolak.
 *
 * Evaluasi dilakukan PER SEGMEN shell (dipisah pada &&, ||, &, |, ;, newline
 * di luar tanda kutip) dan keputusan akhir mengambil yang paling ketat —
 * chaining seperti `echo ok & powershell ...` tidak bisa lagi lolos karena
 * token pertama aman. Path rahasia (.env, *.pem, *.key, .ssh, .git/config)
 * dideteksi pada token argumen SEGMENT mana pun, perintah apa pun.
 *
 * Profil keamanan (config `securityProfile`):
 * - "safe": paling ketat — shell multipihak (pipeline/redirect) naik kelas ke risky.
 * - "dev" (default): safe=allow, risky=ask, deny=tolak.
 * - "full": risky=allow; pola berbahaya tetap ask, katastrofik tetap deny.
 */

export type CommandRisk = "safe" | "risky" | "deny";
export type SecurityProfile = "safe" | "dev" | "full";
export type RiskDecision = "allow" | "ask" | "deny";

export interface RiskAssessment {
  risk: CommandRisk;
  decision: RiskDecision;
  reasons: string[];
}

// Pola yang TIDAK PERNAH boleh lolos, profil apa pun. (Diuji pada teks utuh
// karena beberapa pola sendiri mengandung operator shell, mis. curl | sh.)
const ALWAYS_DENY: { re: RegExp; why: string }[] = [
  { re: /\bformat(\.exe)?\s+[a-z]:/i, why: "format disk" },
  { re: /\bmkfs\b/i, why: "format filesystem (mkfs)" },
  { re: /\bdd\s+if=/i, why: "dd if=... dapat menimpa disk" },
  { re: /\bdiskpart\b/i, why: "diskpart memanipulasi partisi" },
  { re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\b[^|;&]*--force|--force\b[^|;&]*--recursive)\s+(\/|\/\s|~(\s|$)|[a-z]:\\(\s|$)|["']?\*)/i, why: "rm -rf ke root/home/drive" },
  { re: /:\(\)\s*\{\s*:\|:&\s*\}/, why: "fork bomb" },
  { re: /\breg\s+(add|delete)\b[^|;&]*HKLM/i, why: "mengubah registry mesin (HKLM)" },
];

// Pola berbahaya: deny di safe/dev, ask di full. (Diuji pada teks utuh.)
const DANGEROUS: { re: RegExp; why: string }[] = [
  { re: /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(sh|bash|zsh|powershell|pwsh|cmd)/i, why: "mengunduh lalu menjalankan skrip (curl | sh)" },
  { re: /\brm\s+-[a-z]*r/i, why: "rm rekursif" },
  { re: /\b(rmdir|rd)\s+\/s\b/i, why: "hapus direktori rekursif (/s)" },
  { re: /\bdel\s+\/[sq]\b/i, why: "hapus paksa (del /s /q)" },
  { re: /\bgit\s+push\b[^|;&]*(\s--force\b|\s-f\b|\s--force-with-lease\b)/i, why: "git push --force" },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)/i, why: "git reset/clean/checkout yang membuang perubahan" },
  { re: /\bgit\s+stash\s+(drop|clear)\b/i, why: "membuang stash" },
  { re: /\bnpm\s+publish\b|\bpnpm\s+publish\b|\byarn\s+npm\s+publish\b/i, why: "publish paket" },
  { re: /\bdocker\s+(rmi|system\s+prune|volume\s+rm)\b/i, why: "docker prune/rm" },
  { re: /\bshutdown\b|\breboot\b|\bhalt\b/i, why: "mematikan/restart mesin" },
  { re: /\bPowerShell\b[^|;&]*(-EncodedCommand|FromBase64String|DownloadString|DownloadFile|IEX\b|\bInvoke-Expression\b)/i, why: "PowerShell dengan payload terenkripsi/remote" },
  { re: /\b(curl|wget|Invoke-WebRequest|iwr)\b[^|;&]*\s(-X|--request)\s+(POST|PUT|PATCH|DELETE)/i, why: "HTTP mutasi ke luar (POST/PUT/DELETE)" },
];

// Path rahasia sebagai token argumen segmen mana pun -> deny (selaras denylist).
const SECRET_TOKEN_RES: RegExp[] = [
  /(^|\/)\.env(\.|$)/,
  /\.pem$/,
  /\.key$/,
  /(^|\/)id_(rsa|ed25519)/,
  /(^|\/)\.ssh(\/|$)/,
  /\.git\/(config|credentials)$/,
  /\.aws\/credentials$/,
  /(^|\/)\.devbridge(\/|$)/,
];

// Pola risky per-segmen: mutasi/hapus/install/publish/eksekusi kode arbitrer.
const RISKY: { re: RegExp; why: string }[] = [
  { re: /\b(del|erase|rd|rmdir|rm|unlink)\b/i, why: "menghapus file (del/rm)" },
  { re: /\b(move|mv|ren|rename|Move-Item|Copy-Item|cp|copy)\b/i, why: "memindah/menyalin file" },
  { re: /\b(mkdir|md|New-Item)\b/i, why: "membuat direktori/file" },
  { re: /\b(Set-Content|Out-File|Add-Content|Remove-Item|tee|sc)\b/i, why: "menulis/menghapus via cmdlet shell" },
  { re: /\d*>>?(?![>&])\s*(?!\d)\S/, why: "redirect tulis (>)" },
  { re: /\b(npm|pnpm|yarn|bun)\s+(install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|init|create|link|rebuild|publish)\b/i, why: "ubah dependensi (install/add/remove)" },
  { re: /\b(rg|ripgrep)(\.exe)?\b[^|;&]*--(pre|hostname-bin)\b/i, why: "ripgrep menjalankan perintah eksternal (--pre)" },
  { re: /\b(pip|pip3|uv|poetry|conda|gem|cargo|go|apt|apt-get|brew|winget|choco|scoop|dnf|yum|pacman)\b[^|;&]*\b(install|add|remove|update|upgrade|uninstall)\b/i, why: "install/ubah paket sistem" },
  { re: /\bgit\s+(push|commit|merge|rebase|reset|checkout|switch|restore|stash\s+(push|apply|pop)|tag|branch\s+-[dD])\b/i, why: "mutasi git (push/commit/dll.)" },
  { re: /\b(curl|wget|Invoke-WebRequest|iwr)\b/i, why: "akses jaringan (curl/wget)" },
  { re: /\bsc\s+(config|create|delete)\b/i, why: "mengubah layanan Windows (sc)" },
  { re: /\bnet\s+(user|localgroup)\b/i, why: "mengubah akun pengguna Windows (net user)" },
  { re: /\bchmod\b[^|;&]*\b777\b|\bicacls\b[^|;&]*\/grant/i, why: "melonggarkan izin file secara luas" },
  // Eksekusi kode arbitrer lewat interpreter/runner — selalu minta approval.
  { re: /\bnode(\.exe)?\s+(-e|-p|--eval|--print)\b/i, why: "eksekusi kode arbitrer (node -e)" },
  { re: /\bpython[3]?\s+-c\b|\bpy\s+-c\b/i, why: "eksekusi kode arbitrer (python -c)" },
  { re: /\bdeno\s+(eval|run)\b/i, why: "eksekusi kode arbitrer (deno)" },
  { re: /\bbun\s+(run|eval)\b/i, why: "eksekusi kode arbitrer (bun run/eval)" },
  { re: /\bnpx\b/i, why: "npx menjalankan paket/kode arbitrer" },
  { re: /\b(npm|pnpm|yarn)\s+(run|exec|x|dlx)\b/i, why: "menjalankan script paket (npm run/exec)" },
  { re: /\bffmpeg(\.exe)?\b/i, why: "ffmpeg menulis/menimpa file output" },
  { re: /\bgit\s+config\b/i, why: "git config bisa membaca/menulis kredensial & pengaturan" },
];

const SAFE_FIRST_TOKENS = new Set([
  "echo", "type", "cat", "dir", "ls", "pwd", "cd", "rg", "grep", "findstr",
  "sls", "select-string", "gcm", "get-command", "get-content", "get-childitem",
  "get-location", "get-date", "whoami", "hostname", "ver", "tree", "fc",
  "git", "node", "python", "python3", "py", "npm", "pnpm", "yarn", "bun", "deno",
  "ffprobe", "lsblk", "df", "du",
]);

const SAFE_GIT_SUB = new Set(["status", "diff", "log", "show", "rev-parse", "branch", "ls-files", "describe"]);

/** Pisah perintah pada operator shell di luar tanda kutip. */
function splitSegments(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (escaped) { cur += c; escaped = false; continue; }
    if (c === "\\" && !inSingle) { cur += c; escaped = true; continue; }
    if (c === "'" && !inDouble) { inSingle = !inSingle; cur += c; continue; }
    if (c === '"' && !inSingle) { inDouble = !inDouble; cur += c; continue; }
    // "2>&1" adalah satu operator redirect, bukan pemisah perintah.
    if (c === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) { cur += c; continue; }
    if (!inSingle && !inDouble && (c === "&" || c === "|" || c === ";" || c === "\n")) {
      out.push(cur);
      cur = "";
      if ((c === "&" || c === "|") && text[i + 1] === c) i++; // && / ||
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function stripEnvAssignments(s: string): string {
  let rest = s.trim();
  for (;;) {
    const m = rest.match(/^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/);
    if (!m) return rest;
    rest = rest.slice(m[0].length);
  }
}

/** Token perintah pertama dari satu segmen: kutip dihormati, path dibasename-kan, ekstensi dibuang. */
function firstTokenOf(segment: string): string {
  const s = stripEnvAssignments(segment);
  let raw: string;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    raw = end > 0 ? s.slice(1, end) : s.slice(1);
  } else {
    raw = s.split(/\s+/)[0] ?? "";
  }
  const base = raw.split(/[\\/]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/** Token dari hint cmd utuh (satu path, boleh mengandung spasi). */
function tokenFromHint(hint: string): string {
  const base = (hint.trim().split(/[\\/]/).pop() ?? "").trim();
  const tok = base.split(/\s+/)[0] ?? "";
  return tok.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

function segmentMentionsSecret(segment: string): boolean {
  const tokens = segment.toLowerCase().replace(/\\/g, "/").split(/[\s"']+/);
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^[^a-z0-9._~/-]+/, "").replace(/[,;:)\]]+$/, "");
    if (!tok) continue;
    for (const re of SECRET_TOKEN_RES) if (re.test(tok)) return true;
  }
  return false;
}

type SegRisk = { risk: CommandRisk; why?: string };

/** Argumen posisional pertama setelah token perintah (flag dan nilai -m dilewati). */
function firstPositionalArg(segment: string, cmdHint?: string): string | null {
  let rest = stripEnvAssignments(segment);
  if (cmdHint && rest.startsWith(cmdHint)) {
    rest = rest.slice(cmdHint.length);
  } else if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    rest = end > 0 ? rest.slice(end + 1) : rest;
  } else {
    const m = rest.match(/^\S+\s+/);
    if (m) rest = rest.slice(m[0].length);
  }
  const toks = rest.split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.startsWith("-")) {
      if (t === "-m") i++; // nilai berikutnya adalah nama modul
      continue;
    }
    return t;
  }
  return null;
}

function classifySegment(segment: string, cmdHint?: string): SegRisk {
  for (const { re, why } of RISKY) {
    if (re.test(segment)) return { risk: "risky", why };
  }
  const token = cmdHint ? tokenFromHint(cmdHint) : firstTokenOf(segment);
  const versionOrHelp = /\s--(version|help)\b|\s-(v|h)\b/.test(segment);
  // Interpreter menjalankan file script: isinya kode arbitrer apa pun — minta approval.
  // Pengecualian: --version/--help/--check (tidak menjalankan script).
  if (["node", "python", "python3", "py", "deno", "bun"].includes(token) && !versionOrHelp && !/\s--check\b/.test(segment)) {
    if (firstPositionalArg(segment, cmdHint)) {
      return { risk: "risky", why: `menjalankan file script via ${token}` };
    }
  }
  const segClean = stripEnvAssignments(segment);
  const second = segClean.split(/\s+/)[1]?.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "") ?? "";
  const gitSafe = token === "git" && SAFE_GIT_SUB.has(second);
  if (versionOrHelp || gitSafe || SAFE_FIRST_TOKENS.has(token)) return { risk: "safe" };
  return { risk: "risky", why: `perintah tidak termasuk pola read-only yang dikenal (${token || "?"})` };
}

export function classifyCommandRisk(text: string, profile: SecurityProfile = "dev", cmdHint?: string): RiskAssessment {
  const t = text ?? "";

  for (const { re, why } of ALWAYS_DENY) {
    if (re.test(t)) return { risk: "deny", decision: "deny", reasons: [`pola katastrofik ditolak: ${why}`] };
  }

  const segments = splitSegments(t);
  for (const seg of segments) {
    if (segmentMentionsSecret(seg)) {
      return { risk: "deny", decision: "deny", reasons: ["menyebut path rahasia (.env/kunci/.git/config) sebagai argumen — pakai tool file DevBridge, bukan shell"] };
    }
  }

  for (const { re, why } of DANGEROUS) {
    if (re.test(t)) {
      return profile === "full"
        ? { risk: "risky", decision: "ask", reasons: [`pola berbahaya (perlu approval): ${why}`] }
        : { risk: "deny", decision: "deny", reasons: [`pola berbahaya ditolak: ${why}`] };
    }
  }

  let overall: CommandRisk = "safe";
  const reasons: string[] = [];
  segments.forEach((seg, i) => {
    const r = classifySegment(seg, i === 0 ? cmdHint : undefined);
    if (r.risk === "risky") {
      overall = "risky";
      if (r.why && !reasons.includes(r.why)) reasons.push(r.why);
    }
  });

  if ((overall as CommandRisk) === "risky") {
    return { risk: "risky", decision: profile === "full" ? "allow" : "ask", reasons: reasons.map((r) => `perlu approval: ${r}`) };
  }

  if (profile === "safe" && segments.length > 1) {
    return { risk: "risky", decision: "ask", reasons: ["profil safe: shell multi-perintah (pipeline/operator) perlu approval"] };
  }

  return { risk: "safe", decision: "allow", reasons: [] };
}
