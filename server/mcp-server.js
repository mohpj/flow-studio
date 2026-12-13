#!/usr/bin/env node
'use strict';
/*
 * Flow Studio — MCP server + Chrome extension bridge.
 *
 * Zero npm dependencies (Node.js >= 18 standard library only).
 *
 * Two faces:
 *  1) An MCP server on stdio (hand-rolled JSON-RPC 2.0) that an AI agent host
 *     (Google Antigravity) connects to. Tools are listed in TOOLS below.
 *  2) An HTTP "bridge" on 127.0.0.1:<config.bridgePort> that the Flow Studio
 *     Chrome extension talks to:
 *       GET  /health          -> bridge + extension liveness
 *       GET  /selectors       -> selectors.json (re-read from disk each time)
 *       GET  /asset?path=...  -> a package-local file as base64 JSON (for
 *                                image upload into the Flow page)
 *       GET  /jobs/next       -> long-poll (25s) job channel for the extension
 *       POST /jobs/:id/result -> extension posts a job result here
 *
 * CLI flags:
 *   --bridge-only           start only the HTTP bridge (testing)
 *   --selftest-stitch <p>   stitch project <p> from its scenes.json and exit
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const readline = require('readline');

const PKG_ROOT = path.resolve(__dirname, '..');

/* ------------------------------------------------------------------ */
/* .env (tiny hand-rolled parser — no dotenv package)                  */
/* ------------------------------------------------------------------ */
function loadDotEnv(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) process.env[key] = val;
    }
  } catch (_) { /* no .env file — fine, ElevenLabs tools will report NOT_CONFIGURED */ }
}
loadDotEnv(path.join(PKG_ROOT, '.env'));

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */
const config = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'config.json'), 'utf8'));
const BRIDGE_PORT = config.bridgePort || 9331;
const PROJECTS_DIR = path.resolve(PKG_ROOT, config.outputProjectsDir || './projects');
const FFMPEG = config.ffmpeg || 'ffmpeg';
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1') === FFMPEG ? 'ffprobe' : FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

/* Project folders: projects/<slug>/{brief.json, scenes.json, scenes/, final/, audio/} */
function projectSlug(name) {
  const slug = String(name || '').trim().replace(/[^\p{L}\p{N}\-_]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error('Invalid project name');
  return slug;
}
function projectDir(name) {
  const dir = path.join(PROJECTS_DIR, projectSlug(name));
  fs.mkdirSync(path.join(dir, 'scenes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'final'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  return dir;
}
function readBrief(name) { return readJsonSafe(path.join(PROJECTS_DIR, projectSlug(name), 'brief.json'), {}); }
function readScenes(name) { return readJsonSafe(path.join(PROJECTS_DIR, projectSlug(name), 'scenes.json'), { project: projectSlug(name), scenes: [] }); }
function writeScenes(name, data) { writeJson(path.join(PROJECTS_DIR, projectSlug(name), 'scenes.json'), data); }

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
async function probeDuration(file) {
  const r = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file]);
  try { return parseFloat(JSON.parse(r.stdout).format.duration) || 0; } catch (_) { return 0; }
}
async function probeHasAudio(file) {
  const r = await run(FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'json', file]);
  try { return (JSON.parse(r.stdout).streams || []).length > 0; } catch (_) { return false; }
}

/* ------------------------------------------------------------------ */
/* Bridge: job queue between this server and the Chrome extension      */
/* ------------------------------------------------------------------ */
const bridge = {
  lastPollAt: 0,
  queue: [],        // jobs waiting to be picked up
  pending: new Map(), // jobId -> job (picked up or queued)
  waiters: [],      // held long-poll responses
};
let jobSeq = 0;

function extensionConnected() {
  // The extension long-polls continuously; a poll within the last 35s = alive.
  return bridge.lastPollAt > 0 && (Date.now() - bridge.lastPollAt) < 35000;
}

function settleJob(job, result) {
  if (job.settled) return;
  job.settled = true;
  clearTimeout(job.timer);
  bridge.pending.delete(job.id);
  const qi = bridge.queue.indexOf(job);
  if (qi >= 0) bridge.queue.splice(qi, 1);
  job.resolve(result);
}

