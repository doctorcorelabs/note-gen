# Runbook Deploy: CSP dan SCRAM (Gelombang 4)

Status: DIPAKAI STACK LIVE sejak 18 Nov 2026 (AD-165/AD-182).
Berkas konfigurasi yang dibahas di sini (`infra/Caddyfile.prod`,
`infra/docker-compose.deploy.yml`, `infra/postgres/pg_hba.conf`)
disalin ke direktori rakitan (`/data/home/note-gen-web/`) dan
dipakai stack live lewat rakitan + override; berkas di repo ini
adalah sumbernya, bukan berkas mati. K-15 (image GHCR) tetap
terbuka sebagai utang fallback, bukan sebagai larangan yang sudah
dilewati: perubahan pada berkas di repo ini baru berlaku di live
sesudah disalin ke rakitan dan stack di-up ulang.

## 1. Rakitan deploy

Salin ke direktori rakitan (rencana: `/data/home/note-gen-web/`,
bukan git repo) sebagai satu paket:

- `infra/docker-compose.deploy.yml` sebagai `docker-compose.yml`
  rakitan. Jalankan compose dari direktori rakitan; jalur relatif
  di berkas mengasumsikan Caddyfile dan `postgres/` berada di
  samping berkas compose.
- `infra/Caddyfile.prod` sebagai `./Caddyfile.prod`.
- `infra/postgres/pg_hba.conf` sebagai `./postgres/pg_hba.conf`.
- Berkas env lokal rakitan `./api.env` dan `./postgres.env`, yang
  TIDAK PERNAH di-commit. Buat dari `.env.example` yang sesuai
  dengan nilai produksi; tiap nilai secret memakai placeholder
  CHANGE_ME di berkas example dan nilai nyata hanya di rakitan.

Bentuk pemanggilan compose kanonis (F-ABC-A1, AD-195/AD-196): dari
direktori rakitan, selalu sebut KEDUA berkas secara eksplisit
(`docker compose -f docker-compose.yml -f docker-compose.override.yml ...`)
atau tanpa `-f` sama sekali sehingga override termuat otomatis. Bentuk
satu `-f` DILARANG: ia menjatuhkan override, image terurai ke
`PLACEHOLDER_TAG`, dan registry menolak pull. Watchdog menegakkan
bentuk ini lewat guard (lihat `infra/watchdog/README.md`).

PERINGATAN (AD-182, DA-30-01): JANGAN menjalankan stack deploy
dengan `-f` dari direktori infra. Jalur relatif `env_file:
./api.env` di berkas compose terurai terhadap direktori proyek
compose, sehingga `-f` dari direktori infra memuat artefak lama
`/data/home/note-gen/infra/api.env` (1 kunci, hanya
`CF_ACCESS_AUD`) sebagai pengganti berkas env rakitan 22 kunci
`/data/home/note-gen-web/api.env`. Artefak lama itu TIDAK dimuat
oleh stack live dan tidak ada tindakan atas berkas itu (AD-182
butir 2); bahayanya adalah pemakaian ulang yang salah lewat
`-f`. Dengan berkas 1-kunci itu, API dapat naik sebagai
kombinasi dev-localhost tanpa Access, tanpa `DATABASE_URL`, dan
tanpa secret aplikasi. Satu-satunya jalur yang didukung adalah
menjalankan compose dari direktori rakitan
`/data/home/note-gen-web/`.

Kontrak variabel env (verifikasi sebelum `up` pertama):

- `postgres.env` memuat `POSTGRES_USER`, `POSTGRES_PASSWORD`,
  `POSTGRES_DB` (tanpa nilai default diam-diam; healthcheck gagal
  secara jujur bila variabel kosong).
- `DATABASE_URL` di `api.env` memakai kredensial yang sama dengan
  `postgres.env` (user, password, dan nama database yang sama).
  Ketidakcocokan berarti API tidak dapat terhubung; tidak ada
  fallback trust yang menyembunyikannya.

