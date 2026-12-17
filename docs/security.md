# Keamanan DevBridge

Ringkasan threat model (rencana §8) dan mitigasi yang sudah diimplementasikan:

| Ancaman | Mitigasi di kode |
|---|---|
| URL tunnel bocor | Bearer token wajib di `/mcp` (timing-safe compare, `src/server/auth/bearer.ts`), rate limit 300 req/menit/IP, rotasi via `devbridge token --rotate`. Tambahkan WAF rule IP Anthropic di Cloudflare untuk pengerasan ekstra. |
| Path traversal / symlink escape | `resolveSafe` (`src/server/core/pathGuard.ts`): realpath root, cek relatif, realpath ancestor terdekat untuk deteksi symlink escape, tolak NUL byte & path absolut luar root. |
| Baca rahasia (`.env`, `*.key`, `*.pem`) | Denylist default (`src/server/config/defaults.ts`) ditolak dengan `DENIED_PATH`, termasuk dari `search`. |
| Tulis ke `.git/` / `.devbridge/` / `node_modules/` | `isWriteDenied` menolak semua mutasi ke prefix tersebut. |
| Eksekusi perintah sembarang | **Keputusan sadar pemilik (diperbarui): agent boleh mengeksekusi perintah bebas langsung** via `run_command` (argv tanpa shell) dan `run_shell` (shell penuh) tanpa allowlist — `devbridge.config.json` kini hanya preset opsional untuk `run_task`. Konsekuensinya agent yang terhubung memiliki kuasa eksekusi penuh sebagai user mesin (setara terminal). Rem yang tersisa: **kill switch** menahan keduanya, policy dapat diubah pemilik menjadi `run_shell: "ask"` / `run_command: "ask"` (+restart) untuk persetujuan per eksekusi, env tetap dibersihkan (`*_TOKEN`/`*_KEY`/`AWS_*` dibuang), output diredaksi, timeout & batas output berlaku, semua tercatat di Activity Log. `run_task` bernama tetap tervalidasi `argsSchema` seperti sebelumnya. |
| Rahasia bocor lewat output task | Output task diredaksi (`util/redact.ts`): pola token kunci, `password=…`, blok private key. |
| UI lokal diserang web lain (CSRF/DNS rebinding) | Bind `127.0.0.1` saja; middleware `localOnly` menolak Host non-lokal, Origin non-lokal, dan **semua request berheader `CF-*`** (tidak pernah melayani UI/API via tunnel → 404). Launch key sekali pakai ditukar menjadi cookie `HttpOnly; SameSite=Strict`. |
| Perubahan agent merusak | Checkpoint otomatis (backup per-file) sebelum mutasi pertama per sesi, `delete_path` ke trash `.devbridge/trash/`, restore 1 klik dari UI. |
| Aksi berisiko tanpa izin | Policy per-tool `allow/ask/deny` (`move_path`/`delete_path`/`git_restore` default `ask`, `install` per-task `ask`); approval timeout 45 dtk → `APPROVAL_TIMEOUT`. |
| Agent tak terkendali | **Kill switch** di UI menolak semua mutasi agent dan membatalkan job aktif. |
| Resource exhaustion | Timeout per task, ring buffer output 1 MB, batas ukuran baca/tulis, satu job aktif per nama task, `run_task` maks menunggu 60 dtk lalu polling (`get_task_output`) — menghindari timeout proxy Cloudflare ±100 dtk (524). |

## Task dikelola agent (keputusan sadar pemilik)

Atas permintaan pemilik, `devbridge.config.json` **boleh ditulis agent** (lewat tool `register_task`/`unregister_task` atau `write_file`/`str_replace` langsung) dan perubahan langsung berlaku via live-reload — pemilik tidak perlu mengedit config manual hanya agar agent bisa menjalankan perintah sesuai rencananya. Konsekuensinya disadari penuh: agent yang terkompromi (mis. prompt injection dari isi file) bisa mendaftarkan perintahnya sendiri. Pengaman yang tersisa dan tidak menghambat automasi:

- Definisi task divalidasi skema (`cmd`/`args` polos tanpa karakter shell-meta; spawn selalu `shell:false`) sebelum disimpan — penulisan ditolak utuh bila tidak valid.
- Config yang tidak valid saat live-reload **tidak mengosongkan** allowlist: task terakhir yang valid tetap dipakai.
- Pemilik tetap bisa mengunci kapan pun: set policy `"register_task": "ask"` / `"write_file": "ask"` di config + restart, atau tekan **kill switch** di UI (menolak semua mutasi agent termasuk registrasi).
- Semua registrasi tercatat di Activity Log (`register_task` dengan cmd+args).

## Yang BELUM diimplementasikan (dari rencana)

- OAuth 2.1 **sudah** diimplementasikan untuk connector tanpa header kustom (Gemini): discovery RFC 9728/8414, DCR RFC 7591, authorization-code + PKCE S256, refresh token tidak berotasi. Karena DCR terbuka bagi siapa pun yang menemukan URL publik, persetujuan authorize dari tunnel **ditahan** sebagai pending dan hanya diteruskan setelah pemilik mesin menyetujuinya di UI lokal (panel OAuth) — pendaftar tidak bisa menyetujui dirinya sendiri. Matikan dengan `"oauthEnabled": false` / `DEVBRIDGE_OAUTH_DISABLED=1` bila hanya ingin Bearer statis/secret-path. Detail: [gemini.md](gemini.md).
- Eksekusi task di container Docker (Fase 3) — hanya buka project tepercaya; `npm test/build` menjalankan kode project sebagai user kamu.
- WAF/rate-limit Cloudflare bersifat konfigurasi dashboard, bukan kode aplikasi: buat Custom Rule untuk path `/mcp` (batasi ke rentang IP Anthropic bila tersedia) dan Rate Limiting Rule. Jangan menaruh Cloudflare Access interaktif di depan `/mcp`.

## Named Tunnel (setup sekali)

```bash
cloudflared tunnel login
cloudflared tunnel create devbridge
cloudflared tunnel route dns devbridge mcp.domainmu.com
# ~/.cloudflared/config.yml — lihat examples/cloudflared.config.yml (ingress HANYA ^/mcp)
devbridge start --root ./projectku --tunnel named --name devbridge --hostname mcp.domainmu.com
```

Quick Tunnel (`--tunnel quick`) meneruskan semua path; DevBridge tetap menolak non-`/mcp` yang datang via tunnel, tetapi untuk pemakaian rutin gunakan Named Tunnel.
