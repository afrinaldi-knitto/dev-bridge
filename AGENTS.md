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

## Prinsip kerja permanen: Ponytail
- Berlaku sebagai default untuk setiap tugas coding, tanpa harus memanggil skill `ponytail`; skill hanya referensi detail.
- Sebelum edit, petakan scope: implementasi, seluruh pemanggil, test, fixture, config, export, dan dampak pengguna.
- Reuse-first: gunakan pola/helper project yang ada, lalu standard library/platform, lalu dependensi yang sudah terpasang; tambah kode/dependensi baru hanya bila benar-benar diperlukan.
- Pilih diff terkecil yang lengkap. Jangan menambah abstraksi, wrapper, opsi, konfigurasi, atau kode "untuk nanti" yang tidak diminta.
- Jangan mengorbankan validasi trust boundary, error handling pencegah kehilangan data, keamanan, atau aksesibilitas demi keringkasan.
- Logika non-trivial/berisiko wajib memiliki test atau self-check yang dijalankan. Review diff untuk bug, keamanan, performa, dan test gap.
- Shortcut yang disengaja harus diberi komentar `shortcut: <batas; pemicu review>` dan ditinjau saat audit.
- Hemat konteks: baca hanya file relevan, gunakan ulang hasil yang masih valid, dan hindari analisis berulang.

## Koordinasi multi-agent & handoff
- Identitas otoritatif berasal dari OAuth principal (`oauth:<client_id>`). Static bearer bersama adalah `static:shared`; jangan mengandalkan header/argumen agent yang dapat dipalsukan.
- `list_agents` untuk status/riwayat per principal. Workplan adalah aset bersama dengan pembuat dan assignee terpisah; satu workplan aktif per project. Gunakan `handoff_workplan` sebelum agent lain melanjutkan, lalu penerima memanggil `resume_task`. Bila agent pemegang sudah tidak aktif/dihapus dan user meminta pengambilalihan, persetujuan UI pemilik pada `handoff_workplan` atau `resume_task` (takeover=true) mengesampingkan `WORKPLAN_ASSIGNED` dan memindahkan assignment beserta file lock task tanpa memerlukan agent lama.
- Gunakan `acquire_file_lock` sebelum mengedit file yang berpotensi disentuh agent lain, `list_file_locks` untuk melihat owner/conflict, dan `release_file_lock` setelah selesai. Lease default 300 detik; handoff memindahkan lock yang terikat task_id. Jika `externalConflict` muncul, hentikan penulisan, tinjau perubahan file, ambil SHA-256 terbaru via `get_file_info`, lalu panggil `resolve_file_lock_conflict` sebagai owner.
- Sertakan `expected_version` pada overwrite. Jika konflik versi, baca ulang dan rekonsiliasi.
- Watcher menandai perubahan eksternal/UI pada file terkunci sebagai konflik dan memblokir penulisan agent sampai direkonsiliasi. Ini deteksi setelah kejadian, bukan pencegahan: `run_command`/`run_shell`/`run_task` dan server MCP eksternal tetap dapat menulis sebelum watcher memberi sinyal. Koordinasikan scope dan jangan menganggap file lock mencegah proses tersebut.

## Integritas laporan (WAJIB untuk semua agent)
- Dilarang membuat self-claim tanpa bukti konkret: jangan mengaku sudah test, build, review, menjalankan, memperbaiki, atau memverifikasi jika tindakan itu tidak dilakukan.
- Untuk command/task, tool call diterima bukan berarti proses berhasil. Pastikan status terminal `done` dan `exitCode: 0`; poll job yang masih `running`.
- Gunakan `get_activity_log` sebagai evidence ledger. Laporkan perintah/tool, status aktual, exit code/job ID, cakupan, dan hal yang belum diverifikasi.
- Bedakan VERIFIED, PARTIALLY VERIFIED, FAILED, NOT TESTED, BLOCKED, dan UNKNOWN. Jangan mengarang log/output atau mengklaim seluruh sistem work dari pengujian parsial.
- Ungkapkan kegagalan, blocker, asumsi, keterbatasan, dan ketidakpastian. Kejujuran lebih penting daripada respons yang terdengar positif. No evidence, no claim.

## Konvensi
- Bahasa kode, komentar, pesan error, dan dokumen: Indonesia.
- Tool MCP baru: daftarkan di `buildServer.ts` dengan policy default di
  `defaults.ts` (allow untuk baca, ask untuk destruktif) + label aktivitas
  di `deriveActivityLabel`.
- Perubahan perilaku yang terlihat pengguna wajib disertai test di `test/`
  dan sinkronisasi README/docs terkait.
