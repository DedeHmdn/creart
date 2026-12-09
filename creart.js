#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const pkg = require('./package.json');
const { CreartClient, ApiError, isUrl } = require('./lib/api');
const {
  clearSession,
  loadSession,
  sessionPath,
  withAppCheck,
} = require('./lib/session');
const { signInAnonymously } = require('./lib/firebase');
const { DEFAULT_VIDEO_MODEL, DEFAULT_ANIMATE_MODEL } = require('./lib/constants');
const { findChrome } = require('./lib/appcheck');

const HELP = `
creart — CLI untuk CreArt AI (gambar, edit, upscale, video, animasi)

Pemakaian:
  creart login [--new] [--appcheck TOKEN]
  creart whoami | credits
  creart models [--video] [--json]
  creart image "prompt" [opsi]
  creart edit <file|url> "prompt" [opsi]
  creart upscale <file|url> [--factor 2|4] [opsi]
  creart video "prompt" [opsi]
  creart animate <file|url> "prompt" [opsi]
  creart history [--limit N] [--json]
  creart status <id> [--json]
  creart get <id> [--out FILE]
  creart logout

Opsi umum:
  --appcheck TOKEN   Pakai token App Check yang sudah ada
  --no-browser       Jangan buka browser untuk mint token App Check
  --json             Keluarkan JSON mentah
  --verbose          Tampilkan langkah diagnostik
  -o, --out FILE     Simpan hasil ke FILE (atau folder)
  --no-download      Jangan unduh hasil
  -h, --help         Bantuan
  -V, --version      Versi

Opsi gambar:
  -m, --model ID     Model gambar (default: auto)
  -r, --ratio R      Rasio gambar, mis. 1x1, 16x9, 9x16
  -s, --style ID     ID gaya, mis. cinematic, anime, watercolor
  --seed N           Seed tetap
  --enhance          Aktifkan prompt enhancer
  --resolution R     Resolusi/quality untuk model yang mendukung
  --effect ID        Effect ID untuk edit (mis. cartoon, cowboy, neon_glow)

Opsi video/animasi:
  -m, --model ID     Model video (lihat: creart models --video)
  --duration N       Durasi detik (default 5)
  --resolution R     Resolution, mis. 720p/1080p
  -r, --ratio R      Rasio video, mis. 16:9/9:16
  --audio            Aktifkan audio (jika model mendukung)
  --timeout SEC      Batas tunggu (default 600 detik)

Contoh:
  creart login
  creart image "kucing oranye di meja kayu, cahaya jendela" --ratio 16x9
  creart edit foto.jpg "jadikan cat air" --style watercolor
  creart upscale foto.jpg --factor 2
  creart animate foto.jpg "kamera slow zoom, angin bergerak" --duration 5
  creart get 5kaDFb6wimwpTv4QPG14 -o hasil.webp
`.trim();

