# Keamanan DevBridge

Ringkasan threat model (rencana §8) dan mitigasi yang sudah diimplementasikan:

| Ancaman | Mitigasi di kode |
|---|---|
| URL tunnel bocor | Bearer token wajib di `/mcp` (timing-safe compare, `src/server/auth/bearer.ts`), rate limit 300 req/menit/IP, rotasi via `devbridge token --rotate`. Tambahkan WAF rule IP Anthropic di Cloudflare untuk pengerasan ekstra. |
| Path traversal / symlink escape | `resolveSafe` (`src/server/core/pathGuard.ts`): realpath root, cek relatif, realpath ancestor terdekat untuk deteksi symlink escape, tolak NUL byte & path absolut luar root. |
| Baca rahasia (`.env`, `*.key`, `*.pem`) | Denylist default (`src/server/config/defaults.ts`) ditolak dengan `DENIED_PATH`, termasuk dari `search`. |
| Tulis ke `.git/` / `.devbridge/` / `node_modules/` | `isWriteDenied` menolak semua mutasi ke prefix tersebut. |
| Eksekusi perintah sembarang | `run_command`/`run_shell`/`run_task` melewati policy aksi dan klasifikasi risiko. Aksi eksekusi default `ask`; aksi tak dikenal `deny`. Pola katastrofik dan pembacaan rahasia literal ditolak classifier, tetapi classifier teks bukan sandbox: script arbitrer yang disetujui dapat membaca/menulis file dengan hak OS user dan melewati FileService/denylist. Isolasi sungguhan memerlukan akun OS terbatas, VM/container, atau command allowlist tanpa shell arbitrer. Rem lain: **kill switch** membatalkan approval pending, menaikkan security epoch, dan menghentikan process tree; policy pemilik disimpan di `~/.devbridge/config.json` (`trustedPolicy`) di luar project; env dibersihkan, output diredaksi, timeout & batas output berlaku, semua tercatat di Activity Log. `run_task` tetap tervalidasi `argsSchema`. |
| Rahasia bocor lewat output task | Output task diredaksi (`util/redact.ts`): pola token kunci, `password=…`, blok private key. |
| UI lokal diserang web lain (CSRF/DNS rebinding) | Bind `127.0.0.1` saja; middleware `localOnly` menolak Host non-lokal (pencocokan hostname persis — `localhost.evil.com` ditolak), Origin non-lokal, dan **semua request berheader `CF-*`** (tidak pernah melayani UI/API via tunnel → 404). Launch key dibandingkan timing-safe dan ditukar menjadi cookie `HttpOnly; SameSite=Strict`. OAuth dari localhost hanya auto-approve bila request membawa sesi UI tersebut (cookie/header/query launch key) — navigasi lintas situs dari web berbahaya tidak membawa cookie Strict sehingga tidak lolos, sisanya masuk antrean persetujuan UI. |
| Perubahan agent merusak | Checkpoint otomatis (backup per-file) sebelum mutasi pertama per sesi bila `autoCheckpoint` aktif, `delete_path` ke trash `.devbridge/trash/`, restore 1 klik dari UI. Snapshot penuh (`begin_task`/`git_checkpoint`/tombol UI) menghormati `.gitignore`, melewati artefak besar, berretensi (20 checkpoint, trash 30 hari), dan manifest checkpoint tervalidasi anti-traversal sebelum restore. `write_file` memiliki shrink guard agar hasil bacaan terpotong tidak menimpa file permanen. |
| Aksi berisiko tanpa izin | Policy per-tool `allow/ask/deny`; `run_task`, `run_command`, `run_shell`, `register_task`, dan `unregister_task` default `ask`; `verify_project` meminta approval per langkah saat mode manual. Aksi yang tidak dikenal default `deny`. Approval sekali pakai dibatalkan saat security epoch berubah atau kill switch aktif. |
| Agent tak terkendali | **Kill switch** di UI menolak mutasi/eksekusi baru, membatalkan approval pending, menaikkan security epoch, dan menghentikan process tree job aktif. TaskRunner memeriksa ulang kill switch tepat sebelum spawn. |
| Resource exhaustion | Timeout per task, ring buffer output 1 MB, batas ukuran baca/tulis, satu job aktif per nama task, `run_task` maks menunggu 60 dtk lalu polling (`get_task_output`) — menghindari timeout proxy Cloudflare ±100 dtk (524). |

> **Batas klasifikasi risiko:** `commandRisk` adalah guardrail heuristik, bukan OS sandbox. `run_command`/`run_shell`/`run_task` berjalan dengan hak OS user; script yang disetujui dapat mengakses file dan resource yang juga dapat diakses user. FileService memblokir penulisan langsung ke file konfigurasi keamanan, tetapi arbitrary shell/code yang disetujui dapat melewati FileService. Untuk isolasi sungguhan, jalankan DevBridge di akun OS terbatas, VM, container, atau gunakan command allowlist tanpa shell arbitrer. Profil default project baru adalah `safe`; profil `full` yang sudah ditetapkan eksplisit pada project lama tetap berlaku sampai pemilik mengubahnya. Aksi eksekusi dan registrasi task tetap meminta approval secara default, terlepas dari profil risiko.