function flushWaiters() {
  while (bridge.waiters.length && bridge.queue.length) {
    const waiter = bridge.waiters.shift();
    const job = bridge.queue.shift();
    clearTimeout(waiter.timer);
    sendJson(waiter.res, 200, { job: { id: job.id, type: job.type, payload: job.payload } });
  }
}

function createJob(type, payload, timeoutMs) {
  return new Promise((resolve) => {
    const job = {
      id: 'job-' + (++jobSeq) + '-' + Date.now().toString(36),
      type, payload, resolve, settled: false,
      timer: null,
    };
    job.timer = setTimeout(() => {
      settleJob(job, { ok: false, error: 'TIMEOUT', message: 'The extension did not finish the job within ' + Math.round(timeoutMs / 1000) + 's.' });
    }, timeoutMs);
    bridge.pending.set(job.id, job);
    bridge.queue.push(job);
    flushWaiters();
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // Allow browser contexts (incl. extension pages) to read responses, and
    // satisfy Chrome's Private-Network-Access preflight for loopback calls.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Private-Network': 'true',
  });
  res.end(body);
}

const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4' };

function startBridge() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      // CORS / Private-Network-Access preflight.
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'flow-studio-bridge',
        extensionConnected: extensionConnected(),
        lastExtensionPollAt: bridge.lastPollAt ? new Date(bridge.lastPollAt).toISOString() : null,
        queuedJobs: bridge.queue.length,
        pendingJobs: bridge.pending.size,
      });
    }

    if (req.method === 'GET' && pathname === '/selectors') {
      // Re-read from disk so selector edits apply without reloading anything.
      const data = readJsonSafe(path.join(PKG_ROOT, 'selectors.json'), {});
      return sendJson(res, 200, data);
    }

    if (req.method === 'GET' && pathname === '/asset') {
      // Serve a package-local file (e.g. a product image) as base64 JSON so the
      // content script can build a File and inject it into Flow's upload input.
      const rel = url.searchParams.get('path') || '';
      const abs = path.resolve(PKG_ROOT, rel);
      if (!abs.startsWith(PKG_ROOT) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return sendJson(res, 404, { ok: false, error: 'ASSET_NOT_FOUND', path: rel });
      }
      const buf = fs.readFileSync(abs);
      return sendJson(res, 200, {
        ok: true,
        name: path.basename(abs),
        mimeType: MIME_BY_EXT[path.extname(abs).toLowerCase()] || 'application/octet-stream',
        base64: buf.toString('base64'),
      });
    }

    if (req.method === 'GET' && pathname === '/jobs/next') {
      bridge.lastPollAt = Date.now();
      if (bridge.queue.length) {
        const job = bridge.queue.shift();
        return sendJson(res, 200, { job: { id: job.id, type: job.type, payload: job.payload } });
      }
      // Long-poll: hold the request up to 25s.
      const waiter = { res, timer: null };
      waiter.timer = setTimeout(() => {
        const i = bridge.waiters.indexOf(waiter);
        if (i >= 0) bridge.waiters.splice(i, 1);
        sendJson(res, 200, { job: null });
      }, 25000);
      bridge.waiters.push(waiter);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const i = bridge.waiters.indexOf(waiter);
        if (i >= 0) bridge.waiters.splice(i, 1);
      });
      return;
    }

    const resultMatch = pathname.match(/^\/jobs\/([^/]+)\/result$/);
    if (req.method === 'POST' && resultMatch) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 5 * 1024 * 1024) req.destroy(); // results are metadata only, never media
      });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = { ok: false, error: 'BAD_JSON' }; }
        const job = bridge.pending.get(resultMatch[1]);
        if (job) settleJob(job, parsed);
        sendJson(res, 200, { ok: true, accepted: !!job });
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: pathname });
  });
  server.listen(BRIDGE_PORT, '127.0.0.1', () => {
    console.error('[flow-studio] bridge listening on http://127.0.0.1:' + BRIDGE_PORT);
  });
  return server;
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