Direktori device untuk volume bind-backed WAJIB sudah ada di host
sebelum `up` pertama (lihat komentar volume di berkas compose).
Penempatan volume di bawah `/data` mengikuti usulan DEP-13
(D-DEP13-2); bila koordinator menolak bentuk itu, alternatifnya
adalah volume bernama polos ditambah bukti `docker info`.

## 2. CSP: Report-Only dulu, penegakan gated K-12

### 2.1 Kebijakan aktif (Tahap 1)

Caddy menetapkan header berikut HANYA pada respons blok fallback
ke `web:80` (halaman HTML/statis). Respons `/api/*` dan
`/api/health*` tidak membawa header CSP dari Caddy.

Header: `Content-Security-Policy-Report-Only`

```
default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; media-src 'self' blob: data:; frame-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; manifest-src 'self'; report-uri /api/csp-reports
```

Header pendamping pada cakupan yang sama:

- TIDAK ADA header `Reporting-Endpoints` (DIHAPUS per AD-140
  butir 5: `report-to` + `Reporting-Endpoints` menekan seluruh
  pengiriman laporan di Chrome 159; pelaporan memakai
  `report-uri` saja).
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin` (pengecualian hanya
  bila uji membuktikan worker/runtime plugin rusak, K-12g)
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  (DITERIMA AD-140 untuk MVP)
- `Strict-Transport-Security: max-age=31536000` (DITERIMA AD-140;
  tanpa includeSubDomains dan tanpa preload; hanya efektif lewat
  HTTPS; verifikasi efek pada deploy HTTPS pertama)

Tidak ada `X-Frame-Options` terpisah (`frame-ancestors` sudah ada).
Tidak ada `<meta>` CSP untuk halaman utama. `upgrade-insecure-requests`
dipertahankan karena skema yang dihadapi browser di balik perimeter
TLS adalah HTTPS; hapus direktif itu untuk deployment localhost
non-HTTPS, dan jangan mengambil bukti K-12 dari deployment
`http://` publik.

### 2.2 Verifikasi header (V1)

Jalankan di mesin yang memiliki Docker (Caddy lewat image
`caddy:2-alpine`); tidak ada binary Caddy di VM authoring.

```sh
# 1. Validasi konfigurasi (wajib lulus sebelum uji apa pun).
docker run --rm -v "$PWD/Caddyfile.prod:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile

# 2. Header atas /: tepat satu header Report-Only + pendamping.
curl -si http://127.0.0.1:3200/ | grep -i "^content-security-policy-report-only:\|^reporting-endpoints:\|^x-content-type-options:\|^referrer-policy:\|^cross-origin-opener-policy:\|^cross-origin-resource-policy:\|^permissions-policy:\|^strict-transport-security:"

# 3. API dan health: TIDAK ada header CSP dari Caddy; health tetap no-store.
curl -si http://127.0.0.1:3200/api/health/live | grep -i "^content-security-policy" || echo "OK: no CSP header on API"
curl -si http://127.0.0.1:3200/api/health/live | grep -i "^cache-control:"
```

Harapan: tepat satu header Report-Only pada `/` dengan string
persis seksi 2.1; nol header CSP pada `/api/*` dan health;
`Cache-Control: no-store` pada health tidak berubah. Header ganda
yang berpotongan adalah cacat konfigurasi, bukan pertahanan
berlapis: periksa jumlah kemunculan, bukan hanya keberadaan.

### 2.3 Uji kirim laporan

Endpoint `POST /api/csp-reports` sudah ada (204 kosong, tanpa
sesi, rate limit lokal 30/menit/IP, body 16 KiB, maks 10
laporan/request, log tersanitasi saja, tidak menyimpan). Uji
kedua format wire (legacy `application/csp-report` dan Reporting
API `application/reports+json`); keduanya dijawab 204 dan
rekaman lognya tersanitasi (tanpa query, token, atau nilai
secret). Banjir di atas 30/menit/IP dijawab 429.

