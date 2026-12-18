---
name: safe-edit
description: Mengedit file dengan aman — urutan baca, versi, dan batas ukuran.
when: sebelum mengubah file teks/biner apa pun lewat DevBridge
---
1. Selalu read_file (atau get_file_info untuk biner) sebelum edit; catat version/sha256.
2. Perubahan kecil: str_replace dengan expected_version dari bacaan terakhir.
3. write_file HANYA untuk file baru atau penulisan ulang menyeluruh dari isi yang dibaca UTUH (bukan rentang/max_chars). Guard server menolak penyusutan >50% (SHRINK_BLOCKED); bila pengecilan disengaja pakai allow_shrink=true.
4. File biner: write_binary_file sekali jalan untuk kecil; upload bertahap (begin→append→commit) untuk besar; verifikasi sha256 saat commit.
5. Jangan edit file hasil generate manual bila sumbernya bisa diubah di generator-nya.
6. Setelah edit berkelompok: verify_project quick (skill verify-change).
