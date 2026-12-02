# Baseline Access + Tunnel NoteGen (DA-18-N15, DA-18-N16)

Berkas acuan berversi untuk deteksi drift konfigurasi Cloudflare Access,
tunnel, DNS, dan config cloudflared live. Baseline dibekukan dari evidence
18 Nov 2026 (integrator #17, Q1A): `fase1/evidence/q1a-api/`
(`create-summary.md`, `policy-service-auth.md`, `recon-summary.md`).
Tanggal baseline: 18 Nov 2026. Versi berkas ini: 1 (2 Des 2026, G-F2-6 W7-B).

Aturan berkas ini:

- TIDAK ADA nilai secret di sini: hanya nama, prefix ID, panjang, dan
  tanggal kedaluwarsa. Nilai token/aud/secret tidak pernah dicatat.
- Pemeriksaan berkala (seksi 6) bersifat baca-saja (GET). JANGAN memanggil
  API Cloudflare dari watchdog tanpa putusan kredensial yang terpisah
  (DA-18-N15 rekomendasi b).
- Setiap perubahan baseline yang disengaja dicatat di sini dengan tanggal
  + rujukan putusan, dan nomor versi berkas ini naik. Perubahan yang tidak
  tercatat di sini adalah drift sampai terbukti sebaliknya.

## 1. Aplikasi Access `notegen`

| Field | Nilai baseline |
|---|---|
| Nama aplikasi | `notegen` |
| Domain | `notegen.synapxs.my.id` |
| Type | `self_hosted` |
| ID aplikasi | 36 karakter, prefix `b1509b90` |
| `session_duration` | 24 jam (`24h`) |
| `auto_redirect_to_identity` | false |
| `enable_binding_cookie` | false |
| `app_launcher_visible` | true |
| `http_only_cookie_attribute` | true |
| `options_preflight_bypass` | false |
| `allowed_idps` | tepat 1 IdP (IdP yang sama dengan aplikasi dsh/Edge; prefix ID IdP `2109df23` pada aplikasi pembanding) |
| `aud` | ada, panjang 64 karakter (nilai tidak dicatat) |
| Tags | kosong |
| Jumlah policy | tepat 2 (seksi 2) |
| Dibuat | 2026-11-18T04:22:43Z |
| Akun | `Daivanfebrijuansetiya@gmail.com's Account`, ID 32 karakter prefix `5b654d` |

## 2. Policy aplikasi (tepat 2, tanpa bypass path, tanpa policy longgar)

### 2.1 Precedence 1: `Allow Daivan`

| Field | Nilai baseline |
|---|---|
| Nama | `Allow Daivan` |
| Decision | `allow` |
| Include | tepat 1 email: `daivanfebrijuansetiya@gmail.com` |
| Exclude | kosong |
| Require | kosong |
| Precedence | 1 |

### 2.2 Precedence 2: `Service Auth healthcheck`

| Field | Nilai baseline |
|---|---|
| Nama | `Service Auth healthcheck` |
| Decision | `non_identity` |
| Include | tepat 1 entri service_token, `token_id` = `notegen-healthcheck` (prefix `300c0b90`) |
| Exclude | kosong |
| Require | kosong |
| Precedence | 2 |
| Dipasang | PUT 11:33:32 WIB 18 Nov 2026 (AD-163) |

Catatan: policy kedua lolos tepi tetapi ditolak origin (AD-170), sehingga
secara fungsional tidak berguna untuk healthcheck; ia tetap memberi jalan
tepi ke konten statis lewat Caddy (tanpa data API tanpa sesi aplikasi).
Keberadaannya yang berkelanjutan adalah putusan tercatat AD-170, BUKAN
drift. `require` kosong pada kedua policy adalah keadaan TERCATAT yang
dikonfirmasi user (email-only, 11:12 WIB 18 Nov 2026), BUKAN drift.

## 3. Service token `notegen-healthcheck`

| Field | Nilai baseline |
|---|---|
| Nama | `notegen-healthcheck` |
| ID token | 36 karakter, prefix `300c0b90` |
| `client_id` | ada, panjang 39 karakter (nilai tidak dicatat) |
| `client_secret` | ada, panjang 54 karakter (nilai tidak dicatat) |
| Duration | `8760h` |
| `expires_at` | 2027-11-18T04:22:43Z |
| Dibuat | 2026-11-18T04:22:43Z |

## 4. Tunnel `notegen` + DNS + organisasi

| Artefak | Nilai baseline |
|---|---|
| Tunnel nama | `notegen` |
| Tunnel ID | 36 karakter, prefix `b309b975` |
| Tunnel dibuat | 2026-11-18T04:21:57Z |
| Tunnel status saat dibuat | `inactive` |
| `remote_config` | false |
| `tun_type` | `cfd_tunnel` |
| DNS record | CNAME `notegen` -> `<tunnel-id>.cfargotunnel.com`, `proxied` true |
| DNS nama penuh | `notegen.synapxs.my.id` |
| DNS dibuat | 2026-11-18T04:23:03Z |
| Zone | `synapxs.my.id`, status `active` |
| Organisasi Zero Trust `auth_domain` | `daivanlabs.cloudflareaccess.com` |
| Organisasi Zero Trust `name` | `tight-field-39a3.cloudflareaccess.com` |

## 5. Config cloudflared live (DA-18-N16 butir c)

Berkas live: `/data/home/notegen-tunnel/config.yml` (muse-2).

| Field | Nilai baseline |
|---|---|
| Ukuran | 2988 byte |
| SHA-256 | `a5c32587...` (prefix tercatat DA-18; hash lengkap dicatat ulang pada pemeriksaan berkala pertama sesudah berkas ini) |
| `tunnel` | UUID tunnel NoteGen (prefix `b309b975`, panjang 36) |
| `credentials-file` | `/data/home/notegen-tunnel/credentials.json` |
| `logfile` | `/data/home/notegen-tunnel/cloudflared.log` |
| Ingress | tepat 2 aturan: `notegen.synapxs.my.id` -> `http://127.0.0.1:3200`, lalu catch-all `http_status:404` |
| Placeholder pada nilai | 0 (substansi benar; header templat DRAF pada berkas live masih basi, lihat seksi 7) |

## 6. Pemeriksaan berkala (prosedur operator, baca-saja)

Frekuensi: mingguan, atau sesudah tiap perubahan dashboard/manual pada
artefak di atas. Pelaksana: operator/parent dengan kredensial Cloudflare
(metode rekon Q1A: CLI `cf.py`, hanya GET; respons ke berkas 0600 di
direktori 0700, lalu diringkas tanpa nilai secret).

Langkah:

1. GET aplikasi Access `notegen` (by ID prefix `b1509b90`): bandingkan
   SELURUH field seksi 1 + kedua policy seksi 2 (nama, domain, type,
   session, semua flag, allowed_idps, aud panjang, tags, jumlah policy,
   isi tiap policy termasuk include/exclude/require/precedence).
2. GET service token `notegen-healthcheck`: bandingkan seksi 3 (nama,
   prefix ID, duration, expires_at). Bila token dirotasi, catat di sini
   dengan tanggal + putusan; prefix ID yang berubah tanpa catatan
   adalah drift.
3. GET tunnel `notegen` + GET DNS `notegen.synapxs.my.id`: bandingkan
   seksi 4 (ID prefix, proxied true, content CNAME cocok prefix ID).
4. GET organisasi Zero Trust: bandingkan `auth_domain`.
5. Baca `config.yml` live (muse-2, baca-saja): bandingkan hash + ukuran
   + isi ingress dengan seksi 5.
6. Tulis hasil (tanggal, pemeriksa, COCOK/DRIFT per seksi) sebagai catatan
   pemeriksaan; bila DRIFT, eskalasi sebelum perubahan apa pun.

Verifikasi pasca-PUT: setiap PUT atas aplikasi/policy WAJIB diikuti GET
verifikasi atas SELURUH field baseline (seksi 1 + 2), bukan subset.
Celah yang dicatat DA-18-N15: verifikasi GET sesudah PUT 18 Nov 2026
hanya menyatakan field nama/domain/type/session/allowed_idps tidak
berubah; flag cookie/preflight/launcher/binding TIDAK tercakup dalam
verifikasi itu. PUT berikutnya harus menutup celah ini.

Yang dihitung drift: policy tambahan, perubahan email/include, perubahan
`token_id`, perubahan flag aplikasi, DNS tidak lagi proxied, perubahan
ingress config, perubahan `auth_domain`, token baru tanpa catatan.
Yang BUKAN drift: keadaan tercatat seksi 2 (require kosong, policy kedua
AD-170) dan perubahan yang sudah dicatat di berkas ini dengan putusan.

Status pemeriksaan: pemeriksaan ulang terhadap baseline ini BELUM
dijalankan pada batch G-F2-6 W7-B (butuh kredensial Cloudflare;
operator/parent). Terutang.

## 7. Butuh putusan / butuh jendela (terkait baseline ini)

- Header DRAF basi pada `config.yml` + `start-tunnel.sh` live
  (DA-18-N16 butir a): pembaruan header menjadi FINAL + tanggal
  pemasangan adalah pekerjaan JENDELA (jangan sentuh live dari meja).
  Templat `start-tunnel.sh` sudah diperbaiki untuk DA-18-N08 pada batch
  ini; pemasangan ulang + verifikasi E-A03-6 terutang pada jendela.
- Q6 retensi/rotasi `cloudflared.log` (DA-18-N16 butir b): BELUM DIPUTUS.
  Log tumbuh tanpa rotasi (13823 byte saat diamati 18 Nov 2026).
  Usulan: rotasi berbasis ukuran + retensi 30 hari selaras D-W6.
  Keputusan ada pada parent.
