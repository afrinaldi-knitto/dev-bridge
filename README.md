# DevBridge

> **Chat = otak, DevBridge = tangan, mesin lokalmu = tempat eksekusi.**
>
> MCP server lokal + Web UI yang mengekspos satu folder project ke Claude/Gemini lewat Cloudflare Tunnel: agent bisa membaca/menulis/menghapus file, menjalankan perintah terminal, dan memantau hasilnya. Hanya `/mcp` (+ `/oauth/*` & `/.well-known` untuk Gemini) yang terekspos; UI hanya di `127.0.0.1`.

Dokumen ini ditulis agar **agent bisa mengeksekusinya sendiri**: setiap langkah berisi perintah persis, hasil yang diharapkan, dan cabang bila gagal. Langkah yang hanya bisa dilakukan manusia ditandai **[MANUSIA]**.

---

## TL;DR untuk agent

Jalankan berurutan. Jangan bertanya ke user kecuali langkahnya ditandai **[MANUSIA]**.

1. `git clone https://github.com/afrinaldi-knitto/dev-bridge.git`
2. `cd dev-bridge`
3. `npm install` → harus selesai tanpa error
4. `npm run build` → harus exit 0
5. `node bin/devbridge.js doctor` → node/git/cloudflared harus `✓` (rg opsional)
6. `node bin/devbridge.js start --root <FOLDER-PROJECT> --port 7777 --tunnel quick --open`
   (atau tanpa `--root`: layar Hubungkan akan terbuka untuk memilih foldernya)