async function toolGetPlaybook() {
  return fs.readFileSync(path.join(__dirname, 'playbook.md'), 'utf8');
}

async function toolCheckStatus(args = {}) {
  const connected = extensionConnected();
  const base = { extensionConnected: connected, bridgePort: BRIDGE_PORT };
  if (!connected) {
    return {
      ...base,
      ok: false,
      status: 'NOT_CONNECTED',
      message: 'The Flow Studio Chrome extension is not connected to the bridge. It must be loaded in Chrome (chrome://extensions -> Load unpacked -> the extension folder) and Chrome must be running. The MCP server itself is up.',
    };
  }
  const result = await createJob('check_status', {
    autoOpen: !!args.autoOpen,
    refresh: !!args.refresh,
    diagnose: !!args.diagnose,
    flowBase: config.flowBase,
  }, 60000);
  return { ...base, ok: result.ok !== false, status: result.ok === false ? 'ERROR' : 'OK', flow: result };
}

async function toolGenerateScene(args = {}) {
  const { project, sceneId, prompt } = args;
  if (!project || !sceneId || !prompt) {
    return { ok: false, error: 'MISSING_ARGS', message: 'project, sceneId and prompt are required.' };
  }
  const dir = projectDir(project);
  const brief = readBrief(project);
  if (!extensionConnected()) {
    return { ok: false, status: 'NOT_CONNECTED', error: 'NOT_CONNECTED', message: 'Extension is not connected to the bridge; cannot generate. Run flow_check_status for details.' };
  }
  const payload = {
    project: projectSlug(project),
    sceneId: String(sceneId),
    prompt: String(prompt),
    imagePath: args.imagePath || null,
    aspectRatio: args.aspectRatio || brief.aspectRatio || config.defaultAspectRatio,
    quality: args.quality || brief.quality || config.defaultQuality,
    maxWaitSeconds: config.maxWaitSeconds,
    flowBase: config.flowBase,
  };
  const timeoutMs = (config.maxWaitSeconds + 180) * 1000;
  const result = await createJob('generate_scene', payload, timeoutMs);

  const scenesData = readScenes(project);
  const existingIdx = scenesData.scenes.findIndex((s) => s.sceneId === payload.sceneId);
  const record = {
    sceneId: payload.sceneId,
    prompt: payload.prompt,
    aspectRatio: payload.aspectRatio,
    quality: payload.quality,
    status: 'FAILED',
    file: null,
    updatedAt: new Date().toISOString(),
  };

  let toolResult;
  if (result && result.ok) {
    record.creditsUsed = (result && result.creditsUsed !== undefined) ? result.creditsUsed : null;
    const target = path.join(dir, 'scenes', payload.sceneId + '.mp4');
    if (result.downloadedPath && fs.existsSync(result.downloadedPath)) {
      // The extension reported a real filesystem path we can read: copy it in.
      try {
        fs.copyFileSync(result.downloadedPath, target);
        record.status = 'READY';
        record.file = 'scenes/' + payload.sceneId + '.mp4';
        toolResult = { ok: true, status: 'READY', project: payload.project, sceneId: payload.sceneId, file: target, creditsUsed: record.creditsUsed };
      } catch (e) {
        record.status = 'DOWNLOADED_TO_BROWSER';
        record.browserFile = result.downloadedPath;
        toolResult = { ok: true, status: 'DOWNLOADED_TO_BROWSER', project: payload.project, sceneId: payload.sceneId, browserFile: result.downloadedPath, message: 'Clip was downloaded by Chrome but copying it into the project failed: ' + e.message };
      }
    } else {
      // Graceful path: Chrome downloaded the clip but we cannot access the
      // path (different machine profile / permissions). The flow still
      // completes; the file name tells the user/agent where the clip is.
      record.status = 'DOWNLOADED_TO_BROWSER';
      record.browserFile = result.filename || result.downloadedPath || null;
      toolResult = { ok: true, status: 'DOWNLOADED_TO_BROWSER', project: payload.project, sceneId: payload.sceneId, browserFile: record.browserFile, message: 'Clip generated and downloaded by Chrome to its downloads folder (' + (record.browserFile || 'unknown name') + '). The server could not copy it into the project automatically.' };
    }
  } else {
    record.error = (result && (result.error || result.message)) || 'UNKNOWN_ERROR';
    if (result && result.step) record.failedStep = result.step;
    toolResult = { ok: false, status: 'FAILED', project: payload.project, sceneId: payload.sceneId, error: record.error, step: result && result.step, diagnostics: result && result.diagnostics };
  }

  if (existingIdx >= 0) scenesData.scenes[existingIdx] = record; else scenesData.scenes.push(record);
  writeScenes(project, scenesData);
  return toolResult;
}

