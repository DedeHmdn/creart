# creart

CLI Node.js tanpa dependensi untuk **CreArt AI** (`creartai.com`): generate gambar, edit foto, upscale, generate video, dan animasi dari gambar. Dibangun dari hasil reverse engineering aplikasi Android CreArt v3.1.0 dan bundle web resminya.

```
node creart.js image "kucing oranye di meja kayu, cahaya jendela" --ratio 16x9
```

```
completed · Auto · 16x9 · 5 kredit · sisa 90
id     5kaDFb6wimwpTv4QPG14
file   /home/user/creart-5kaDFb6w.webp
url    https://...r2.cloudflarestorage.com/...
```

## Status

| Perintah | Butuh Pro | Diuji ke server asli |
|---|---|---|
| `login` / `credits` / `models` | tidak | ya |
| `image` (text-to-image) | tidak | ya |
| `edit` (image-to-image, effect) | tidak | ya |
| `upscale` 2x/4x | tidak | ya |
| `video` (text-to-video) | **ya** | request tervalidasi, akun free ditolak `pro_required` |
| `animate` (image-to-video) | **ya** | request tervalidasi, akun free ditolak `pro_required` |
| `history` / `status` / `get` | tidak | ya |

Akun anonim gratis CreArt dapat **100 kredit/hari**. Harga per operasi mengikuti respons `/api/image-models` (Auto: t2i 5, i2i 10, upscale 2x 10, upscale 4x 20 kredit).

## Pasang

Butuh **Node.js 22+** (memakai `fetch`, `FormData`, `Blob`, dan `WebSocket` bawaan). Tidak ada `npm install`.

```bash
git clone https://github.com/DedeHmdn/creart
cd creart
node creart.js login
```

Saat `login`, CLI:

1. Membuat akun anonim Firebase lewat Identity Toolkit.
2. Membuka Chrome/Chromium **headed** ke `creartai.com/profile`.
3. Mengambil token reCAPTCHA Enterprise, menukarnya menjadi Firebase App Check token.
4. Menyimpan sesi di `~/.config/creart/session.json` (mode `0600`).

Token App Check berlaku 1 jam. CLI akan otomatis mint ulang saat token kedaluwarsa atau saat server menolaknya (`401 App Check token is invalid`).

### Linux tanpa desktop

Chromium headed membutuhkan display. Kalau `DISPLAY` kosong, CLI menyalakan **Xvfb** sendiri:

```bash
sudo apt install chromium xvfb        # Debian/Ubuntu
```

Alternatif tanpa browser: ambil token App Check dari sesi web yang sudah login, lalu:

```bash
node creart.js login --appcheck "eyJhbGciOi..."
# atau per perintah
node creart.js image "..." --appcheck "eyJhbGciOi..." --no-browser
```

Token juga bisa diberikan lewat env `CREART_APPCHECK`. Lokasi Chrome bisa dipaksa lewat `CHROME_PATH`.

## Perintah

### Login dan akun

```bash
node creart.js login                 # buat sesi + mint App Check
node creart.js login --new           # buang sesi lama, buat akun anonim baru
node creart.js whoami                # uid, plan, kredit
node creart.js credits               # saldo dan limit harian
node creart.js logout                # hapus sesi
```

### Gambar

```bash
node creart.js image "prompt" [opsi]
  -m, --model ID      auto (default) atau id dari `models`
  -r, --ratio R       1x1, 4x5, 5x4, 3x4, 4x3, 2x3, 3x2, 9x16, 16x9
  -s, --style ID      cinematic, anime, watercolor, pixelart, ...
      --seed N        seed tetap
      --enhance       prompt enhancer
      --resolution R  quality untuk model yang mendukung
  -o, --out FILE      simpan ke FILE atau folder
      --no-download   jangan unduh
      --json          keluarkan JSON mentah
```

Contoh:

```bash
node creart.js image "lighthouse in a storm" --ratio 16x9 --style cinematic
node creart.js image "kawaii corgi dengan bubble tea" --style kawaii -o corgi.webp
node creart.js image "sebuah kota futuristik" --seed 12345 --enhance
```

### Edit foto

Input bisa file lokal (di-upload ke `/api/input-image`) atau URL publik.

```bash
node creart.js edit foto.jpg "jadikan lukisan cat air" --style watercolor
node creart.js edit foto.jpg "pakai jaket kulit" --effect cowboy
node creart.js edit https://contoh.com/foto.jpg "hilangkan latar belakang"
```

Opsi sama dengan `image`, plus `--effect ID` (lihat `node creart.js models` untuk model; daftar effect ada di `GET /api/effects`).

### Upscale

```bash
node creart.js upscale foto.jpg --factor 2 -o hasil-2x.webp
node creart.js upscale https://contoh.com/foto.jpg --factor 4
```

Faktor yang diterima server: `2` dan `4` (dikirim sebagai string `"2"` / `"4"`). Batas input 8 MP, output maksimum 50 MP.

### Video dan animasi (Pro)

```bash
node creart.js models --video
node creart.js video "a paper boat sailing down a rainy gutter" \
  --model pixverse_v6_text_to_video --duration 5 --resolution 720p --ratio 16:9

node creart.js animate foto.jpg "slow camera push-in, wind moves the leaves" \
  --model pixverse_v6_image_to_video --duration 5 --resolution 720p --audio
```

