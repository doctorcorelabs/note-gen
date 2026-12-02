# Runbook Pemulihan Operator: Akun Terkunci / TOTP Hilang

Status: prosedur darurat jalur database langsung (desain-auth.md
seksi 2.5 langkah 2). Dipakai bila pemilik akun tidak dapat masuk
sama sekali: kata sandi hilang DAN perangkat TOTP hilang atau
kode pemulihan habis, sehingga alur HTTP biasa (reset lewat email
atau login) tidak dapat dipakai.

Perhatian: ini prosedur DARURAT, bukan alur normal. Jalur normal
tetap alur HTTP (login, reset lewat email bila SMTP terpasang).
CLI `admin reset-password` dari desain-auth.md seksi 2.5 langkah 1
BELUM ADA; sampai CLI itu dibangun, prosedur di berkas ini adalah
satu-satunya jalan pemulihan operator. Membangun CLI tersebut tetap
terutang (DA-02-K05, DA-30-U-12).

## 0. Prasyarat (semua wajib)

- Akses shell ke rakitan server (tempat `api.env` dan
  `docker-compose.yml` berada).
- Akses `psql` ke database deployment yang sama, memakai
  `DATABASE_URL` dari `api.env` rakitan. JANGAN pernah memakai
  DATABASE_URL dari deployment lain.
- Operator dapat menunjukkan nilai SETUP_TOKEN dari env deployment
  ini sebagai bukti kewenangan atas deployment tersebut. Langkah
  SQL di bawah tidak memakai nilainya, tetapi bila operator tidak
  dapat menunjukkannya, HENTIKAN prosedur: itu berarti operator
  tidak memegang kredensial deployment.
- Kata sandi sementara yang memenuhi bentuk kata sandi server
  (12-128 code point, tanpa NUL). Kata sandi sementara TIDAK
  PERNAH ditulis di berkas repo, log, chat, atau riwayat shell.
  Kata sandi dibaca dari stdin saja.

## 1. Cadangkan dulu

Sebelum menyentuh apa pun, buat cadangan database:

```sh
pg_dump "$DATABASE_URL" -Fc -f "/tmp/notegen-recovery-$(date +%Y%m%d-%H%M%S).dump"
```

Catat nama berkas cadangan di laporan insiden. Bila `pg_dump`
gagal, HENTIKAN prosedur.

## 2. Pastikan database yang benar

```sh
psql "$DATABASE_URL" -c 'SELECT current_database();'
```

Cocokkan nama database dengan deployment yang dimaksud (live
atau staging). Salah database berarti memulihkan akun yang salah.

Cari akun yang dimaksud (email dibaca dari operator, bukan dari
riwayat shell bila memungkinkan):

```sql
SELECT id, email, totp_enabled, credential_epoch, status
FROM users WHERE lower(email) = lower('alamat@contoh.invalid');
```

Catat `id` (selanjutnya `:uid`). Bila tidak ada baris, HENTIKAN:
akun tidak ada, jangan membuat akun lewat SQL (akun pertama hanya
dibuat lewat endpoint setup).

## 3. Hitung hash kata sandi sementara

Hash dihitung dengan hasher server sendiri
(`server/src/auth/passwords.ts`, `Argon2PasswordHasher`:
Argon2id, memory 19456 KiB, time 2, parallelism 1, hash 32
byte, salt 16 byte), BUKAN dengan parameter lain. Bangun server
bila perlu (`pnpm --dir server build`), lalu jalankan skrip kecil
di `/tmp` yang membaca kata sandi dari stdin dan mencetak hash
PHC-nya:

```js
// /tmp/hash-temp-password.mjs (hapus sesudah dipakai)
import { createInterface } from 'node:readline';
import { Argon2PasswordHasher } from '/jalur/ke/dist/auth/passwords.js';
const rl = createInterface({ input: process.stdin });
rl.question('Kata sandi sementara: ', async (password) => {
  rl.close();
  const hash = await new Argon2PasswordHasher().hash(password);
  process.stdout.write(hash + '\n');
});
```

Jalankan dengan stdin dari terminal (`node /tmp/hash-temp-password.mjs`),
bukan dengan kata sandi di baris perintah. Periksa hash yang
dihasilkan berawalan `$argon2id$`. Hapus skrip sesudah dipakai.
Hash yang tercetak BOLEH disalin ke perintah SQL langkah 4 karena
hash bukan kata sandi; kata sandi mentahnya TIDAK PERNAH disalin
ke mana pun.

