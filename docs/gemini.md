# Menghubungkan DevBridge ke Gemini

Gemini (gemini.google.com) **tidak punya field header kustom**, jadi token Bearer statis tidak bisa dipakai di sana. Sebagai gantinya DevBridge sekarang menjadi **authorization server OAuth 2.1** untuk MCP:

- Discovery RFC 9728: `GET /.well-known/oauth-protected-resource` (+ varian `/mcp`), dipicu header `WWW-Authenticate: Bearer resource_metadata="…"` pada respons 401 `/mcp`.
- Discovery RFC 8414: `GET /.well-known/oauth-authorization-server` (dan `/.well-known/openid-configuration`).
- **Dynamic Client Registration** RFC 7591: `POST /oauth/register` — Gemini mendaftarkan dirinya sendiri bila field Client ID/Secret dikosongkan.
- **Authorization-code + PKCE (S256)**: `GET /oauth/authorize` → `POST /oauth/token`. Redirect URI Google (`oauth-redirect.googleusercontent.com`) diterima.
- **Refresh token tidak berotasi** (syarat Google agar koneksi tidak putus dan meminta re-link).
- Semua secret/token disimpan sebagai hash sha256 di `~/.devbridge/` (file ditulis lalu di-`chmod 0600` best-effort — berlaku di POSIX; di Windows izinnya mengikuti ACL folder profil pengguna).

Claude tidak terpengaruh: Bearer token statis dan secret-path tetap diterima di `/mcp`, berdampingan dengan OAuth access token.

## Prasyarat tunnel

Ingress Named Tunnel harus meneruskan **`/mcp` DAN `/(oauth|\.well-known)/`** — sudah tercermin di [examples/cloudflared.config.yml](../examples/cloudflared.config.yml) dan generator `configWriter`. Tanpa itu, discovery Gemini akan 404. Quick Tunnel meneruskan semua path, jadi langsung jalan.

## Cara 1 — Gemini app (gemini.google.com), tanpa Client ID/Secret (disarankan)

Sesuai syarat Google: akun personal 18+, History aktif, hanya dari web (setelah terhubung, muncul di mobile juga).

1. Jalankan DevBridge dengan tunnel:
   ```powershell
   node bin/devbridge.js start --root C:\path\projectmu --tunnel named --name devbridge --hostname mcp.domainmu.com --open
   ```
2. Di Gemini: **Settings → Connected Apps → Add a custom app**.
3. Isi **URL Server MCP**: `https://mcp.domainmu.com/mcp`. **Kosongkan** Client ID OAuth dan Rahasia klien OAuth. Klik **Berikutnya/Next** → setujui peringatan aplikasi kustom.
4. Gemini akan discovery → mendaftar (DCR) → membuka halaman persetujuan DevBridge di browser. Halaman itu **menunggu**: buka UI DevBridge lokal (`http://127.0.0.1:7777`), panel **OAuth (Gemini)**, lalu klik **Setujui** untuk permintaan yang baru kamu mulai. Halaman akan otomatis lanjut dan tools DevBridge muncul sebagai “Available actions”.
5. Di chat, ketik `@` dan pilih aplikasinya, lalu minta misalnya: *“Panggil get_project_context lalu jalankan typecheck.”*

Alur persetujuan ini adalah gerbang keamanan: client apa pun dari internet (termasuk yang mendaftar via DCR) tidak mendapatkan token sebelum pemilik mesin menyetujuinya di UI lokal. Permintaan kedaluwarsa dalam 10 menit.

## Cara 2 — Gemini app dengan Client ID/Secret manual

```powershell
node bin/devbridge.js oauth        # cetak Client ID + Client Secret statis
node bin/devbridge.js oauth --rotate-secret
```

1. Isi URL MCP seperti di atas, lalu buka **“Setelan tambahan / Tampilkan lebih banyak”** dan isi **Client ID OAuth** + **Rahasia klien OAuth** dari output perintah itu.
2. Lanjutkan seperti Cara 1 — tetap perlu klik **Setujui** sekali di panel OAuth UI lokal.

## Cara 3 — Gemini Enterprise (admin console)

| Field | Isi |
|---|---|
| MCP Server URL | `https://mcp.domainmu.com/mcp` |
| Authorization URL | `https://mcp.domainmu.com/oauth/authorize` |
| Token URL | `https://mcp.domainmu.com/oauth/token` |
| Client ID / Client Secret | dari `devbridge oauth` |
| Scopes | `mcp offline_access` |
| Enable PKCE Support | dicentang |
| Use HTTP Basic Authentication | boleh dicentang (server menerima Basic maupun body) |

Lalu **Verify Auth** dan setujui permintaan di UI lokal saat halaman persetujuan muncul.

## Aset biner dari chat (gambar/audio/video → folder project)