## Task dikelola agent (keputusan sadar pemilik)

`devbridge.config.json` adalah konfigurasi project, bukan sumber otoritas policy. FileService menolak penulisan langsung agent ke file konfigurasi; `register_task`/`unregister_task` merupakan jalur khusus yang meminta approval dan menyimpan perubahan melalui checkpoint + atomic write. Policy pemilik disimpan terpisah di `~/.devbridge/config.json` pada properti `trustedPolicy`, ditulis atomik melalui panel UI lokal (`/api/policy`) dan memiliki prioritas di atas policy project. Project config tidak dapat melonggarkan trusted policy. Konfigurasi trusted yang rusak menyebabkan aksi eksekusi utama ditolak (fail-closed). Namun shell/code arbitrer yang secara eksplisit disetujui tetap berjalan sebagai user OS; penyimpanan terpisah bukan pengganti sandbox.

- Definisi task divalidasi skema (`cmd`/`args` polos tanpa karakter shell-meta) sebelum disimpan; definisi yang tidak valid ditolak.
- Perubahan task melalui `register_task`/`unregister_task` memerlukan approval dan checkpoint config dibuat sebelum atomic write.
- Policy owner pada `~/.devbridge/config.json` tidak dapat ditimpa oleh `policy` di project config; perubahan policy menaikkan security epoch dan membatalkan approval pending.
- Kill switch membatalkan approval pending dan menghentikan job aktif; setiap spawn baru memeriksa ulang status kill switch.
- Semua registrasi tercatat di Activity Log (`register_task` dengan cmd+args).

## Yang BELUM diimplementasikan (dari rencana)

- OAuth 2.1 **sudah** diimplementasikan untuk connector tanpa header kustom (Gemini): discovery RFC 9728/8414, DCR RFC 7591, authorization-code + PKCE S256, refresh token tidak berotasi. Karena DCR terbuka bagi siapa pun yang menemukan URL publik, persetujuan authorize dari tunnel **ditahan** sebagai pending dan hanya diteruskan setelah pemilik mesin menyetujuinya di UI lokal (panel OAuth) — pendaftar tidak bisa menyetujui dirinya sendiri. Matikan dengan `"oauthEnabled": false` / `DEVBRIDGE_OAUTH_DISABLED=1` bila hanya ingin Bearer statis/secret-path. Detail: [gemini.md](gemini.md).
- Eksekusi task di container Docker (Fase 3) — hanya buka project tepercaya; `npm test/build` menjalankan kode project sebagai user kamu.
- WAF/rate-limit Cloudflare bersifat konfigurasi dashboard, bukan kode aplikasi: buat Custom Rule untuk path `/mcp` (batasi ke rentang IP Anthropic bila tersedia) dan Rate Limiting Rule. Jangan menaruh Cloudflare Access interaktif di depan `/mcp`.
- OAuth client browser interaktif untuk server MCP remote eksternal belum diimplementasikan (saat ini autentikasi HTTP/SSE memakai header/Bearer lewat referensi `vault:NAMA`).

## MCP Eksternal Hub (global & project)

- Scope **global** disimpan di `~/.devbridge/mcp.json` (`0600`); scope **project** didefinisikan di `devbridge.config.json` (`mcpServers`). Import dari `.mcp.json` project bersifat opt-in dan selalu masuk dalam keadaan nonaktif + `untrusted`.
- **Anti-RCE repo clone:** setiap server project diverifikasi memakai `trustHash` SHA-256 (di `~/.devbridge/mcp-trust.json`, `0600`). Perubahan satu field koneksi/perintah otomatis menggugurkan trust hingga disetujui ulang pemilik di UI lokal. Agent juga dilarang menulis `.mcp.json` maupun `devbridge.config.json`.
- **Policy & kill switch:** default tool eksternal `readOnlyHint: true` adalah `allow` (dapat diperketat ke `ask` per server/tool), selainnya `ask` (atau `deny` via `mutatingPolicy`/`toolPolicy`/`policy["mcp:<server>:<tool>"]`). `killSwitch` memblokir semua tool eksternal non-readOnly.
- **Transport & isolasi rahasia:** `stdio` memakai `cleanEnv` + `resolveCommand` + `WindowsCmdStdioTransport` (BatBadBut guard untuk shim `.cmd/.bat`) + `tree-kill` saat shutdown/switch project; `http`/`sse` membatasi skema ke `http:`/`https:`, mempertahankan `redirectPolicy: "same-origin"`, mendukung template `vault:NAMA`, dan meredaksi output/stderr.
- **Smart detection & import 1-klik (opt-in):** endpoint lokal `/api/mcp/discover` memindai allowlist `sourceId` tetap (Claude Code, Claude Desktop, Cursor, Gemini, VS Code, Codex TOML, dan `.mcp.json` project) secara read-only — tidak menerima path file bebas dari request, tidak pernah mengembalikan nilai secret polos, dan melewati URL yang menunjuk ke DevBridge sendiri (anti-loop). `/api/mcp/import/host` membaca ulang sumber allowlist dari disk, memindahkan nilai sensitif (`env`/`headers` cocok `/token|secret|password|api[_-]?key|authorization/i`) ke `VaultStore` (`vault:NAMA`), dan menyimpan definisi dalam keadaan nonaktif (`enabled: false`; untuk scope project juga belum `trusted`).
- **Disconnect eksplisit (`manualDisconnected`):** tombol **Disconnect** (`POST /api/mcp/servers/:name/disconnect`) memutus transport/PID dan menyimpan status manual-disconnect pada `.devbridge/mcp-runtime.json` (per-project, di luar Git). Panggilan `discover_tools` / `invoke_tool` dari agent tidak diam-diam melakukan auto-reconnect, termasuk setelah aplikasi dimulai ulang; hanya tindakan **Connect** eksplisit dari pemilik yang menghapus status tersebut.
- **Keterbatasan:** aksi yang dilakukan server MCP eksternal tidak melewati `FileService`, `denylist`, `autoCheckpoint`, maupun `autoVerify` DevBridge; server `stdio` tetap berjalan sebagai proses terpisah saat dihubungkan (protokol `stdio` 1 proses per client), sedangkan `http` lokal tidak membuat proses ganda.