Peringatan `trustProxy` (utang U2 V3-39bR): sampai `trustProxy`
di-wiring, `request.ip` adalah peer langsung (Caddy) sehingga
seluruh laporan berbagi satu ember 30/menit. Konfirmasi keadaan
wiring itu sebelum menafsirkan kehilangan laporan sebagai
ketiadaan pelanggaran.

### 2.4 Prosedur Report-Only sampai penegakan

1. Jalankan Tahap 1 atas seluruh alur (desain-h4-csp seksi 6.2):
   boot, login/setup/pengaturan, editor + worker lexer, KaTeX dan
   Mermaid, gambar `data:`/`blob:`, audio blob, WebSocket watcher
   same-origin, panel plugin nonaktif, dan alur iframe `srcdoc`.
2. Kumpulkan log pelanggaran; lampirkan log mentah tersanitasi.
   Klasifikasikan tiap pelanggaran: (a) cacat kode yang harus
   diperbaiki di kode; (b) pelonggaran beralasan dengan penunjuk
   kode pemicu; (c) pelanggaran jalur non-MVP yang diharapkan
   diblokir (bukti pertahanan bekerja).
3. Aturan lulus: 0 pelanggaran yang tidak dijelaskan. Pelanggaran
   yang belum diklasifikasikan memblokir penegakan.
4. Koordinator memutus tiap butir K-12 (desain-h4-csp seksi 5)
   dari bukti dan mencatatnya, termasuk selisih `worker-src`,
   `style-src 'unsafe-inline'` bersyarat, dan `'wasm-unsafe-eval'`.
5. Penegakan: ganti nama header menjadi `Content-Security-Policy`
   dengan nilai K-12 (kandidat tercatat di komentar akhir
   `Caddyfile.prod`), jalankan ulang V1 sampai V3, pantau laporan
   pelanggaran sebagai sinyal regresi. Pelaporan tetap aktif
   sesudah penegakan. Dua penghapusan WAJIB sebagai sub-langkah
   flip (DA-19-09): hapus `data:` dari `font-src` (sudah diputus
   AD-140 K-12f) dan dari `media-src` (kecuali bukti Report-Only
   menunjukkan kebutuhan), sesuai komentar kandidat di
   `Caddyfile.prod`.
6. Bila Tahap 1 menemukan skrip inline Next.js yang memecahkan
   boot atau kerusakan `srcdoc` yang tidak dapat dijelaskan,
   eksekusi BERHENTI di Report-Only dan kembali ke K-12. Tidak ada
   jalan pintas `'unsafe-inline'` untuk `script-src`.

Pemeriksaan build sebelum penegakan (V4): periksa HTML hasil
build static export untuk `<script>` inline tanpa `src` (A5) dan
CSS hasil build untuk URL font `data:` (K-12f); catat hasilnya.
Tanpa bukti build, K-12 tidak dapat diputus.

## 3. SCRAM untuk Postgres deploy

### 3.1 Mekanisme

- `infra/postgres/pg_hba.conf` (di-mount read-only, dipakai lewat
  `hba_file`) memuat dua baris saja, keduanya
  `scram-sha-256`: `local all all` dan `host all all all`. Tidak
  ada baris trust. Tidak ada baris replikasi: replikasi ditolak
  karena tidak ada baris yang cocok (fail closed).
- `command` service postgres menetapkan
  `password_encryption=scram-sha-256` secara eksplisit. PG17 sudah
  memakai nilai itu sebagai default; penetapan eksplisit menjaga
  perilaku bila default berubah dan membuat enkripsi terverifikasi
  lewat `SHOW password_encryption`.
- `POSTGRES_HOST_AUTH_METHOD` sengaja TIDAK dipakai: variabel itu
  hanya memengaruhi berkas HBA yang digenerasi entrypoint, dan
  berkas itu digantikan sepenuhnya oleh `hba_file` di sini.
