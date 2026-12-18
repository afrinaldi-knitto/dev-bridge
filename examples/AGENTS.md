# Rules project: <nama project>

> Salin file ini ke root project Anda sebagai `AGENTS.md`. DevBridge memuatnya
> otomatis ke konteks agent (`get_project_context`) untuk semua chat (Claude,
> Gemini, dll.) — tulis sekali, berlaku selamanya. Ganti semua `<...>`.

## Tujuan & konteks
<1–3 kalimat: project ini apa, untuk siapa, statusnya.>

## Cara menjalankan
- Setup: `<perintah instalasi dependensi>`
- Run: `<perintah menjalankan aplikasi>`
- Ready bila: `<pola log "siap" atau URL yang harus menjawab>`

## Cara verifikasi
- quick: `<perintah cek cepat, mis. typecheck>`
- full: `<perintah suite lengkap, mis. test + build>`
- smoke: `<bila ada: cara menjalankan lalu mengecek siap>`

(Selain ditulis di sini, daftarkan juga sebagai blok `verify` di
`devbridge.config.json` agar bisa dijalankan tool `verify_project`.)

## Area terlarang / hati-hati
- Jangan ubah: `<path/file sensitif, mis. generated/, kunci, konfigurasi produksi>`
- Butuh persetujuan dulu: `<mis. migrasi database, perubahan skema, publish>`
- Jangan sentuh: `.env`, kunci privat, kredensial apa pun.

## Konvensi
- Gaya kode/penamaan: <...>
- Bahasa dokumen/konten: <...>
- Format output akhir yang diinginkan pengguna: <...>

## Catatan khusus domain
<Hal-hal yang hanya berlaku di project ini: pipeline render, sumber data
eksternal, batas biaya/API berbayar, dsb.>