function fail(message, code = 1) {
  const err = new Error(message);
  err.exitCode = code;
  throw err;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key;
      let value;
      if (eq >= 0) {
        key = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (next != null && !next.startsWith('-')) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      if (key === 'help') flags.help = true;
      else if (key === 'version') flags.version = true;
      else flags[key] = value;
      continue;
    }
    if (/^-[A-Za-z]$/.test(arg)) {
      const key = arg.slice(1);
      const map = { o: 'out', m: 'model', r: 'ratio', s: 'style', h: 'help', V: 'version', v: 'verbose' };
      const name = map[key];
      if (!name) fail(`Opsi tidak dikenal: -${key}`, 2);
      if (name === 'help') flags.help = true;
      else if (name === 'version') flags.version = true;
      else if (name === 'verbose') flags.verbose = true;
      else {
        const next = argv[i + 1];
        if (next == null || next.startsWith('-')) fail(`Opsi -${key} butuh nilai`, 2);
        flags[name] = next;
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional };
}

function entriesFail(message) {
  fail(message, 2);
}

function bool(flags, name) {
  return flags[name] === true || flags[name] === 'true' || flags[name] === '1';
}

function numberFlag(flags, name, fallback = null) {
  if (flags[name] == null || flags[name] === true) return fallback;
  const value = Number(flags[name]);
  if (!Number.isFinite(value) || value <= 0) fail(`Nilai --${name} tidak valid`, 2);
  return value;
}

function normalizeRatio(value, style) {
  if (!value || value === true) return null;
  let ratio = String(value).trim();
  if (style === 'image') ratio = ratio.replace(/:/g, 'x');
  else ratio = ratio.replace(/x/g, ':');
  return ratio;
}

function pickDefaultRatio(model, style, requested) {
  const ratio = normalizeRatio(requested, style);
  if (ratio) return ratio;
  if (style === 'image') return model?.defaultAspectRatio || '1x1';
  return null;
}

function pickVideoResolution(model, requested) {
  if (requested && requested !== true) return String(requested);
  const available = model?.optional?.resolution || [];
  if (available.includes('720p')) return '720p';
  return available[0] || null;
}

function pickVideoRatio(model, requested) {
  if (requested && requested !== true) return normalizeRatio(requested, 'video');
  const available = (model?.optional?.aspect_ratio || []).filter((r) => r !== 'auto');
  if (available.includes('16:9')) return '16:9';
  return available[0] || null;
}

function pickVideoDuration(model, requested) {
  if (requested != null && requested !== true) return String(requested);
  const available = model?.optional?.duration || [];
  if (available.map(String).includes('5')) return '5';
  return available.length ? String(available[0]) : '5';
}

function apiOriginPath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

function extensionFor(url, mediaType) {
  const ext = path.extname(apiOriginPath(url)).toLowerCase();
  if (ext && ext.length <= 6) return ext;
  return mediaType === 'video' ? '.mp4' : '.webp';
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let i = 2; i < 1000; i += 1) {
    const candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  fail(`Tidak bisa menemukan nama file kosong untuk ${target}`);
}

async function download(url, out, mediaType) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
  if (!res.ok || !res.body) {
    throw new ApiError(`Gagal mengunduh hasil (HTTP ${res.status})`);
  }
  let target = out;
  if (!target) target = `creart-${Date.now()}${extensionFor(url, mediaType)}`;
  if (target.endsWith('/') || (fs.existsSync(target) && fs.statSync(target).isDirectory())) {
    target = path.join(target, `creart-${Date.now()}${extensionFor(url, mediaType)}`);
  }
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  target = uniquePath(target);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(target));
  return target;
}

async function maybeSave(result, flags, mediaType) {
  const url = result.videoUrl || result.imageUrl;
  if (!url) return null;
  if (bool(flags, 'json') || bool(flags, 'no-download')) return null;
  const target = flags.out && flags.out !== true
    ? String(flags.out)
    : `creart-${result.id || Date.now()}${extensionFor(url, mediaType)}`;
  return download(url, target, mediaType);
}

function printResult(result, saved, mediaType) {
  const url = result.videoUrl || result.imageUrl;
  const credits = result.credits || {};
  const bits = [];
  bits.push(result.status || 'completed');
  if (result.modelLabel) bits.push(result.modelLabel);
  if (result.aspectRatioLabel) bits.push(result.aspectRatioLabel);
  if (mediaType === 'video' && result.durationSeconds) bits.push(`${result.durationSeconds}s`);
  if (typeof credits.charged === 'number') bits.push(`${credits.charged} kredit`);
  if (typeof credits.balance === 'number') bits.push(`sisa ${credits.balance}`);
  console.log(bits.join(' · '));
  if (result.id) console.log(`id     ${result.id}`);
  if (saved) console.log(`file   ${path.resolve(saved)}`);
  if (url) console.log(`url    ${url}`);
}

function printCredits(data) {
  console.log(`plan    ${data.plan || '-'}`);
  console.log(`balance ${data.balance}`);
  console.log(`allow   ${data.allowance} / ${data.allowanceEvery || 'day'}`);
  if (data.opsToday != null) console.log(`ops     ${data.opsToday}`);
  if (data.resetsAt) console.log(`reset   ${data.resetsAt}`);
}

function truncate(text, length) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= length) return value;
  return `${value.slice(0, length - 1)}…`;
}