- `password_encryption` hanya memengaruhi password BARU atau
  DIUBAH. Volume data lama yang passwordnya dibuat sebelum SCRAM
  wajib di-hash ulang (seksi 3.3).

### 3.2 Verifikasi (jalan atas container deploy)

```sh
# Enkripsi aktif dan berkas HBA yang dipakai adalah berkas khusus.
docker compose exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SHOW password_encryption;" -c "SHOW hba_file;"

# Verifier password berbentuk SCRAM (boolean saja; JANGAN pernah
# mencetak kolom passwd itu sendiri).
docker compose exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT usename, passwd LIKE 'SCRAM-SHA-256\$%' AS is_scram FROM pg_shadow;"

# Autentikasi password lewat TCP berhasil; tanpa password ditolak.
PGPASSWORD='<password-dari-postgres.env>' psql -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT 1;"
```

Harapan: `password_encryption` bernilai `scram-sha-256`,
`hba_file` menunjuk `/etc/postgresql/pg_hba.conf`, `is_scram`
bernilai true untuk tiap role, dan koneksi tanpa password
ditolak. Perintah `psql` lewat TCP di atas hanya berlaku bila
port Postgres dapat dijangkau dari mesin perintah; di stack
deploy, Postgres tidak mem-publish port host, jadi verifikasi
TCP dijalankan dari dalam jaringan compose (mis. lewat container
sekali-pakai pada network yang sama) atau lewat `docker compose
exec` dengan `-h` menunjuk nama service dari container lain.

### 3.3 Hash ulang volume lama

Bila volume `pgdata` sudah ada dari stack sebelum SCRAM dan
verifiernya bukan SCRAM (cek `is_scram` di seksi 3.2):

```sh
# Di dalam container postgres, sebagai role pemilik database.
# Ganti <password-baru> dengan nilai dari postgres.env rakitan.
docker compose exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE \"$POSTGRES_USER\" PASSWORD '<password-baru>';"
```

Jalankan ulang cek `is_scram` sesudahnya; hasilnya wajib true.
Jangan mengubah password lewat `POSTGRES_PASSWORD` saja: variabel
itu hanya dipakai entrypoint saat inisialisasi cluster kosong dan
tidak mengubah password role yang sudah ada.

### 3.4 Debug tanpa trust

Debug lewat `docker compose exec postgres psql` membutuhkan
`PGPASSWORD` karena tidak ada baris trust:

```sh
docker compose exec -e PGPASSWORD='<password-dari-postgres.env>' postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"
```

Jangan menambahkan baris trust sementara untuk debug; baris
sementara yang terlupakan adalah jalur tanpa autentikasi.

### 3.5 Prosedur wipe/reset rakitan produksi (bind volume)

`docker compose down -v` menghapus volume bernama, tetapi TIDAK
menghapus isi direktori device pada volume bernama yang
bind-backed. Tiga volume rakitan produksi memakai `driver_opts`
bind ke host (lihat seksi `volumes:` di
`infra/docker-compose.deploy.yml`):

- `pgdata` ke `/data/home/note-gen-web/data/pgdata` (data klaster,
  milik uid 70 postgres),
- `caddy_data` ke `/data/home/note-gen-web/data/caddy/data` (state
  Caddy, milik root),
- `caddy_config` ke `/data/home/note-gen-web/data/caddy/config`
  (state Caddy, milik root).

Bind mount workspace (`/data/home/note-gen-web/data/workspace` dan
`/data/home/note-gen-web/data/assets` pada service api) juga tidak
disentuh `down -v`.

Urutan wipe yang aman (DA-17-04):

