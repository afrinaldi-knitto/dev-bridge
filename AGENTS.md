# Rules project: DevBridge

## Tujuan & konteks
DevBridge adalah MCP workbench lokal + Cloudflare Tunnel: chat (Claude/Gemini)
bekerja sebagai otak, DevBridge sebagai tangan yang mengeksekusi di mesin
pemilik — membaca/mengedit file project, menjalankan task, dan memastikan
perubahan tidak merusak project. UI lokal di `public/`, server di `src/server/`.

## Cara menjalankan
- Setup: `npm install`
- Build: `npm run build` (tsc server → `dist/`; server berjalan dari dist)
- Run: `node bin/devbridge.js start` (port default 7777, bind 127.0.0.1)
- Ready bila: log "DevBridge siap." atau kartu Pemeriksaan di UI hijau semua

## Cara verifikasi
- quick: `npm run typecheck`
- full: `npm test` lalu `npm run build`
- Bedakan kegagalan lama vs baru: catat hasil `npm test` sebelum perubahan
  bila ragu (baseline lewat tool verify_project/begin_task DevBridge juga bisa).

## Area terlarang / hati-hati
- `~/.devbridge/` (token & secret hash) — JANGAN PERNAH dibaca ke chat,
  di-commit, atau ditulis agent. Masking token adalah by design.
- Default keamanan server adalah bagian dari produk: jangan melonggarkan
  `localOnly`, OAuth approve, klasifikasi risiko perintah, atau validasi
  path checkpoint tanpa memahami model ancamannya (lihat docs/security.md
  dan bagian Keamanan README).
- `public/index.html` bisa punya perubahan UI yang belum di-commit oleh
  pemilik — jangan overwrite tanpa melihat `git diff` dulu.

## Konvensi
- Bahasa kode, komentar, pesan error, dan dokumen: Indonesia.
- Tool MCP baru: daftarkan di `buildServer.ts` dengan policy default di
  `defaults.ts` (allow untuk baca, ask untuk destruktif) + label aktivitas
  di `deriveActivityLabel`.
- Perubahan perilaku yang terlihat pengguna wajib disertai test di `test/`
  dan sinkronisasi README/docs terkait.