const OP_LABEL = {
  text_to_image: 't2i',
  image_to_image: 'i2i',
  two_images_to_image: '2i2i',
  upscale_2x: 'upscale 2x',
  upscale_4x: 'upscale 4x',
};

function printImageModels(data) {
  console.log(`schema ${data.schemaVersion ?? '-'} · ${data.models?.length || 0} model\n`);
  for (const model of data.models || []) {
    const plan = model.minPlan && model.minPlan !== 'free' ? ` · ${model.minPlan}` : '';
    console.log(`${model.id}  ${model.name} (${model.provider})${plan}`);
    const ops = Object.entries(model.operations || {}).map(([op, pricing]) => {
      const label = OP_LABEL[op] || op;
      if (pricing.creditsFlat != null) {
        let line = `${label} ${pricing.creditsFlat} cr`;
        if (pricing.creditsPerMegapixel) line += ` + ${pricing.creditsPerMegapixel} cr/MP`;
        return line;
      }
      return label;
    });
    if (ops.length) console.log(`  ${ops.join(' · ')}`);
    if (model.aspectRatios?.length) console.log(`  ratio ${model.aspectRatios.join(' ')}`);
    if (model.resolutions?.length) console.log(`  quality ${model.resolutions.join(' / ')}`);
  }
}

function printVideoModels(data) {
  console.log(`schema ${data.schemaVersion ?? '-'} · ${data.models?.length || 0} model\n`);
  for (const model of data.models || []) {
    const durations = model.optional?.duration || [];
    const resolutions = model.optional?.resolution || [];
    const price = (model.pricing || [])
      .map((p) => `${p.resolution || 'any'} ${p.creditsPerSecond} cr/s${p.audio != null ? (p.audio ? ' audio' : '') : ''}`)
      .join(' · ');
    console.log(`${model.id}  ${model.name} (${model.provider})`);
    console.log(`  ${model.inputType} · endpoint ${model.endpointId}`);
    if (durations.length) console.log(`  durasi ${durations[0]}–${durations[durations.length - 1]}s`);
    if (resolutions.length) console.log(`  resolusi ${resolutions.join(' ')}`);
    if (price) console.log(`  harga ${price}`);
  }
}

function appCheckFromFlags(flags) {
  if (flags.appcheck && flags.appcheck !== true) return String(flags.appcheck);
  return process.env.CREART_APPCHECK || null;
}

function createClient(flags) {
  const session = loadSession();
  if (!session) fail('Belum login. Jalankan: creart login', 3);
  return new CreartClient(session, {
    verbose: bool(flags, 'verbose'),
    noBrowser: bool(flags, 'no-browser'),
    envAppCheck: appCheckFromFlags(flags),
  });
}

async function commandLogin(flags) {
  let session = loadSession();
  if (bool(flags, 'new') || !session) {
    if (session) clearSession();
    console.log('Membuat akun anonim Firebase baru...');
    session = await signInAnonymously();
    require('./lib/session').saveSession(session);
  }

  const appCheckFlag = appCheckFromFlags(flags);
  if (appCheckFlag) {
    session = withAppCheck(session, appCheckFlag);
  }

  const client = new CreartClient(session, {
    verbose: bool(flags, 'verbose'),
    noBrowser: bool(flags, 'no-browser'),
  });

  if (!appCheckFlag) {
    console.log('Mengambil token App Check lewat browser (reCAPTCHA Enterprise)...');
    if (!findChrome()) {
      fail('Chrome/Chromium tidak ditemukan. Pasang Chrome/Chromium, set CHROME_PATH, atau pakai --appcheck TOKEN.', 3);
    }
    await client.ensureAppCheck({ force: true });
  }

  const credits = await client.getCredits();
  console.log('Login siap.');
  console.log(`uid     ${client.session.uid || '-'}`);
  console.log(`sesi    ${sessionPath()}`);
  printCredits(credits);
}

async function commandWhoami(flags) {
  const client = createClient(flags);
  const credits = await client.getCredits();
  console.log(`uid     ${client.session.uid || '-'}`);
  console.log(`sesi    ${sessionPath()}`);
  printCredits(credits);
}