## Identitas agent, assignment workplan, dan file lock

- Identitas MCP yang otoritatif berasal dari access token OAuth: `oauth:<client_id>`. Label roster menggunakan OAuth `client_name` bila disediakan (fallback ke client_id) dan hanya label tampilan, bukan bukti model/provider. Karena bearer statis yang sama dapat dipakai banyak klien, semua pemakainya sengaja digabung sebagai `static:shared`; header nama agent tidak dipakai sebagai identitas keamanan.
- `AgentRegistry` menyimpan status, aktivitas, riwayat tool, dan workplan aktif per principal di `<root>/.devbridge/agents.json`. Identitas OAuth client bukan bukti model/organisasi di balik client; labelnya hanya identitas client OAuth.
- Workplan tetap aset bersama per project: pembuat, assignee, dan assignment history dicatat terpisah. `handoff_workplan` hanya dapat dilakukan oleh assignee terautentikasi, mengalihkan assignment, dan mentransfer file lock task terkait. `resume_task` hanya dapat melanjutkan oleh assignee baru. Workplan lama dengan label agent bebas dimigrasikan saat pertama kali diklaim oleh principal autentikasi.
- `FileLockStore` menyimpan lease di `<root>/.devbridge/file-locks.json`; default 300 detik, rentang 30–3600 detik. Lease normal kedaluwarsa otomatis, pemilik saja yang dapat melepasnya, dan handoff mentransfer lock yang memiliki `task_id` sesuai. Konflik eksternal yang belum diselesaikan tetap dipertahankan meski lease kedaluwarsa; owner baru dapat mengambil alih lease tersebut, tetapi penulisan tetap diblokir sampai owner lock saat ini meninjau file dan memanggil `resolve_file_lock_conflict` dengan SHA-256 yang diverifikasi ulang server. State lock yang rusak/formatnya tidak dikenal menggagalkan startup (fail-closed), bukan diam-diam menghapus lease/conflict.
- Optimistic concurrency SHA-256 yang sudah ada tetap aktif bila caller mengirim `expected_version`; versi yang berubah ditolak dengan `VERSION_CONFLICT`. Gunakan `read_file` / `get_file_info` terbaru sebelum menulis.
- **Batas perlindungan:** watcher memberi deteksi pascaperubahan, bukan pencegahan terhadap efek samping arbitrary dari `run_command`, `run_shell`, `run_task`, atau server MCP eksternal. Jalur tersebut dapat mengubah file terkunci sebelum event watcher diproses; setelah terdeteksi, penulisan agent melalui FileService diblokir. Hindari menjalankan task/shell yang mengubah file terkunci; gunakan pembagian scope dan koordinasi workplan. Hanya satu workplan aktif bersama per project pada versi ini; status/riwayat agent tetap terpisah.

## Named Tunnel (setup sekali)

```bash
cloudflared tunnel login
cloudflared tunnel create devbridge
cloudflared tunnel route dns devbridge mcp.domainmu.com
# ~/.cloudflared/config.yml — lihat examples/cloudflared.config.yml (ingress HANYA ^/mcp)
devbridge start --root ./projectku --tunnel named --name devbridge --hostname mcp.domainmu.com
```

Quick Tunnel (`--tunnel quick`) meneruskan semua path; DevBridge tetap menolak non-`/mcp` yang datang via tunnel, tetapi untuk pemakaian rutin gunakan Named Tunnel.
