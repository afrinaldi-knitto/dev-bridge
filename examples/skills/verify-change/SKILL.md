---
name: verify-change
description: Pastikan perubahan tidak merusak project dan project tetap bisa dijalankan.
when: setelah setiap kelompok perubahan, dan wajib sebelum melapor selesai
---
1. Bandingkan dengan baseline dari begin_task: kegagalan lama ≠ kegagalan baru.
2. Jalankan verify_project quick → perbaiki → ulangi (maks 5x untuk error yang sama).
3. Sebelum selesai: verify_project full; bila ada smoke, jalankan dan tunggu ready.
4. Untuk artefak non-kode gunakan matriks: config→parse, data→skema+jumlah baris, media→ffprobe, dokumen→cek tautan.
5. Laporkan perintah + hasil (exit code) sebagai bukti; sebutkan dengan jujur yang tidak bisa diverifikasi.
6. Bila gagal dan tak bisa diperbaiki: tawarkan git_restore ke checkpoint begin_task.