Aset yang digenerate di chat Gemini (Nano Banana untuk gambar, Speech untuk suara, Lyria untuk musik) bisa langsung ditulis ke folder project lewat tool biner — tidak perlu download manual. Semua path relatif terhadap root project, melewati PathGuard yang sama (tidak bisa keluar root, tidak bisa menulis ke `node_modules/`), dan ditulis atomik.

**File kecil — satu panggilan:**

```text
write_binary_file { path: "output/episode-baru/assets/cover.jpg", content_base64: "<base64>" }
```

Folder induk dibuat otomatis. Responsnya hanya `{path, sha256, bytes}` (hemat token). Untuk menimpa file yang ada, kirim `expected_sha256` dari `get_file_info` agar tidak menimpa perubahan lain secara tidak sadar; `create_only: true` menolak bila file sudah ada.

**File besar — upload bertahap (chunked):**

```text
begin_binary_upload  { path: "assets/voiceover.wav", total_bytes: 4839200, sha256: "<sha256 utuh>" }
  -> { upload_id, max_chunk_bytes }
append_binary_chunk  { upload_id, index: 0, content_base64: "<≤512KB ter-decode>" }
  -> { received_bytes, next_index: 1 }        // kirim berurutan sesuai next_index
append_binary_chunk  { upload_id, index: 1, content_base64: "…" }
  …
commit_binary_upload { upload_id }            // verifikasi sha256, lalu rename atomik ke path sasaran
```

Chunk yang loncat/urutan salah dibalas `CHUNK_OUT_OF_ORDER` (laporkan index yang diharapkan server), hash meleset dibalas `VERSION_CONFLICT` dengan sha256 aktual — staging dipertahankan sampai kamu `abort_binary_upload`. `get_binary_upload_status` bisa dipakai untuk memeriksa progres/resume. Sesi kedaluwarsa setelah 1 jam tanpa aktivitas.

**Membaca biner kembali ke chat:** `read_binary_file {path, offset, max_bytes}` mengembalikan jendela base64 (`next_offset`/`truncated` untuk paging), dan `get_file_info {path}` memberi `bytes + sha256 + mime` tanpa mengunduh isinya.

**Batas ukuran** (`devbridge.config.json` di root project):

```json
{ "limits": { "maxBinaryBytes": 524288000, "maxChunkBytes": 1048576 } }
```

Default `maxBinaryBytes` 64 MB (maksimum itu 500 MB untuk video). Catatan realistis: base64 dikirim lewat argumen tool oleh model, jadi file raksasa pada akhirnya tetap dibatasi kemampuan output model — untuk video besar, kompres/downscale dulu atau kirim bertahap dalam banyak chunk; server tidak membatasi jumlah chunk selain total di atas. Folder staging ada di `.devbridge/uploads/` dan dibersihkan saat sesi selesai/abort/kedaluwarsa.

Contoh alur penuh yang lazim: generate gambar di chat → `write_binary_file` ke `assets/` → edit kode generator dengan `str_replace` → `run_task render` → baca thumbnail hasil render dengan `read_binary_file` bila perlu diperiksa.

## Fallback tanpa OAuth

Bila OAuth dimatikan (`"oauthEnabled": false` di `devbridge.config.json` atau env `DEVBRIDGE_OAUTH_DISABLED=1`), Gemini tetap bisa memakai URL secret-path tanpa field apa pun: `https://mcp.domainmu.com/mcp/<token-devbridge>` dengan Client ID/Secret kosong (mode “None” di Enterprise). URL berisi token adalah kredensial — jangan dibagikan.

## Troubleshooting

| Gejala | Penyebab & perbaikan |
|---|---|
| Gemini: “/.well-known/oauth-protected-resource does not exist” | Ingress tunnel belum meneruskan `/.well-known` (lihat Prasyarat tunnel), atau URL bukan persis `…/mcp`. |
| Halaman persetujuan tidak pernah selesai | Belum ada yang klik **Setujui** di panel OAuth UI lokal. Cek panel itu; permintaan yang tidak dikenal sebaiknya **Tolak**. |
| `invalid_redirect_uri` | Redirect URI bukan `oauth-redirect.googleusercontent.com`, bukan `localhost`, dan tidak terdaftar saat DCR. |
| Setelah restart DevBridge Gemini minta login ulang sekali | Access token lama kedaluwarsa; refresh token tersimpan (hash) di `~/.devbridge/oauth-tokens.json` sehingga Gemini seharusnya cukup me-refresh — bila file itu terhapus, lakukan persetujuan ulang sekali. |
| Claude tiba-tiba membuka alur OAuth | Claude membaca `WWW-Authenticate` saat token statisnya salah/kedaluwarsa. Perbarui header Bearer di Claude, atau matikan OAuth (`oauthEnabled: false`). |