Model video memakai `provider: "fal"`, `operation: "t2v"` / `"i2v"`, dan `modelId` berformat `fal-ai/<endpointId>`. Harga video dihitung per detik; contoh PixVerse V6 360p = 25 kredit/detik, 720p = 45 kredit/detik. Akun free akan menerima:

```
error: Video generation requires a Pro subscription on CreArt.
http:  403 (pro_required)
```

### Riwayat dan hasil

```bash
node creart.js history --limit 20
node creart.js status 5kaDFb6wimwpTv4QPG14
node creart.js get 5kaDFb6wimwpTv4QPG14 -o hasil.webp
```

## Model

```bash
node creart.js models              # model gambar + harga
node creart.js models --video      # model video + endpoint + harga
node creart.js models --json
```

Model gambar saat ini:

| id | nama | plan | operasi |
|---|---|---|---|
| `auto` | Auto | free | t2i, i2i, 2 gambar, upscale 2x/4x |
| `muse_image` | Muse Image | pro | t2i, i2i |
| `flux_2_pro` | FLUX.2 Pro | pro | t2i, i2i |
| `gpt_image_2` | GPT Image 2 | pro | t2i, i2i |
| `nano_banana_2` | Nano Banana 2 | pro | t2i, i2i |
| `qwen_image_3` | Qwen Image 3 | pro | t2i, i2i |
| `grok_imagine` | Grok Imagine | pro | t2i, i2i |
| `seedream_5_lite` | Seedream 5 Lite | pro | t2i, i2i |

Daftar aktual selalu diambil dari `GET /api/image-models`; CLI menolak id yang tidak ada sebelum request dikirim.

## Cara kerjanya

Aplikasi Android CreArt adalah Flutter AOT (`libapp.so`). API-nya:

```
GET  /api/image-models        publik
GET  /api/video-models        publik
GET  /api/styles              publik
GET  /api/effects             publik
GET  /api/plans               publik
GET  /api/credits             Bearer ID token
GET  /api/generation-limits   Bearer ID token
GET  /api/generations[/id]    Bearer ID token
POST /api/generate            Bearer + X-Firebase-AppCheck
POST /api/input-image         Bearer + X-Firebase-AppCheck (multipart `image`)
```

Body `POST /api/generate` yang dipakai web:

```json
{
  "provider": "gpu",
  "operation": "t2i",
  "modelId": "auto",
  "params": {
    "userPrompt": "a cat",
    "aspectRatio": "1x1",
    "styleId": "cinematic",
    "seed": "12345",
    "promptEnhancer": true
  }
}
```

- `operation`: `t2i`, `i2i`, `upscale`, `t2v`, `i2v`.
- `i2i`/`upscale` menambahkan `params.inputImageUrl`; `upscale` memakai `params.upscaleFactor` (`"2"`/`"4"`).
- Model non-`auto` memakai `provider: "fal"` dan `modelId` dari registry gambar; upscale selalu `gpu`.
- Respons sukses langsung berisi `status`, `id`, `imageUrl`/`videoUrl`, `credits.balance`, `credits.charged`.
- Kalau `status` masih `pending`, CLI mem-poll `GET /api/generations/<id>` tiap 4 detik sampai `completed`/`failed`.

App Check tidak bisa dibuat murni dari Node: server hanya menerima token reCAPTCHA Enterprise yang dieksekusi browser. Headless Chromium ditolak (`403 App attestation failed`), jadi CLI memakai Chromium headed + Xvfb di Linux. Token yang sama dipakai ulang sampai kedaluwarsa.

Firebase yang dipakai:

```
project   632286816849 (creart-app)
web app   1:632286816849:web:40c6478a9bf3273297a670
site key  6LcWTiQtAAAAAG2ngF0X6Uuocxr6YabF5sFYFGjE
```

Akun anonim dibuat lewat `accounts:signUp?key=...`; ID token di-refresh lewat `securetoken.googleapis.com/v1/token` memakai `refreshToken`. Tidak ada email, password, atau login Google yang dibutuhkan untuk fitur gratis.

## Struktur

```
creart.js            CLI, parser argumen, perintah, unduhan
lib/api.js           client API, generate, upload, polling
lib/appcheck.js      launch Chromium/Xvfb, reCAPTCHA, tukar App Check
lib/firebase.js      sign-up anonim, refresh ID token
lib/session.js       simpan/muat sesi, cek kedaluwarsa
lib/jwt.js           baca payload JWT
lib/constants.js     endpoint, API key, model default
```

Sesi disimpan di `~/.config/creart/session.json`; ubah dengan env `CREART_CONFIG_DIR`. File berisi ID token, refresh token, dan App Check token — perlakukan seperti kredensial.

## Batasan

- Video dan animasi memerlukan plan Pro di sisi CreArt. CLI tetap mengirim request yang benar; akun free akan ditolak server, bukan oleh CLI.
- Token App Check berumur 1 jam. Setelah itu `login`/mint ulang otomatis; kalau browser tidak tersedia, isi `--appcheck`.
- Nama model, harga, dan plan bisa berubah kapan saja karena diambil dari API, bukan di-hardcode (kecuali model default video).
- URL hasil adalah presigned S3/R2 yang kedaluwarsa dalam 48 jam. Simpan file kalau perlu.

## Lisensi

MIT