1. Hentikan stack: `docker compose -f infra/docker-compose.deploy.yml down -v`.
2. Kosongkan isi ketiga direktori device di atas, tanpa menghapus
   direktorinya sendiri (direktori device wajib sudah ada sebelum
   `up` pertama). Penghapusan butuh hak akses tinggi karena
   berkas di dalamnya dimiliki uid berbeda (pgdata uid 70, state
   Caddy root); jangan memakai glob (`rm -rf <dir>/*`) karena
   glob tidak menangkap berkas tersembunyi dan gagal diam-diam
   bila ada nama berkas aneh. Kosongkan dengan perintah yang
   memperlakukan isi direktori secara eksplisit, mis. `find
   <dir> -mindepth 1 -delete` sesudah memastikan path-nya benar.
3. Verifikasi kosong: `ls -la` tiap direktori wajib menampilkan
   hanya `.` dan `..` sebelum stack dinaikkan lagi.
4. Naikkan stack lagi dan jalankan cek pasca-deploy seksi 2.

Jangan me-wipe bind mount workspace/assets; kedua direktori itu
berisi kode dan data aplikasi, bukan state yang bisa dibangun
ulang dari volume. Wipe hanya dilakukan atas instruksi eksplisit;
prosedur ini tidak pernah berjalan otomatis dari compose atau CI.

## 4. Mengapa klaster dev tetap memakai default entrypoint

Compose dev (`infra/docker-compose.dev.yml`) TIDAK diubah oleh
gelombang 4 dan TIDAK memakai berkas HBA khusus: Postgres dev
memakai berkas HBA yang digenerasi entrypoint image (default
entrypoint, termasuk trust lokal). Keputusan ini disengaja:

- Klaster dev adalah scratch single-tenant di mesin dev (muse-2),
  tanpa port yang dipublikasi ke host dan tanpa data produksi.
  Permukaan ancamannya adalah mesin dev itu sendiri, bukan
  jaringan.
- Alur debug dev (`docker compose exec postgres psql` tanpa
  password, healthcheck tanpa kredensial eksplisit) bergantung
  pada default entrypoint; mengubahnya menambah gesekan tanpa
  menambah keamanan yang berarti di lingkungan scratch.
- Batas keamanan yang diperkeras adalah jalur deploy. Dev dan
  deploy adalah dua konfigurasi berbeda dengan dua berkas compose
  berbeda; menyamakan keduanya akan mengaburkan batas itu dan
  berisiko memecahkan alur dev yang menjadi tumpuan gelombang 5
  untuk validasi T16.

Bila koordinator kelak memutuskan dev juga memakai SCRAM,
perubahannya adalah pekerjaan terpisah: mount berkas HBA yang
sama (atau varian dev) ke compose dev dan sesuaikan healthcheck
serta alur debugnya. Sampai keputusan itu ada, jangan menyalin
konfigurasi SCRAM deploy ke compose dev secara diam-diam.

## 5. Keputusan terbuka (pemilik: gelombang 5 / koordinator)

- K-12: DIPUTUSKAN AD-140 (tetap Report-Only untuk deploy Fase 1;
  penegakan ditunda ke slot khusus; nilai penegakan final dari
  bukti Report-Only + V3 injeksi).
- K-15: image GHCR web/api. Stack deploy SUDAH di-up sejak 18 Nov
  2026 lewat rakitan (AD-165/AD-182); K-15 tetap terbuka sebagai
  utang fallback (image GHCR belum dipakai), bukan sebagai
  larangan yang sudah dilewati.
- K-03: DIPUTUS AD-128 (image custom alpine + pgvector 0.8.7 dari
  sumber, dibangun di CI, by digest; lihat AD-1102). Larangan
  ganti image diam-diam tetap berlaku.
- Nilai `Strict-Transport-Security` dan daftar
  `Permissions-Policy` DIPUTUSKAN AD-140 (lihat seksi 2.1);
  verifikasi efek HSTS pada deploy HTTPS pertama masih terbuka.
- Konfirmasi wiring `trustProxy` sebelum menafsirkan log laporan
  CSP (seksi 2.3).
- Ratifikasi pengecualian K-09/K-18 untuk perilaku buang-field
  endpoint laporan (DEC-02); konfirmasi sebelum mengandalkan
  perilaku itu.
