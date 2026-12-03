# Seed automation NeuGI

File `neugi-automations.json` berisi automation Bahasa Indonesia dari FLOW-MAP.md
(comment-to-DM WEB, AMAN, Template C, Template D, lead capture DM, FAQ DM).
Semuanya diimpor sebagai **DRAFT (mati)** dan tidak pernah diaktifkan oleh script.

## Import

```bash
node scripts/import-neugi-seeds.mjs
```

Script memakai endpoint console yang sama seperti `scripts/fc.mjs`
(create dari template blank, simpan graph sebagai draft, rename).
Butuh `ADMIN_PASSWORD` di `.env` dan alamat Worker di `src/brand.ts` atau
`FEWCHAT_URL` di `.env`. Jalankan dulu di instalasi uji.

## Sebelum publish

Tiap seed masih berisi placeholder `[isi]` dan `media_id` placeholder.
Sebelum publish dari editor:

1. Isi semua `[isi]` dengan resource nyata (link audit, isi 3 cek AMAN, daftar FAQ).
2. Ikat `media_id` ke ID postingan Instagram yang benar (lihat `fc posts`).
   Keyword terikat ke postingan: keyword yang sama di postingan lain tidak
   otomatis memakai resource yang sama.
3. Periksa balasan publiknya (Template E: "Siap kak, cek DM ya.").
4. Uji dengan tombol Test di editor (kode 3 digit, DM ke akun dari akun kedua).

Jangan publish automation apa pun yang masih berisi `[isi]`.
Jangan aktifkan keyword yang sama untuk resource berbeda sebelum pemisah
per postingan terverifikasi (FLOW-MAP.md, Flow 1).

## Isi seed

| Automation | Trigger | Status |
|---|---|---|
| NeuGI - Komen WEB ke DM audit | Komen WEB, postingan batch-1 b8 | DRAFT |
| NeuGI - Komen AMAN ke DM 3 cek | Komen AMAN, postingan batch-2 c8 | DRAFT |
| NeuGI - Komen umum ke DM (Template C) | Komen GEMINI, postingan batch-1 a8 | DRAFT |
| NeuGI - Komen opini (Template D) | Komen SETUJU, postingan batch-2 b8 | DRAFT |
| NeuGI - DM lead: tanya kebutuhan dulu | DM INFO, tanya kebutuhan, arahkan ke rangga@neugi.com | DRAFT |
| NeuGI - DM FAQ | DM FAQ, daftar FAQ masih [isi] | DRAFT |

Keyword lain dari FLOW-MAP (CHIP, APPLE, NVDA, QWEN, WHISPER, KOKORO, PATCH,
SWAP, RUMBLE, DOMAIN, CODE, OLLAMA, BELAJAR) belum punya resource yang
diketahui, jadi tidak dibuatkan seed. Tambahkan barisnya ke FLOW-MAP dulu,
baru buat seed setelah resourcenya ditetapkan.