7. Baca output: ada baris `UI (lokal) : http://127.0.0.1:7777/?k=…`, `MCP (lokal) : …/mcp`, dan `Token MCP : …`
8. **[MANUSIA]** buka URL UI itu di browser, lalu sambungkan Claude/Gemini (bagian [Menghubungkan chat](#3-menghubungkan-chat-ke-project))
9. Verifikasi: tombol **Test** di kartu Koneksi, atau `npx @modelcontextprotocol/inspector`
10. Selesai: agent bisa langsung dipakai dari chat.

Bila `cloudflared` belum ada: pasang dulu (langkah 0), lalu ulangi dari langkah 4.

---

## 0. Prasyarat

| Kebutuhan | Wajib | Cek |
|---|---|---|
| Node.js ≥ 20 | ya | `node -v` |
| git | ya | `git --version` |
| cloudflared | ya untuk tunnel | `cloudflared --version` |
| ripgrep (`rg`) | opsional | `rg --version` |

```powershell
# Windows
winget install --id Cloudflare.cloudflared
# macOS
brew install cloudflared
# Linux: ikuti paket resmi Cloudflare (github.com/cloudflare/cloudflared/releases)
```

Windows: gunakan **PowerShell**. Semua perintah di bawah juga bekerja di macOS/Linux dengan penyesuaian path.

---

## 1. Clone & install

```powershell
git clone https://github.com/afrinaldi-knitto/dev-bridge.git
cd dev-bridge
npm install
npm run build
node bin/devbridge.js doctor
```

Repo resmi: https://github.com/afrinaldi-knitto/dev-bridge

Hasil `doctor` yang diharapkan:

```text
node        : v24.x ✓
git         : ✓ git version ...
cloudflared : ✓ ...
ripgrep (rg): ✓ ... (opsional, fallback JS tersedia)
```

Bila `cloudflared` `✗`, pasang dulu lalu ulangi. Bila `npm run build` gagal, **jangan lanjut** — kirim pesan error lengkapnya ke user.

---

## 2. Menjalankan DevBridge

```powershell
node bin/devbridge.js start --root C:\path\ke\project --port 7777 --tunnel quick --open
```

Atau tanpa `--root` — server memakai folder saat ini sementara, membuka layar **Hubungkan** di browser, dan kamu memilih folder project dari sana (folder picker native → Terapkan & mulai ulang):

```powershell
node bin/devbridge.js start --port 7777 --tunnel quick
```

Opsi penting:

| Opsi | Arti |
|---|---|
| `--root <path>` | Folder project yang diekspos (opsional; default folder saat ini, bisa diganti dari UI) |
| `--port <n>` | Port lokal, default `7777` |
| `--tunnel quick` | URL publik acak (`trycloudflare.com`), berubah tiap start |
| `--tunnel named` | URL tetap; butuh `--name` + `--hostname` (bagian [Named Tunnel](#7-named-tunnel-url-tetap)) |
| `--tunnel off` | Hanya lokal (untuk menguji UI) |
| `--open` | Buka UI di browser |

Output yang harus muncul:

```text
DevBridge siap.
  Root        : C:\path\ke\project
  UI (lokal)  : http://127.0.0.1:7777/?k=...
  MCP (lokal) : http://127.0.0.1:7777/mcp
  Token MCP   : ...   (mask: ...)
```

Biarkan terminal tetap terbuka. Berhenti kapan saja:

- Tombol **⏻ Berhenti** di UI (mematikan tunnel + task + server), atau
- `Ctrl+C` di terminal (tekanan kedua memaksa keluar bila buntu).

> Port sudah dipakai? Jalankan dengan `--port 7788`, atau hentikan instance lama lebih dulu (lihat [Troubleshooting](#9-troubleshooting) bila terminalnya sudah tertutup).

---

## 3. Menghubungkan chat ke project

Semua data koneksi ada di UI lokal (kartu **Koneksi & Claude**) dan di layar **Hubungkan** (tombol di header / klik pill tunnel).

### Claude

1. Salin **URL MCP publik** (mis. `https://xxx.trycloudflare.com/mcp`) dan token (`node bin/devbridge.js token` atau tombol **Salin token**).
2. Claude → **Customize → Connectors → Add custom connector**.
3. Isi nama + URL MCP.
4. **Request headers**: `Authorization: Bearer <token>`.
5. Bila header ditolak, gunakan **secret-path**: `<url-publik>/mcp/<token>` tanpa header.
6. Chat baru → aktifkan connector → coba: *"Panggil get_project_info lalu baca README.md."*
7. Untuk hasil terbaik, tempel isi [docs/claude-instructions.md](docs/claude-instructions.md) ke Project instructions.

### Gemini

1. Gemini → **Settings → Connected Apps → Add a custom app**.
2. Isi URL MCP saja (`https://xxx.trycloudflare.com/mcp`).
3. **Kosongkan Client ID/Secret** — Gemini mendaftar sendiri (DCR).
4. **[MANUSIA]** saat halaman persetujuan muncul, setujui permintaan di kartu **Persetujuan → OAuth Gemini** pada UI DevBridge lokal.
5. Bila dialog Gemini meminta kredensial manual: `node bin/devbridge.js oauth` menampilkan Client ID/Secret statis.

Panduan lengkap: [docs/gemini.md](docs/gemini.md).

---

## 4. Verifikasi koneksi

Pilih salah satu:

- UI → kartu **Koneksi & Claude** → tombol **Test** → harus tampil `✓ ... via tunnel`.
- MCP Inspector:
  ```powershell
  npx @modelcontextprotocol/inspector
  # Transport: Streamable HTTP
  # URL: http://127.0.0.1:7777/mcp
  # Header: Authorization: Bearer <token>
  ```
- Dari chat: *"Panggil get_project_info, lalu list_files."*

Kalau berhasil, agent sudah bisa melakukan CRUD file dan menjalankan terminal.

---

## 5. Pemakaian sehari-hari

Contoh perintah chat:

- *"Baca generator/render.py, lalu perbaiki bug timeout-nya."*
- *"Buat scripts/episode.json dengan isi …"*
- *"Jalankan render video episode 1."* (agent memakai `run_command` / `run_shell`)
- *"Cek perubahan yang kamu buat, lalu jalankan QC."*

Orientasi awal: gunakan `get_project_info` sebagai snapshot terstruktur satu panggilan. Jangan panggil `get_project_context`, `git_status`, dan `list_file_locks` sekaligus tanpa kebutuhan khusus; `get_project_context` tetap tersedia sebagai alternatif naratif.

Kelompok tool MCP:

| Kelompok | Contoh |
|---|---|
| Baca & project intelligence | `get_project_info` (snapshot awal), `list_files`, `read_file` (mendukung `line_numbers`), `read_files` (batch hingga 12 file dalam 1 panggilan), `search`, `find_symbol` (navigasi definisi & referensi semantik TS/JS), `get_diagnostics` (typecheck inkremental in-process sub-detik), `get_dependency_graph`, `git_status`, `git_diff`, `get_activity_log` |
| Mutasi file | `write_file` & `str_replace` (mendukung multi-edit atomik `edits[]`, hint `nearestLines` saat `NO_MATCH`, dan `syntaxErrors` instan), `make_dir`, `move_path`, `delete_path`, `git_checkpoint`, `git_restore` |
| Eksekusi | `run_command` (argv, tanpa shell), `run_shell` (shell penuh, terkontrol klasifikasi risiko), `run_task`, `get_task_output`, `cancel_task`, `register_task` |
| Siklus, antrean & verifikasi | `begin_task` (langkah dapat memakai `depends_on`), `list_ready_workplan_steps`, `claim_next_workplan_step`, `update_workplan`, `resume_task`, `end_task`, `verify_project` (profil quick/full/smoke), `inspect_ui_layout` (audit DOM anti-overlap/overflow + screenshot browser lokal), `get_skill` (termasuk skill bawaan `ponytail` & `ui-design`), `get_handoff`, `impact_analysis`, plus MCP Prompt `design_ui` |
| Git isolation | `git_worktree_create`, `git_worktree_list`, `git_worktree_remove` (worktree terkelola per task/agent; penghapusan tidak memaksa) |
| Status agent & koordinasi | `set_agent_status`, `list_agents`, `list_file_locks`, `acquire_file_lock`, `release_file_lock`, `resolve_file_lock_conflict` |
| Biner | `write_binary_file`, `begin_binary_upload` → `append_binary_chunk` → `commit_binary_upload`, `read_binary_file`, `get_file_info` |

### Pustaka Skill

Kartu **Pustaka Skill** menyimpan skill (folder berisi `SKILL.md`, boleh dengan `references/`, `scripts/`, dll.) di `~/.devbridge/skills`. Skill bisa dibuat/diedit di UI, diunggah (`.skill`/`.zip`), atau dipindai dari folder skill agent lain di perangkat, lalu dipasang global atau per project.

- **Wajib dibaca:** selama skill yang terpasang belum dimuat dengan `get_skill`, tool edit/eksekusi (termasuk MCP eksternal non read-only) ditolak `SKILL_REQUIRED`. Tool baca tidak ditahan. Wajib dimuat ulang setelah `get_project_info`, saat isi `SKILL.md` berubah, restart server, atau setelah 4 jam.
- **Script:** `run_skill_script` menjalankan `.js .mjs .cjs .py .sh .ps1` dari folder skill (cwd = root project; interpreter harus terpasang). Policy default `ask`: disetujui sekali per versi isi skill, sampai server restart.
- **Perbarui:** impor ulang lewat **Pindai** atau unggah arsip yang sama; pemasangan project tetap, editan manual pada salinan tertimpa.

### Role

Role adalah folder berisi `ROLE.md` di `~/.devbridge/roles`, dipasang global atau per project seperti skill:

```markdown
---
name: programmer
description: Implementasi kode dan test
skills: [ponytail]
access: write
mcp: [knitto, lain__nama_tool]
---
Instruksi role.
```

```bash
npm run skills -- role-add ./programmer
npm run skills -- role-attach programmer --global    # atau --project <id>; role-detach untuk melepas
```

Agent berpindah dengan `set_role` (tanpa `name` = keluar). Selama role aktif, `skills` role itu **menggantikan** skill terpasang project (tidak perlu dipasang terpisah) dan wajib dimuat ulang. Role aktif kembali kosong setelah `get_project_info` atau restart server.

**Mengelola role:** lewat halaman **Pengaturan → Pustaka Role** (buat, edit `ROLE.md`, atur scope, hapus), CLI di atas, atau oleh agent sendiri dengan `list_role_library`, `save_role`, `delete_role`, dan `attach_role`. Agent tidak perlu approval, termasuk untuk memasang role global; bila ada role belum terpasang, `get_project_info` menyebutkannya di `unattachedRoles`. Pengaman yang tetap berlaku: mode `restricted-operations` meminta approval, kill switch menolak, role `access: read` tidak bisa mengubah pustaka, dan role yang dihapus dipindah ke `~/.devbridge/roles/.trash`. Isi `ROLE.md` menjadi instruksi bagi agent berikutnya, jadi periksa sesekali role yang dibuat agent.

**Smart route:** beri `role` pada langkah `begin_task`/`update_workplan`. Saat langkah menjadi `in_progress`, role aktif mengikutinya dan respons berisi `roleSwitch` (instruksi, skill wajib, dan handoff ringkas: tujuan, langkah, hasil langkah selesai, keputusan). Tulis hasil penting di `note` langkah, karena itulah yang dibawa ke role berikutnya. `resume_task` di chat baru memulihkan role, dan `end_task` mengosongkannya. Batasnya: riwayat chat tidak terhapus, agent bisa berpindah sendiri ke role terpasang mana pun.

**Akses per role** (diperiksa saat tool dipanggil, ditolak dengan `ROLE_FORBIDDEN`):

- `access: read` — hanya tool read-only. Pengecualian: koordinasi role/workplan, `verify_project`, dan `end_task` (keduanya menjalankan profil verifikasi dari config). Default `write`.
- `mcp: [server, server__tool]` — allowlist MCP eksternal yang boleh dipanggil. Tanpa field = tidak dibatasi; `[]` = tidak ada. `discover_tools`/`describe_tool` tidak ikut disaring.
- Pada role `read`, tool MCP eksternal dianggap read-only berdasarkan `readOnlyHint` dari server itu sendiri; gunakan `mcp` bila server tidak dipercaya.

Ini pagar alur kerja, bukan batas keamanan: agent dapat keluar lewat `set_role` atau `get_project_info`. Policy/approval pemilik tetap berlaku.

Panel UI:

- **Kiri** — Explorer (pohon file) & Perubahan (dibuat/diubah/dihapus + statistik).
- **Tengah** — Diff viewer & Editor file.
- **Kanan** — Koneksi, Persetujuan (approval agent + OAuth), Workplan (read-only), Mode Eksekusi, MCP Eksternal, Update Lokal, Agents & Akses (multi-project + isolasi ruang kerja), Aktivitas, Checkpoint.
- **Bawah** — Terminal (output task) & Tasks (daftar task vertikal dengan status, durasi, exit, aksi).
- **Halaman Analytics (`Workbench | Analytics` di header, shortcut `Alt+2` / `#analytics`)** — **read-only** penuh untuk memantau semua metrik AI: Ringkasan KPI & tren, Performa Agent (per koneksi, bukan model), Penggunaan Tool & Estimasi Konteks MCP, Workplan & Handoff, Kualitas & Verifikasi, serta Keamanan & Approval. Mendukung filter cakupan (`Project ini` / `Semua Project`), rentang waktu, filter agent, tombol **Refresh**, serta **Ekspor JSON / CSV** (terproteksi `localOnly` + launch key).

Mengganti project root atau mode tunnel: tombol **Hubungkan** → ubah → **Terapkan & mulai ulang**. DevBridge akan restart di port yang sama dengan kunci UI baru; tab dialihkan otomatis.

---

## 6. Konfigurasi

### Per project: `devbridge.config.json` (opsional)

Contoh ada di [examples/devbridge.config.json](examples/devbridge.config.json).

```json
{
  "tasks": {
    "render": { "cmd": "python", "args": ["generator/render.py"], "timeoutMs": 600000, "description": "Render video" }
  },
  "policy": { "run_shell": "ask", "delete_path": "ask" },
  "limits": { "maxBinaryBytes": 524288000, "maxChunkBytes": 1048576 },
  "autoCheckpoint": false,
  "securityProfile": "safe",
  "mcpToolMode": "full",
  "verify": {
    "quick": [{ "task": "typecheck" }],
    "full": [{ "task": "typecheck" }, { "task": "test" }, { "task": "build" }]
  },
  "tunnel": { "mode": "quick" }
}
```

- `tasks` — preset bernama untuk tombol UI / `run_task`.
- `policy` — `allow` | `ask` | `deny` per tool. `ask` memunculkan permintaan di kartu Persetujuan.
- `limits` — batas ukuran biner, chunk, output, dll.
- `autoCheckpoint` — `true`: setiap mutasi agent membackup isi lama ke checkpoint sesi dulu (rollback otomatis per sesi).
- `autoVerify` — `true` (default): server otomatis menjalankan verify `quick` setelah batch edit agent (ter-debounce, tercatat di Activity Log); `false` mematikannya.
- `env` per task — env tambahan proses anak; nilai `"vault:NAMA"` diambil dari vault lokal server (`~/.devbridge/vault.json`, dikelola lewat panel/API Vault) sehingga secret tidak pernah masuk prompt/output model.
- `securityProfile` — legacy/deprecated. Mode eksekusi owner-level sekarang menjadi sumber otoritatif; nilai lama di `devbridge.config.json` tidak otomatis menaikkan izin.
- **Mode Eksekusi** — disimpan terpusat di `~/.devbridge/config.json` pada `execution.projectModes[projectId]`, diubah dari kartu UI **Mode Eksekusi**. `restricted-operations` (default aman bila belum dipilih) meminta approval pertama kali untuk operasi mutasi; `autonomous-safe` mengizinkan operasi rutin/perintah aman otomatis; `autonomous-developer` juga mengizinkan chaining shell yang diklasifikasikan aman. Begitu suatu tool disetujui di kartu **Persetujuan**, izin tool tersebut diingat per project (`execution.approvedTools[projectId]`) sehingga pemanggilan berikutnya tidak perlu persetujuan ulang sampai dicabut di UI. Pola berbahaya (`deny`), policy `deny`, path guard, kill switch, OAuth, dan pengambilalihan workplan agent lain tetap selalu aktif.
- `mcpToolMode` — `balanced` (default: ~24 tool inti harian langsung terekspos, ~45 tool lanjutan ditunda lewat `discover_tools`/`describe_tool`/`invoke_tool` agar hemat schema tanpa menambah round-trip), `full` (semua tool langsung terekspos), atau `compact` (semua tool coding ditunda; perlu restart dan reconnect MCP). Detail: [docs/MCP-OPTIMIZATION.md](docs/MCP-OPTIMIZATION.md).
- `mcpServers` — (opsional) definisi server MCP eksternal scope project (`stdio`, `http`, atau `sse`). Server project baru wajib disetujui pemilik di kartu **MCP Eksternal** UI sebelum aktif (`trustHash` SHA-256). Auth HTTP/header dan env stdio mendukung referensi `vault:NAMA` (termasuk pola `Bearer vault:NAMA`). Agent mengaksesnya lewat `list_mcp_servers` → `discover_tools(server?)` → `describe_tool` → `invoke_tool` dengan namespace `ext__<server>__<tool>`.
- `verify` — profil deterministik untuk tool `verify_project` (`quick`/`full`/`smoke`). Langkah boleh `{task}` atau `{cmd,args}`. Detail SOP: [docs/SOP.md](docs/SOP.md), rules project di `AGENTS.md`, skills di `.devbridge/skills/<nama>/SKILL.md`.
- Config ini boleh tidak ada; agent dapat mengusulkan task melalui `register_task`/`unregister_task` dengan approval. Task, `limits`, `verify`, dan `denylist` dimuat ulang otomatis; `securityProfile`/policy project dibaca saat startup. Mode eksekusi dan policy override owner disimpan bersama di `~/.devbridge/config.json` (`execution`); policy legacy `trustedPolicy` dimigrasikan saat penyimpanan pertama. Mode owner mengalahkan pengaturan project untuk jalur eksekusi yang dikelolanya.

### Global: `~/.devbridge/`

| File | Isi |
|---|---|
| `config.json` | `token` MCP, `oauthClientSecret` |
| `mcp.json` | registry server MCP eksternal global (`0600`) |
| `mcp-trust.json` | hash persetujuan server MCP scope project (`0600`) |
| `oauth-clients.json` | client OAuth hasil DCR |
| `oauth-tokens.json` | refresh token Gemini |

Rotasi token: `node bin/devbridge.js token --rotate` (connector Claude harus diperbarui). Rotasi secret OAuth: `node bin/devbridge.js oauth --rotate-secret`.

**Jangan commit atau bagikan folder `~/.devbridge/`.**

---

## 7. Named Tunnel (URL tetap)

Quick Tunnel mengganti URL setiap start. Untuk pemakaian rutin pakai Named Tunnel:

```powershell
cloudflared tunnel login
cloudflared tunnel create devbridge
cloudflared tunnel route dns devbridge mcp.domainmu.com
```

Lalu jalankan:

```powershell
node bin/devbridge.js start --root C:\path\ke\project --tunnel named --name devbridge --hostname mcp.domainmu.com --open
```

DevBridge menulis `~/.cloudflared/config.yml` (ingress hanya `^/mcp`, `^/(oauth|\.well-known)/`, sisanya 404) dan menjalankan cloudflared. Contoh config: [examples/cloudflared.config.yml](examples/cloudflared.config.yml). Detail: [docs/security.md](docs/security.md).

Alternatif tanpa domain sendiri (**Tailscale Funnel**): install & login Tailscale, aktifkan Funnel pada tailnet Anda, lalu pilih **Tailscale Funnel** di UI atau jalankan:

```powershell
node bin/devbridge.js start --root C:\path\ke\project --tunnel tailscale --open
```

---

## 8. Keamanan

- UI/API hanya bind `127.0.0.1` + launch key; tidak pernah terekspos lewat tunnel (`CF-*` → 404).
- Token MCP bersifat rahasia. Jangan tempel di tempat publik.
- **Kill switch** membekukan semua aksi agent (mutasi + eksekusi) tanpa mematikan UI; bisa dinyalakan/dimatikan.
- Policy `ask` menahan aksi berisiko sampai kamu setujui di UI; setelah satu tool disetujui, tool tersebut diingat otomatis untuk project aktif sampai kamu mencabutnya di kartu **Persetujuan → Tool sudah disetujui** (kecuali persetujuan sekali pakai seperti pengambilalihan workplan agent lain dan OAuth). Pola berbahaya (`deny`) dan kill switch tetap selalu memblokir.
- Perintah bebas (`run_shell`/`run_command`) melewati klasifikasi risiko dan policy approval server. Ini bukan sandbox: kode arbitrer yang disetujui tetap berjalan dengan hak OS pengguna dan dapat melewati proteksi FileService/denylist melalui akses filesystem langsung.
- OAuth dari localhost hanya auto-approve bila request membawa sesi UI pemilik (cookie `devbridge_session` SameSite=Strict / header launch key) — halaman web lain tidak bisa memicu persetujuan diam-diam (anti CSRF).
- Checkpoint penuh menghormati `.gitignore`, melewati artefak besar (`.venv`, folder render, file >128MB), dibatasi retensi (20 checkpoint terakhir, trash 30 hari), dan manifest-nya tervalidasi anti traversal.
- Di Windows, perintah dicari lewat `PATH` registry terbaru + PATHEXT (`npm`/`npx` jalan tanpa shell) — tool yang baru di-install langsung terlihat tanpa restart manual.
- Secret untuk task disimpan di **vault lokal** `~/.devbridge/vault.json` (0600, di luar project) dan hanya dirujuk sebagai `vault:NAMA` — nilai tidak pernah dikirim ke model chat, output tool, atau UI (API hanya mengekspos daftar nama kunci).
- Workplan & handoff disimpan **per-project** di `<root>/.devbridge/workplan/` (`active.json` + `history.json`, tetap disinkronkan ke `.devbridge/handoff.json`). Saat chat terputus, kena limit, server restart, atau Anda berganti project, workplan aktif dibekukan otomatis (idle 5 menit / saat shutdown / pindah project) lengkap dengan checkpoint delta sehingga model chat lain (Claude ↔ Gemini) bisa langsung melanjutkan lewat `resume_task`. Kartu **Workplan** di sidebar kanan bersifat **read-only** — hanya agent (dan siklus hidup otomatis server) yang mengubahnya. Edit agent juga memicu **auto-verify** server-side agar status sehat/rusak project selalu terlihat tanpa bergantung ingatan model.
- File rahasia di `~/.devbridge/` ditulis dengan mode `0600`, dan FileService menolak penulisan langsung agent ke `devbridge.config.json` maupun `.mcp.json`. Batas ini tidak menahan shell/code arbitrer yang disetujui dengan hak OS yang sama; gunakan akun OS terbatas/container untuk isolasi.
- **Koordinasi multi-agent native** — OAuth client yang berbeda mendapat principal `oauth:<client_id>`; static bearer bersama menjadi `static:shared`. Status dan riwayat per-agent tampil di panel Agent dan `list_agents`. Satu workplan aktif bersama per project dapat diserahkan melalui `handoff_workplan`; assignment dan riwayat transfer tetap tersimpan. Edit agent tanpa `begin_task` otomatis dicatat sebagai workplan (bisa di-handoff seperti biasa; diarsipkan bila menganggur >2 jam lalu ada edit baru). Perubahan lewat `run_command`/`run_shell` saja belum memunculkannya. Saat chat kena limit, salin **Prompt Handoff** dari kartu Workplan ke platform lain: `resume_task` langsung memindahkan assignment beserta file lock task ke agent baru tanpa persetujuan. `acquire_file_lock` / `release_file_lock` memberi lease lock pada file dan lock terkait task ikut berpindah saat handoff. Watcher menandai perubahan eksternal/UI sebagai `externalConflict`; `resolve_file_lock_conflict` mengharuskan owner meninjau file dan memakai SHA-256 aktual sebelum penulisan agent dibuka kembali. Overwrite dengan `expected_version` tetap memakai SHA-256 untuk menolak stale write. Batas: shell/task/MCP eksternal masih dapat menulis sebelum watcher mendeteksi perubahan; lihat [security.md](docs/security.md).
- **Pergantian root runtime** — dari panel *Hubungkan chat* pilih folder project lalu **Ganti project tanpa restart tunnel**. Server HTTP/port, EventBus, token, OAuth, Vault, TunnelManager, dan URL Quick Tunnel tetap hidup; filesystem, task runner, watcher, konfigurasi, workplan, serta MCP bridge mengikuti root baru. Pergantian menunggu request MCP/API yang sedang berjalan, menolak bila proses task masih hidup, dan membekukan workplan project lama.
- **MCP Eksternal Hub** (`stdio`, `http`, `sse`) memisahkan scope global (`~/.devbridge/mcp.json`) dan project (`devbridge.config.json`). Kartu **MCP Eksternal** mendukung *smart detection* opt-in (memindai Claude Code, Claude Desktop, Cursor, Gemini, VS Code, Codex TOML, dan `.mcp.json` project), deduplikasi dengan prioritas `http > sse > stdio`, **Import 1-klik** (masuk nonaktif + secret sensitif otomatis dipindah ke `vault:NAMA`), serta tombol **Connect** / **Disconnect** eksplisit per server (`Disconnect` tersimpan per-project dan menahan auto-reconnect agent sampai pemilik klik **Connect** lagi, termasuk setelah restart). Server project baru/berubah selalu berstatus `untrusted` sampai disetujui pemilik (`trustHash`), default semua tool eksternal adalah `ask`; `readOnlyHint` hanya metadata remote dan tidak memberi izin otomatis. Pemilik dapat mengatur `readOnlyPolicy: "allow"` untuk mempercayai hint read-only server tertentu atau override per tool lewat `toolPolicy`; `kill switch` memblokir semua panggilan MCP eksternal, dan nilai rahasia di header/env menggunakan `vault:NAMA` + redaksi output/stderr. Catatan: OAuth browser interaktif untuk MCP remote belum disertakan (gunakan Bearer/header via `vault:NAMA` dulu), dan efek samping tool MCP eksternal berjalan di luar `FileService`/`denylist`/`autoCheckpoint` DevBridge.
- Semua aksi tercatat di Activity Log; untuk `run_command`, `run_task`, polling job, dan `verify_project`, ledger juga menyimpan status proses/verifikasi, exit code, job ID, perintah, serta ringkasan bukti. Status tool call diterima tidak disamakan dengan proses berhasil. Lihat `get_activity_log`.
- Kebijakan anti-false-claims berlaku untuk semua model/role: dilarang mengaku sudah test/verify tanpa bukti; laporkan FAILED, NOT TESTED, BLOCKED, atau UNKNOWN secara terbuka. Mekanisme mencatat hasil yang bisa diamati, tetapi tidak dapat menjamin kebenaran setiap kalimat bebas model.

Rincian model ancaman: [docs/security.md](docs/security.md).

---

## 9. Troubleshooting

| Gejala | Penyebab / solusi |
|---|---|
| `EADDRINUSE` | Port dipakai instance lain. Pakai `--port 7788` atau hentikan yang lama (tombol ⏻ Berhenti; bila terminalnya sudah tertutup, lihat [Port 7777 masih dipakai](#port-7777-masih-dipakai-padahal-terminal-sudah-ditutup)). |
| `unauthorized_local` | Buka UI dari URL berisi `?k=…` yang dicetak CLI, atau kirim header `x-devbridge-key`. |
| URL Quick Tunnel berubah | Normal. Buat ulang connector dengan URL baru, atau pakai Named Tunnel. |
| `cloudflared` tidak ditemukan | Pasang cloudflared lalu ulangi `doctor`. |
| Gemini menolak header Authorization | Gunakan secret-path `<url>/mcp/<token>` tanpa header. |
| OAuth Gemini menunggu terus | Setujui di kartu Persetujuan → OAuth Gemini pada UI lokal. |
| Agent bilang daftar task kosong | Minta agent memakai `run_command`/`run_shell`, atau daftarkan preset via `register_task`. |
| `run_shell` ditolak / menunggu approval terus | Klasifikasi risiko: pola berbahaya memang ditolak; untuk perintah risky, cukup klik **Setujui** sekali di kartu Persetujuan UI agar `run_shell` diizinkan otomatis di project ini ke depannya (bisa dicabut kapan saja). |
| `npm`/`npx` tidak ditemukan di Windows | Pastikan sudah `npm run build` versi terbaru (resolve PATHEXT + PATH registry segar); tool yang baru di-install tidak perlu restart server lagi. |
| UI terlihat lama setelah build | Hard refresh browser (Ctrl+F5). Perubahan UI statis tidak butuh restart server. |
| Perubahan server tidak aktif | Restart DevBridge setelah `npm run build`. |

### Port 7777 masih dipakai padahal terminal sudah ditutup

Server yang dijalankan dari terminal yang sudah ditutup (atau relaunch dari UI) tetap hidup di background dan memegang port. Dari PowerShell mana pun, tanpa perlu tahu terminal asalnya:

```powershell
Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'devbridge') -or $_.Name -eq 'cloudflared.exe' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F }
# verifikasi (tanpa output = port bebas):
Get-NetTCPConnection -LocalPort 7777 -State Listen
```

Aman dijalankan kapan pun — bila tidak ada prosesnya, tidak terjadi apa-apa.

---

## 10. Pengembangan

```powershell
npm run build       # tsc server -> dist/
npm run typecheck
npm test            # vitest (seluruh suite)
```

Struktur: `src/server/{config,core,mcp,http,auth,tunnel,util}`, UI statis di `public/`, fixture di `test/fixtures/ts-sample`, contoh di `examples/`, dokumen di `docs/`.

---

## Checklist selesai untuk agent

- [ ] `npm install` dan `npm run build` sukses
- [ ] `node bin/devbridge.js doctor` tanpa `✗` wajib
- [ ] server berjalan dan URL UI + token tercatat
- [ ] connector Claude/Gemini terhubung (atau OAuth disetujui)
- [ ] test koneksi/MCP inspector berhasil
- [ ] panggilan `get_project_info` dari chat berhasil

Itu tanda DevBridge siap dipakai di PC tersebut.