## 4. Jalankan pemulihan dalam satu transaksi

Semua langkah di bawah berjalan dalam SATU transaksi `psql`:
bila satu langkah gagal, semuanya batal. Ganti `:uid` dengan id
akun dari langkah 2 dan `:'hash'` dengan hash dari langkah 3.

```sql
BEGIN;
-- 1. Matikan TOTP dan buang semua materi TOTP akun ini: kredensial
--    aktif, tahap enrollment yang tertunda, dan kode pemulihan.
UPDATE users SET totp_enabled = false WHERE id = :uid;
DELETE FROM totp_credentials WHERE user_id = :uid;
DELETE FROM totp_enrollment_stages WHERE user_id = :uid;
DELETE FROM recovery_codes WHERE user_id = :uid;
-- 2. Ganti kata sandi, naikkan credential epoch (membatalkan semua
--    sesi yang luput dari penghapusan di bawah), dan cabut sesi
--    serta kunci akun (lockout) yang masih ada.
UPDATE users
SET password_hash = :'hash', password_changed_at = now(),
    credential_epoch = credential_epoch + 1
WHERE id = :uid;
DELETE FROM sessions WHERE user_id = :uid;
DELETE FROM account_lockouts WHERE user_id = :uid;
-- 3. Jejak audit manual. Baris ini TIDAK PERNAH memuat kata sandi,
--    token, secret, atau hash kredensial; hanya penanda metode.
--    Tipe event memakai 'password_changed' (katalog
--    desain-auth.md seksi 12.1) karena belum ada tipe khusus
--    pemulihan operator; tipe khusus itu tetap terutang.
INSERT INTO audit_events (user_id, actor_user_id, event_type, ip, user_agent, metadata)
VALUES (:uid, :uid, 'password_changed', NULL, 'operator-recovery',
  '{"method": "operator_recovery_direct_db", "totp_disabled": true}'::jsonb);
COMMIT;
```

Periksa jumlah baris tiap pernyataan: `UPDATE users` dua kali
masing-masing harus 1 baris; `DELETE FROM sessions` dan
`DELETE FROM account_lockouts` boleh 0 baris bila tidak ada sesi
atau kunci; `INSERT INTO audit_events` harus 1 baris. Bila angka
tidak cocok, `ROLLBACK` dan ulangi dari langkah 2.

Langkah kondisional, HANYA bila pemulihan ini karena dugaan
akun disusupi (bukan sekadar TOTP hilang): cabut juga token agen
akun tersebut, karena token agen adalah kredensial independen
yang tidak ikut batal oleh kenaikan epoch:

```sql
DELETE FROM agent_tokens WHERE user_id = :uid;
```

## 5. Verifikasi dan serah terima

1. Masuk lewat UI normal dengan email akun dan kata sandi
   sementara. Login HARUS berhasil tanpa TOTP.
2. Segera ganti kata sandi lewat `POST /api/auth/password/change`
   (bukan lewat SQL lagi): endpoint itu menaikkan epoch sekali
   lagi, membunuh semua sesi, dan mencatat event audit normal.
3. Daftarkan ulang TOTP dari UI bila akun memakai TOTP.
4. Sampaikan kata sandi sementara kepada pemilik akun DI LUAR
   BAND (lisan atau kanal yang sudah disepakati), jangan lewat
   chat, email, atau berkas. Pemilik akun WAJIB menggantinya pada
   login pertama (langkah 2 di atas).
5. Tulis laporan insiden: siapa, kapan, alasan, nama berkas
   cadangan langkah 1, dan id baris audit dari langkah 4. Jangan
   tulis kata sandi sementara di laporan.

## Yang TIDAK dilakukan prosedur ini

- Tidak membuat akun baru dan tidak membuka kembali setup.
- Tidak mengubah AUTH_SECRET, ENCRYPTION_KEY, atau SETUP_TOKEN.
- Tidak menyentuh token agen kecuali langkah kondisional di atas.
- Tidak menggantikan CLI `admin reset-password` (desain-auth.md
  seksi 2.5 langkah 1); CLI itu tetap terutang.