- T16 lewat proksi + `caddy validate` atas `Caddyfile.prod`:
  SELESAI (T16 lewat, AD-176; `caddy validate` RC=0 tercatat).

### 5.1 Direktif CSP yang tidak ada: daftar putusan (DA-19-08)

Direktif berikut TIDAK ADA di kebijakan Tahap 1 dan belum diputus
apakah perlu ditambahkan. Tiap butir di bawah adalah BELUM
DIPUTUS dan diputus pada slot penegakan (K-12), dari bukti
Report-Only + uji browser; JANGAN menambahkannya tanpa uji
browser dan tanpa putusan tercatat.

- `require-trusted-types-for 'script'` (Trusted Types): BELUM
  DIPUTUS. Menambahkannya tanpa uji browser berisiko memecahkan
  sink DOM (H-14 masih terbuka); diputus pada slot penegakan.
- `trusted-types`: BELUM DIPUTUS, sama seperti di atas.
- `Cross-Origin-Embedder-Policy` (COEP): BELUM DIPUTUS. COOP dan
  CORP `same-origin` sudah dipakai sebagai pilihan sadar interim
  (tidak ada kebutuhan SharedArrayBuffer); COEP diputus pada slot
  penegakan, dengan uji browser.
- `navigate-to`: BELUM DIPUTUS. Kemungkinan disengaja (tautan
  eksternal adalah fitur); diputus pada slot penegakan.
- `child-src`, `prefetch-src`, `script-src-elem`,
  `script-src-attr`, `style-src-elem`, `style-src-attr`: TIDAK
  PERLU PUTUSAN TERPISAH. Sudah tercakup fallback
  (`script-src`/`style-src`/`default-src`); cakupan fallback
  memadai, dicatat di sini sebagai putusan cakupan.

## 6. Layanan lain: larangan dan verifikasi pengganti (K-04/D-W7)

Wording F10 seksi 9.7 langkah 3/6 dan seksi 9.8 butir terakhir
yang memerintahkan verifikasi layanan lain "tetap listen"
(9Router/knock/museai) adalah BASI dan TIDAK BERLAKU. Kalimat itu
ditulis saat layanan tersebut aktif; keadaan kini berbeda: Edge
dan 9Router dimatikan atas permintaan user dan TETAP MATI. Jangan
mengikuti wording F10 mentah-mentah untuk butir ini.

Yang berlaku adalah larangan spesifikasi-watchdog seksi 6
(AD-138 butir 6, D-W7):

- Deploy dan watchdog NoteGen bukan urusan layanan lain: jangan
  menyentuh, memprobe untuk restart, me-restart, menghentikan,
  atau mengubah konfigurasi layanan knock (port 8899) dan museai
  (port 18610); jangan menyentuh, menghidupkan, me-restart, atau
  mengubah artefak Edge dan 9Router (port 20128).
- Semua perintah docker/compose bercakupan proyek NoteGen saja;
  jangan membuka port-publish instabox, mengubah pemetaan port
  host layanan lain, atau memakai port yang sudah dipakai
  layanan lain.
- Verifikasi pengganti (rencana-t16-deploy seksi 3.8 butir 3):
  konfirmasi Edge/9Router tetap mati + peta port tidak berubah +
  tidak ada gangguan pada layanan lain yang masih hidup.
  Ketidakhadiran Edge/9Router bukan kegagalan, bukan temuan, dan
  bukan pemicu tindakan apa pun.

## 7. Probe health watchdog: jalur AD-133 A1

Aturan pengecualian Access untuk probe health diputus AD-133
butir 1 (A1) dan diklarifikasi AD-148 butir 5-6. Panduan lengkap
arsitektur probe ada di `infra/watchdog/README.md` seksi "Jalur
probe (AD-133 A1)"; seksi ini hanya merangkum jalur yang sah
untuk operator runbook.