async function toolListScenes(args = {}) {
  if (!args.project) return { ok: false, error: 'MISSING_ARGS', message: 'project is required.' };
  const data = readScenes(args.project);
  return { ok: true, project: data.project, count: data.scenes.length, scenes: data.scenes };
}

/* ------------------------- stitching (ffmpeg) ---------------------- */

// Two-pass loudnorm helper: runs an analysis-only loudnorm pass and parses
// the JSON stats it prints to stderr. Returns null when nothing is parseable.
async function measureLoudness(file) {
  const r = await run(FFMPEG, ['-i', file, '-vn', '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
  const blocks = r.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/g);
  if (!blocks) return null;
  try {
    const j = JSON.parse(blocks[blocks.length - 1]);
    const num = (v) => parseFloat(v); // "-inf" parses to NaN — handled by callers
    return {
      inputI: num(j.input_i),
      inputTp: isFinite(num(j.input_tp)) ? num(j.input_tp) : -1.5,
      inputLra: isFinite(num(j.input_lra)) ? num(j.input_lra) : 11,
      inputThresh: isFinite(num(j.input_thresh)) ? num(j.input_thresh) : -25,
      targetOffset: isFinite(num(j.target_offset)) ? num(j.target_offset) : 0,
    };
  } catch (_) { return null; }
}

async function stitchVideo(project, opts = {}) {
  const dir = projectDir(project);
  const brief = readBrief(project);
  const scenesData = readScenes(project);

  // Pick scenes that have a real local file, in scenes.json order.
  let entries = scenesData.scenes.filter((s) => s.file);
  if (Array.isArray(opts.sceneIds) && opts.sceneIds.length) {
    const wanted = new Set(opts.sceneIds.map(String));
    entries = entries.filter((s) => wanted.has(String(s.sceneId)));
  }
  const localClips = [];
  for (const e of entries) {
    const abs = path.join(dir, e.file);
    if (fs.existsSync(abs)) localClips.push({ sceneId: e.sceneId, file: abs });
  }
  if (!localClips.length) {
    return { ok: false, error: 'NO_LOCAL_SCENES', message: 'No locally saved scene clips found for project "' + project + '". Scenes with status DOWNLOADED_TO_BROWSER live in the browser downloads folder and must be copied into projects/' + projectSlug(project) + '/scenes/ first.' };
  }

  const aspect = opts.aspectRatio || brief.aspectRatio || config.defaultAspectRatio || '9:16';
  const W = aspect === '16:9' ? 1920 : 1080;
  const H = aspect === '16:9' ? 1080 : 1920;

  const tmp = path.join(dir, '.stitch-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  try {
    // 1) Normalize every clip to identical geometry/fps/codec so concat is safe.
    const normFiles = [];
    for (let i = 0; i < localClips.length; i++) {
      const clip = localClips[i];
      const out = path.join(tmp, 'norm-' + String(i).padStart(3, '0') + '.mp4');
      const hasAudio = await probeHasAudio(clip.file);
      const vf = 'scale=' + W + ':' + H + ':force_original_aspect_ratio=decrease,' +
                 'pad=' + W + ':' + H + ':(ow-iw)/2:(oh-ih)/2:color=black,' +
                 'fps=30,setsar=1,format=yuv420p';
      const args = ['-y', '-i', clip.file];
      if (!hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
      args.push('-vf', vf, '-af', 'aresample=48000', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
                '-c:a', 'aac', '-b:a', '160k', '-shortest', out);
      const r = await run(FFMPEG, args);
      if (r.code !== 0) return { ok: false, error: 'FFMPEG_NORMALIZE_FAILED', sceneId: clip.sceneId, message: r.stderr.slice(-1500) };
      normFiles.push(out);
    }

    // 2) Concat (stream copy — all segments are now identical in format).
    const listFile = path.join(tmp, 'concat.txt');
    fs.writeFileSync(listFile, normFiles.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'), 'utf8');
    const joined = path.join(tmp, 'joined.mp4');
    const rc = await run(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', joined]);
    if (rc.code !== 0) return { ok: false, error: 'FFMPEG_CONCAT_FAILED', message: rc.stderr.slice(-1500) };

    // 3) Optional narration/music mix + loudness normalization.
    const resolveMedia = (p) => {
      if (!p) return null;
      const candidates = [path.resolve(p), path.resolve(PKG_ROOT, p), path.join(dir, p)];
      for (const c of candidates) if (fs.existsSync(c)) return c;
      return null;
    };
    const narration = resolveMedia(opts.narrationPath);
    const music = resolveMedia(opts.musicPath);
    if (opts.narrationPath && !narration) return { ok: false, error: 'NARRATION_NOT_FOUND', message: 'narrationPath not found: ' + opts.narrationPath };
    if (opts.musicPath && !music) return { ok: false, error: 'MUSIC_NOT_FOUND', message: 'musicPath not found: ' + opts.musicPath };

    const outputName = (opts.outputName || 'final') + '.mp4';
    const outputPath = path.join(dir, 'final', outputName);
    const inputs = ['-y', '-i', joined];
    if (narration) inputs.push('-i', narration);
    if (music) inputs.push('-stream_loop', '-1', '-i', music);

    // 3) Optional narration/music mix (music ducked to low volume under it).
    let mixSource = joined;
    if (narration || music) {
      const filters = [];
      const mixInputs = ['[0:a]'];
      let idx = 1;
      if (narration) { filters.push('[' + idx + ':a]aresample=48000,volume=1.0[nar]'); mixInputs.push('[nar]'); idx++; }
      if (music) { filters.push('[' + idx + ':a]aresample=48000,volume=0.15[mus]'); mixInputs.push('[mus]'); idx++; }
      filters.push(mixInputs.join('') + 'amix=inputs=' + mixInputs.length + ':duration=first:dropout_transition=0[aout]');
      const mixedPath = path.join(tmp, 'mixed.mp4');
      const mixRun = await run(FFMPEG, [...inputs, '-filter_complex', filters.join(';'),
        '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', mixedPath]);
      if (mixRun.code !== 0) return { ok: false, error: 'FFMPEG_MIX_FAILED', message: mixRun.stderr.slice(-1500) };
      mixSource = mixedPath;
    }

    // 4) Loudness normalization (measured/two-pass loudnorm). A naive
    //    single-pass loudnorm emits NaN samples on silent or near-silent
    //    audio (measured input loudness is -inf) and the AAC encoder then
    //    fails — so measure first, and skip normalization when there is
    //    effectively nothing audible to normalize.
    const measured = await measureLoudness(mixSource);
    const afParts = [];
    let loudnessNormalized = false;
    if (measured && isFinite(measured.inputI) && measured.inputI > -70) {
      afParts.push('loudnorm=I=-14:TP=-1.5:LRA=11' +
        ':measured_I=' + measured.inputI +
        ':measured_TP=' + measured.inputTp +
        ':measured_LRA=' + measured.inputLra +
        ':measured_thresh=' + measured.inputThresh +
        ':offset=' + measured.targetOffset + ':linear=true');
      loudnessNormalized = true;
    }
    afParts.push('aresample=48000');
    const fin = await run(FFMPEG, ['-y', '-i', mixSource, '-af', afParts.join(','),
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath]);
    if (fin.code !== 0) return { ok: false, error: 'FFMPEG_FINAL_FAILED', message: fin.stderr.slice(-1500) };

    const duration = await probeDuration(outputPath);
    const size = fs.statSync(outputPath).size;
    return {
      ok: true,
      project: projectSlug(project),
      output: outputPath,
      durationSeconds: Math.round(duration * 10) / 10,
      sizeBytes: size,
      aspectRatio: aspect,
      width: W, height: H,
      scenesUsed: localClips.map((c) => c.sceneId),
      narrationMixed: !!narration,
      musicMixed: !!music,
      loudnessNormalized,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function toolStitchVideo(args = {}) {
  if (!args.project) return { ok: false, error: 'MISSING_ARGS', message: 'project is required.' };
  try {
    return await stitchVideo(args.project, args);
  } catch (e) {
    return { ok: false, error: 'STITCH_EXCEPTION', message: String(e && e.message || e) };
  }
}

/* ------------------------- ElevenLabs ------------------------------ */

function elevenLabsKey() { return process.env.ELEVENLABS_API_KEY || ''; }
function elevenLabsNotConfigured() {
  return { ok: false, status: 'NOT_CONFIGURED', message: 'ELEVENLABS_API_KEY is not set. Copy .env.example to .env in the FlowStudio folder and fill in the key, or use Flow\'s own audio / effects only. All other tools work without it.' };
}

async function toolAudioListVoices() {
  const key = elevenLabsKey();
  if (!key) return elevenLabsNotConfigured();
  try {
    const resp = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key } });
    if (!resp.ok) return { ok: false, error: 'ELEVENLABS_HTTP_' + resp.status, message: (await resp.text()).slice(0, 500) };
    const data = await resp.json();
    return { ok: true, voices: (data.voices || []).map((v) => ({ voiceId: v.voice_id, name: v.name, category: v.category })) };
  } catch (e) {
    return { ok: false, error: 'ELEVENLABS_NETWORK', message: String(e && e.message || e) };
  }
}

async function toolAudioTts(args = {}) {
  const key = elevenLabsKey();
  if (!key) return elevenLabsNotConfigured();
  if (!args.text) return { ok: false, error: 'MISSING_ARGS', message: 'text is required.' };
  const el = config.elevenLabs || {};
  const voiceId = args.voiceId || process.env.ELEVENLABS_VOICE_ID || el.defaultVoiceId || '';
  if (!voiceId) return { ok: false, error: 'NO_VOICE', message: 'No voiceId given and no default voice configured (ELEVENLABS_VOICE_ID / config.elevenLabs.defaultVoiceId). Use audio_list_voices to pick one.' };
  let modelId = args.modelId || process.env.ELEVENLABS_MODEL_ID || el.defaultModelId || 'auto';
  // The API needs a concrete model id; "auto" maps to the strong multilingual default.
  if (modelId === 'auto') modelId = 'eleven_multilingual_v2';
  try {
    const resp = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voiceId), {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      body: JSON.stringify({ text: String(args.text), model_id: modelId, voice_settings: el.voiceSettings || undefined }),
    });
    if (!resp.ok) return { ok: false, error: 'ELEVENLABS_HTTP_' + resp.status, message: (await resp.text()).slice(0, 500) };
    const buf = Buffer.from(await resp.arrayBuffer());
    let outPath;
    if (args.project) {
      const dir = projectDir(args.project);
      outPath = path.join(dir, 'audio', (args.outputName || 'narration') + '.mp3');
    } else {
      outPath = path.join(PKG_ROOT, 'outputs', (args.outputName || 'narration') + '.mp3');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
    }
    fs.writeFileSync(outPath, buf);
    return { ok: true, file: outPath, bytes: buf.length, voiceId, modelId };
  } catch (e) {
    return { ok: false, error: 'ELEVENLABS_NETWORK', message: String(e && e.message || e) };
  }
}

/* ------------------------------------------------------------------ */
/* MCP plumbing (hand-rolled JSON-RPC 2.0 over stdio)                  */
/* ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'director_get_playbook',
    description: 'Returns the full Flow Studio director playbook (rules, brief gate, 6-stage workflow). Call this before any video production work.',
    inputSchema: { type: 'object', properties: {} },
    handler: toolGetPlaybook,
  },
  {
    name: 'flow_check_status',
    description: 'Checks whether the Chrome extension is connected and whether a Google Flow tab is open and its prompt box is present. autoOpen opens the Flow tab if missing; refresh reloads it; diagnose returns extra UI diagnostics.',
    inputSchema: { type: 'object', properties: { autoOpen: { type: 'boolean' }, refresh: { type: 'boolean' }, diagnose: { type: 'boolean' } } },
    handler: toolCheckStatus,
  },
  {
    name: 'flow_generate_scene',
    description: 'Generates one scene in Google Flow via the extension: types the prompt, optionally uploads an image, clicks generate, waits for the clip and downloads it into the project scenes folder. One action per scene.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        sceneId: { type: 'string' },
        prompt: { type: 'string' },
        imagePath: { type: 'string', description: 'Optional image path relative to the FlowStudio folder (served to the page via the bridge).' },
        aspectRatio: { type: 'string', enum: ['9:16', '16:9'] },
        quality: { type: 'string' },
      },
      required: ['project', 'sceneId', 'prompt'],
    },
    handler: toolGenerateScene,
  },
  {
    name: 'flow_list_scenes',
    description: 'Lists the scenes recorded for a project (status, file, credits) from its scenes.json.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'] },
    handler: toolListScenes,
  },
  {
    name: 'stitch_video',
    description: 'Stitches a project\'s scene clips with FFmpeg: normalizes to the project aspect (1080x1920 or 1920x1080, 30fps, H.264/AAC), concatenates, optionally mixes narration (full volume) and music (ducked low), loudness-normalizes, writes projects/<project>/final/<outputName>.mp4.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        sceneIds: { type: 'array', items: { type: 'string' } },
        narrationPath: { type: 'string' },
        musicPath: { type: 'string' },
        outputName: { type: 'string' },
        aspectRatio: { type: 'string', enum: ['9:16', '16:9'] },
      },
      required: ['project'],
    },
    handler: toolStitchVideo,
  },
  {
    name: 'audio_list_voices',
    description: 'Lists ElevenLabs voices. Returns NOT_CONFIGURED if ELEVENLABS_API_KEY is not set.',
    inputSchema: { type: 'object', properties: {} },
    handler: toolAudioListVoices,
  },
  {
    name: 'audio_tts',
    description: 'Generates narration audio with ElevenLabs and saves it (project audio folder or outputs/). Returns NOT_CONFIGURED if no API key is set.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        voiceId: { type: 'string' },
        modelId: { type: 'string' },
        project: { type: 'string' },
        outputName: { type: 'string' },
      },
      required: ['text'],
    },
    handler: toolAudioTts,
  },
];

function sendRpc(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case 'initialize':
        return sendRpc({ jsonrpc: '2.0', id, result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'flow-studio', version: '0.1.0' },
        } });
      case 'ping':
        return sendRpc({ jsonrpc: '2.0', id, result: {} });
      case 'tools/list':
        return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === (params && params.name));
        if (!tool) return sendRpc({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool: ' + (params && params.name) } });
        const value = await tool.handler((params && params.arguments) || {});
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        const isError = !!(value && typeof value === 'object' && value.ok === false);
        return sendRpc({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError } });
      }
      default:
        if (!isNotification) return sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  } catch (e) {
    if (!isNotification) sendRpc({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e && e.message || e) } });
  }
}

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch (_) { return; }
    handleRpc(msg);
  });
  rl.on('close', () => process.exit(0));
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */
async function main() {
  const argv = process.argv.slice(2);
  startBridge();

  if (argv.includes('--bridge-only')) {
    console.error('[flow-studio] bridge-only mode; MCP stdio disabled.');
    setInterval(() => {}, 1 << 30); // keep the process alive for testing
    return;
  }

  const stitchIdx = argv.indexOf('--selftest-stitch');
  if (stitchIdx >= 0 && argv[stitchIdx + 1]) {
    const result = await stitchVideo(argv[stitchIdx + 1], { outputName: 'selftest-final' });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
  }

  startStdio();
}

main().catch((e) => { console.error('[flow-studio] fatal:', e); process.exit(1); });
