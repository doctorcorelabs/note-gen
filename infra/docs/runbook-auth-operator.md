# Runbook Operator Auth

Prosedur operator untuk akun dan lockout (desain-auth.md seksi 1.8
dan 6.3). Tidak ada endpoint buka-lockout di MVP dan tidak ada
endpoint ganti password umum; semua langkah di bawah ini adalah
tindakan operator langsung ke database, bukan lewat API.

## 1. Batasan MVP yang diterima: tanpa daftar password umum (DA-03-F17)

Aturan password yang berlaku adalah aturan panjang saja: minimal
12 karakter, maksimal 128 karakter, tanpa aturan kompleksitas
kaku (desain-auth 1.8). Tidak ada daftar password umum/lemah
(denylist/blocklist) di deployment ini: password 12 karakter yang
trivial tetap diterima bila memenuhi panjang.

Ini adalah batasan MVP yang diterima, bukan cacat yang belum
diketahui: desain-auth 1.8 mengizinkan MVP tanpa daftar ("daftar
tidak wajib di MVP; bila tidak ada daftar, aturan panjang saja yang
berlaku dan ketiadaan daftar dicatat"), dan berkas ini adalah
catatan ketiadaan daftar tersebut. Bila suatu hari daftar
ditambahkan, penolakannya wajib memakai pesan validasi generik
bentuk password, agar keanggotaan daftar tidak bocor ke penyerang.

## 2. Membuka lockout akun sebelum waktunya (DA-03-F18)

### 2.1 Kapan prosedur ini dipakai

Lockout progresif per akun (desain-auth 6.3, tabel
`account_lockouts`): 5 kegagalan berturut-turut mengunci akun,
tangga 15 menit / 1 jam / 4 jam / 24 jam (tingkat 4 ke atas
mentok 24 jam). Lockout hanya memblokir login baru; sesi yang
sudah valid tetap dapat dipakai selama lockout.

Prosedur ini hanya untuk membuka lockout sebelum waktunya habis.
Coba dulu jalan yang tidak butuh akses DB langsung, karena
keduanya membersihkan lockout dalam transaksi yang sama dengan
perubahan kredensialnya (DA-03-F13):

1. Pemilik akun memakai reset password lewat email: reset yang
   berhasil menghapus baris `account_lockouts` akun itu.
2. Admin memakai restore akun (`POST /api/admin/users/:id/restore`):
   restore menghapus baris lockout akun itu.

Bila kedua jalan itu tidak dapat dipakai (misal pemilik tidak
dapat menerima email reset dan tidak ada admin yang dapat
merestore), barulah pakai prosedur DB langsung di bawah ini.

### 2.2 Prasyarat

- Akses `psql` langsung ke database deployment yang bersangkutan
  (dev, staging, atau live; pastikan DSN-nya benar sebelum
  menjalankan apa pun).
- Alasan pembukaan lockout sudah dicatat (lihat 2.4) sebelum
  perintah hapus dijalankan.

### 2.3 Prosedur

Periksa dulu keadaan lockout akun itu (ganti
`pemilik@example.invalid` dengan email akun):

```sql
SELECT u.id, u.email, l.consecutive_failures, l.lockout_level,
       l.locked_until, l.last_failure_at
FROM users u
LEFT JOIN account_lockouts l ON l.user_id = u.id
WHERE u.email = 'pemilik@example.invalid';
```

Bila `locked_until` NULL atau sudah lewat, akun tidak terkunci;
jangan jalankan perintah hapus. Bila akun terkunci, hapus baris
lockoutnya:

```sql
DELETE FROM account_lockouts
WHERE user_id = (SELECT id FROM users WHERE email = 'pemilik@example.invalid');
```

Perintah hapus harus mengembalikan tepat 1 baris terhapus.
Verifikasi sesudahnya dengan query periksa di atas: baris lockout
harus sudah tidak ada (`consecutive_failures`, `lockout_level`,
`locked_until` NULL).

### 2.4 Pencatatan alasan

Catat alasan pembukaan lockout di catatan operator deployment
(tanggal, email akun, siapa yang membuka, mengapa menunggu
habisnya lockout tidak dapat diterima). Alasan yang dicatat
adalah syarat desain-auth 6.3 untuk pembukaan sebelum waktunya.

### 2.5 Peringatan

- Menghapus baris lockout TIDAK mencabut sesi yang valid dan
  TIDAK mengubah password: sesi yang ada tetap dapat dipakai.
  Bila dugaan kompromi memerlukan pencabutan sesi, mekanismenya
  adalah epoch bump / `logout-all`, bukan penghapusan lockout.
- Menghapus baris lockout mereset penuh hitungan kegagalan dan
  tingkat lockout (login berhasil berikutnya mulai dari tingkat
  0). Jangan membuka lockout akun yang sedang diserang aktif
  tanpa alasan yang kuat: penyerang mendapat 5 percobaan baru.
- Jangan pernah menjalankan prosedur ini terhadap database live
  tanpa memastikan DSN menunjuk database yang dimaksud. Uji
  prosedur di scratch, bukan di DB live, bila ragu.
- Lockout maksimal 24 jam; bila tidak ada urgensi, menunggu
  habisnya lockout selalu lebih aman daripada membukanya.