- `GET /api/health/ready` dan alias `GET /api/health`
  dikecualikan dari verifikasi Access HANYA untuk peer loopback
  (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`), dibaca dari soket
  saja, tanpa header. Probe yang tiba lewat Caddy (peer = IP
  container Caddy) wajib membawa JWT valid.
- Jalur pemanggilan watchdog yang sah hanya dua: (a) panggil API
  langsung di loopback, tanpa token; atau (b) lewat Caddy dengan
  service token valid. Tidak ada listener internal terpisah di
  Fase 1.
- `GET /api/health/live` dikecualikan untuk semua peer; itulah
  sebabnya curl live lewat Caddy di seksi 2.2 bekerja tanpa
  token. Live tidak membawa data pengguna.
- Probe Caddy-internal tanpa token yang mengharapkan 401 adalah
  PEMBANDING DIAGNOSTIK di samping probe otoritatif loopback
  langsung, bukan jalur pemanggilan ketiga. Jawaban 401/403 pada
  probe pembanding berarti jalur Caddy dijaga Access sebagaimana
  dirancang (masalah kredensial tepi, carve-out AD-133 butir 6),
  bukan kegagalan origin; jangan me-restart atas jawaban itu.
- Berkas service token dan formatnya diatur runbook Q1A dan
  `infra/watchdog/README.md` seksi "Berkas token"; runbook ini
  tidak menduplikasi aturan itu. Bila berkas token tidak ada
  atau formatnya salah, watchdog tunnel gagal bersih tanpa
  probe; itu masalah kredensial, bukan masalah tunnel.

## 8. Migrasi kontrak: DROP TABLE tanpa CASCADE + backup dulu

Aturan ini lahir dari DA-07-20. Migrasi kontrak 0004
(`server/drizzle/0004_m8-contract-tables.sql`) menjatuhkan
`api_tokens` dan `devices` dengan `DROP TABLE ... CASCADE`,
padahal satu-satunya foreign key yang relevan (ke `devices`)
sudah dijatuhkan di 0003 dan `api_tokens` tidak dirujuk siapa
pun: CASCADE di sana tidak perlu, dan diam-diam akan
menjatuhkan dependen yang tidak dikenal bila ada. Migrasi yang
sudah diterapkan tidak pernah diedit (forward-only, AD-25),
jadi 0004 dibiarkan apa adanya; aturan di bawah berlaku untuk
migrasi kontrak berikutnya.

- Sebelum migrasi kontrak apa pun berjalan, buat backup database
  dulu dan catat lokasi backup di log deploy. Tanpa backup yang
  terverifikasi ada, migrasi kontrak tidak jalan.
- Tulis `DROP TABLE <nama>` tanpa CASCADE. Bila ada dependen
  yang menghalangi, hapus dependen itu secara eksplisit di
  migrasi yang sama (atau di migrasi sebelumnya), dan sebutkan
  tiap dependen yang dihapus di pesan commit migrasi.
- Bila `DROP TABLE` tanpa CASCADE gagal karena dependen yang
  tidak dikenal, itu sinyal berhenti, bukan alasan menambah
  CASCADE: kenali dulu dependennya, putuskan nasibnya secara
  eksplisit, baru lanjutkan.

## Utang terbuka: prosedur rotasi kunci (G-F2-6 W10, 2 Des 2026)

Prosedur rotasi kunci langkah-demi-langkah BELUM ADA di runbook ini
(trunk 296acbee: grep `rotasi` = 0 hit). Prosedur itu DITUNTUT oleh
DEP-08 seksi 3 dan DEP-19 R-03 SEBELUM rotasi pertama. Status: UTANG
TERBUKA, pemilik: auth. JANGAN lakukan rotasi apa pun tanpa prosedur
tertulis. Kontrak BACKUP_ENCRYPTION_KEY + format `.ngwbackup` adalah
DESAIN-SAJA (DEP-09) sampai endpoint backup dibangun; 0 rujukan di
kode trunk 296acbee.