async function commandCredits(flags) {
  const client = createClient(flags);
  const data = await client.getCredits();
  if (bool(flags, 'json')) console.log(JSON.stringify(data, null, 2));
  else printCredits(data);
}

async function commandModels(flags) {
  const client = createClient(flags);
  if (bool(flags, 'video')) {
    const data = await client.getVideoModels();
    if (bool(flags, 'json')) console.log(JSON.stringify(data, null, 2));
    else printVideoModels(data);
    return;
  }
  const data = await client.getImageModels();
  if (bool(flags, 'json')) console.log(JSON.stringify(data, null, 2));
  else printImageModels(data);
}

async function resolveImageModel(client, id) {
  const data = await client.getImageModels();
  const model = (data.models || []).find((m) => m.id === id);
  if (!model) {
    const available = (data.models || []).map((m) => m.id).join(', ');
    fail(`Model gambar tidak dikenal: ${id}. Tersedia: ${available}`, 2);
  }
  return model;
}

async function generateImage(client, body, flags, mediaType = 'image') {
  let result;
  try {
    result = await client.generate(body, {
      onProgress: (status) => {
        if (bool(flags, 'verbose')) {
          const stage = status.queueStage || status.status || 'pending';
          const position = status.queuePosition != null ? ` #${status.queuePosition}` : '';
          process.stderr.write(`[generasi] ${stage}${position}\n`);
        }
      },
      timeoutMs: numberFlag(flags, 'timeout', 600) * 1000,
    });
  } catch (err) {
    if (err instanceof ApiError && /Pro subscription/i.test(err.message)) {
      fail(`${err.message}\nModel video/animasi di CreArt memang butuh akun Pro.`, 4);
    }
    throw err;
  }

  if (bool(flags, 'json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const saved = await maybeSave(result, flags, mediaType);
  printResult(result, saved, mediaType);
}

async function commandImage(flags, positional) {
  const prompt = positional.join(' ').trim();
  if (!prompt) fail('Prompt kosong. Contoh: creart image "kucing di meja"', 2);
  const client = createClient(flags);
  const modelId = flags.model && flags.model !== true ? String(flags.model) : 'auto';
  const model = await resolveImageModel(client, modelId);
  const params = {
    userPrompt: prompt,
    aspectRatio: pickDefaultRatio(model, 'image', flags.ratio),
  };
  if (flags.style && flags.style !== true) params.styleId = String(flags.style);
  if (flags.seed && flags.seed !== true) params.seed = String(flags.seed);
  if (bool(flags, 'enhance')) params.promptEnhancer = true;
  if (flags.resolution && flags.resolution !== true) params.resolution = String(flags.resolution);

  const body = {
    provider: modelId === 'auto' ? 'gpu' : 'fal',
    operation: 't2i',
    modelId,
    params,
  };
  await generateImage(client, body, flags, 'image');
}

async function commandEdit(flags, positional) {
  const input = positional[0];
  const prompt = positional.slice(1).join(' ').trim();
  if (!input) fail('Butuh file/URL gambar. Contoh: creart edit foto.jpg "jadikan cat air"', 2);
  if (!prompt && !flags.effect) fail('Prompt kosong. Beri prompt atau --effect ID.', 2);
  const client = createClient(flags);
  const modelId = flags.model && flags.model !== true ? String(flags.model) : 'auto';
  const model = await resolveImageModel(client, modelId);
  const inputImageUrl = await client.resolveInput(input);

  const params = {
    inputImageUrl,
    userPrompt: prompt || '',
  };
  const ratio = normalizeRatio(flags.ratio, 'image');
  if (ratio) params.aspectRatio = ratio;
  if (flags.style && flags.style !== true) params.styleId = String(flags.style);
  if (flags.effect && flags.effect !== true) params.effectId = String(flags.effect);
  if (flags.seed && flags.seed !== true) params.seed = String(flags.seed);
  if (bool(flags, 'enhance')) params.promptEnhancer = true;

  const body = {
    provider: modelId === 'auto' ? 'gpu' : 'fal',
    operation: 'i2i',
    modelId,
    params,
  };
  await generateImage(client, body, flags, 'image');
}

async function commandUpscale(flags, positional) {
  const input = positional[0];
  if (!input) fail('Butuh file/URL gambar. Contoh: creart upscale foto.jpg --factor 2', 2);
  const factor = flags.factor && flags.factor !== true ? String(flags.factor) : '2';
  if (!['2', '4'].includes(factor)) fail('--factor harus 2 atau 4', 2);
  const client = createClient(flags);
  const inputImageUrl = await client.resolveInput(input);
  const body = {
    provider: 'gpu',
    operation: 'upscale',
    modelId: 'auto',
    params: { inputImageUrl, upscaleFactor: factor },
  };
  await generateImage(client, body, flags, 'image');
}

async function resolveVideoModel(client, id, inputType) {
  const data = await client.getVideoModels();
  const model = (data.models || []).find((m) => m.id === id);
  if (!model) {
    const available = (data.models || [])
      .filter((m) => m.inputType === inputType)
      .map((m) => m.id)
      .join(', ');
    fail(`Model video tidak dikenal: ${id}. Tersedia: ${available}`, 2);
  }
  if (model.inputType !== inputType) {
    fail(`Model ${id} bukan ${inputType}. Model yang cocok: ${(data.models || []).filter((m) => m.inputType === inputType).map((m) => m.id).join(', ')}`, 2);
  }
  return model;
}

function buildVideoBody({ model, operation, prompt, inputImageUrl, duration, resolution, ratio, audio }) {
  const params = { userPrompt: prompt };
  if (inputImageUrl) params.inputImageUrl = inputImageUrl;
  if (duration) params.duration = String(duration);
  if (resolution) params.resolution = resolution;
  if (ratio) params.aspectRatio = ratio;
  if (audio != null) params.generateAudio = audio;

  const videoParams = {};
  if (duration) videoParams.duration = String(duration);
  if (resolution) videoParams.resolution = resolution;
  if (ratio) videoParams.aspect_ratio = ratio;
  if (audio != null) videoParams.generate_audio = audio;
  for (const [key, value] of Object.entries(model.fixedParams || {})) {
    if (videoParams[key] == null) videoParams[key] = value;
  }

  const endpointId = model.endpointId || model.id;
  const modelId = endpointId.startsWith('fal-ai/') ? endpointId : `fal-ai/${endpointId}`;
  return {
    provider: 'fal',
    operation,
    modelId,
    params,
    videoParams,
  };
}

async function commandVideo(flags, positional, { animate = false } = {}) {
  const input = animate ? positional[0] : null;
  const prompt = (animate ? positional.slice(1) : positional).join(' ').trim();
  if (animate && !input) fail('Butuh file/URL gambar. Contoh: creart animate foto.jpg "gerakan kamera"', 2);
  if (!prompt) fail('Prompt kosong.', 2);

  const client = createClient(flags);
  const modelId = flags.model && flags.model !== true
    ? String(flags.model)
    : animate ? DEFAULT_ANIMATE_MODEL : DEFAULT_VIDEO_MODEL;
  const inputType = animate ? 'image_to_video' : 'text_to_video';
  const model = await resolveVideoModel(client, modelId, inputType);
  const inputImageUrl = animate ? await client.resolveInput(input) : null;

  const duration = pickVideoDuration(model, flags.duration);
  const resolution = pickVideoResolution(model, flags.resolution);
  const ratio = pickVideoRatio(model, flags.ratio);
  const audio = bool(flags, 'audio');
  const body = buildVideoBody({
    model,
    operation: animate ? 'i2v' : 't2v',
    prompt,
    inputImageUrl,
    duration,
    resolution,
    ratio,
    audio,
  });

  if (bool(flags, 'verbose')) {
    process.stderr.write(`[generasi] model ${model.id} · ${duration}s · ${resolution || '-'} · ${ratio || '-'}\n`);
  }
  await generateImage(client, body, flags, 'video');
}

async function commandHistory(flags) {
  const client = createClient(flags);
  const limit = numberFlag(flags, 'limit', 20);
  const data = await client.getHistory(limit);
  if (bool(flags, 'json')) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const items = data.items || [];
  if (!items.length) {
    console.log('Belum ada riwayat.');
    return;
  }
  for (const item of items) {
    const media = item.mediaType || (item.videoUrl ? 'video' : 'image');
    const status = item.status || ((item.imageUrl || item.videoUrl) ? 'completed' : '-');
    const model = item.modelLabel || item.imageModelId || item.modelId || '-';
    const created = item.createdAt ? item.createdAt.replace('T', ' ').slice(0, 19) : '-';
    console.log(`${item.id}  ${media.padEnd(5)}  ${String(status).padEnd(9)}  ${created}  ${model}`);
    if (item.userPrompt) console.log(`  ${truncate(item.userPrompt, 110)}`);
  }
  if (data.nextCursor) console.log(`\nnextCursor ${data.nextCursor}`);
}

async function commandStatus(flags, positional) {
  const id = positional[0];
  if (!id) fail('Butuh generation id.', 2);
  const client = createClient(flags);
  const data = await client.getGeneration(id);
  if (bool(flags, 'json')) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(`id       ${data.id}`);
  console.log(`status   ${data.status}`);
  console.log(`media    ${data.mediaType || '-'}`);
  if (data.modelLabel) console.log(`model    ${data.modelLabel}`);
  if (data.createdAt) console.log(`created  ${data.createdAt}`);
  if (data.userPrompt) console.log(`prompt   ${truncate(data.userPrompt, 300)}`);
  const url = data.videoUrl || data.imageUrl;
  if (url) console.log(`url      ${url}`);
}

async function commandGet(flags, positional) {
  const id = positional[0];
  if (!id) fail('Butuh generation id.', 2);
  const client = createClient(flags);
  const data = await client.getGeneration(id);
  const url = data.videoUrl || data.imageUrl;
  if (!url) fail('Generasi ini belum punya hasil yang bisa diunduh.', 1);
  const mediaType = data.mediaType || (data.videoUrl ? 'video' : 'image');
  const target = flags.out && flags.out !== true ? String(flags.out) : null;
  const saved = await download(url, target, mediaType);
  console.log(`file   ${path.resolve(saved)}`);
  console.log(`url    ${url}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const { flags, positional } = parseArgs(argv);
  if (bool(flags, 'version')) {
    console.log(pkg.version);
    return;
  }
  if (bool(flags, 'help') || positional.length === 0) {
    console.log(HELP);
    return;
  }
  const command = positional.shift();
  if (command === 'login') return commandLogin(flags);
  if (command === 'logout') {
    const removed = clearSession();
    console.log(removed ? 'Sesi dihapus.' : 'Tidak ada sesi tersimpan.');
    return;
  }
  if (command === 'whoami') return commandWhoami(flags);
  if (command === 'credits') return commandCredits(flags);
  if (command === 'models') return commandModels(flags);
  if (command === 'image' || command === 'img') return commandImage(flags, positional);
  if (command === 'edit') return commandEdit(flags, positional);
  if (command === 'upscale' || command === 'up') return commandUpscale(flags, positional);
  if (command === 'video' || command === 'vid') return commandVideo(flags, positional);
  if (command === 'animate' || command === 'anim') return commandVideo(flags, positional, { animate: true });
  if (command === 'history' || command === 'list') return commandHistory(flags);
  if (command === 'status') return commandStatus(flags, positional);
  if (command === 'get' || command === 'download-id') return commandGet(flags, positional);
  fail(`Perintah tidak dikenal: ${command}\n\n${HELP}`, 2);
}

main().catch((err) => {
  if (err instanceof ApiError) {
    console.error(`error: ${err.message}`);
    if (err.status) console.error(`http:  ${err.status}${err.code ? ` (${err.code})` : ''}`);
    process.exit(err.code === 'pro_required' || /Pro subscription/i.test(err.message) ? 4 : err.status === 401 ? 3 : 1);
  }
  console.error(`error: ${err.message}`);
  if (process.env.CREART_DEBUG) console.error(err.stack);
  process.exit(err.exitCode || 1);
});
