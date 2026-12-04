'use strict';
/**
 * aspect.js — cambia la relación de aspecto de un video (9:16, 1:1, 16:9, 4:5, 1080x1920, 1.5…).
 * Modos: blur (fondo difuminado, por defecto) · pad (barras negras) · crop (recorta al centro) · stretch (deforma).
 * Mismo archivo en la API y en el bot (el bot lo usa solo como respaldo cuando la API no responde).
 * API: POST /api/v1/video/aspect?ratio=9:16&mode=blur  (cuerpo = video) → mp4
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execP = promisify(execFile);

// El ffmpeg que usa el bot (FFMPEG_BIN, ffmpeg-static o el del sistema). No se necesita ffprobe: las medidas salen de la salida de ffmpeg.
let FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
if (!process.env.FFMPEG_BIN) { try { const st = require('ffmpeg-static'); if (st) FFMPEG = st; } catch { /* del sistema */ } }

/** Ancho y alto reales (con rotación) del primer video del archivo. */
async function dims(file) {
  let text = '';
  try { await execP(FFMPEG, ['-hide_banner', '-i', file], { timeout: 20_000, maxBuffer: 1 << 20 }); }
  catch (e) { text = `${e.stderr || ''}${e.message || ''}`; } // ffmpeg -i sin salida sale con error, pero imprime los datos
  const line = text.split('\n').find((l) => /Stream #\d+:\d+.*: Video:/.test(l));
  if (!line) throw new Error('That file has no video');
  const m = line.replace(/\[[^\]]*\]/g, '').replace(/(?<![0-9a-z])0x[0-9a-f]+/gi, '').match(/[ ,](\d{2,5})x(\d{2,5})(?=[ ,\[])/);
  if (!m) throw new Error('Could not read the video size');
  let [iw, ih] = [+m[1], +m[2]];
  const rot = Math.abs(Number((text.match(/rotat(?:e|ion)(?: of|\s*:)\s*(-?\d+(?:\.\d+)?)/) || [])[1] || 0)) % 360;
  if (Math.round(rot) === 90 || Math.round(rot) === 270) [iw, ih] = [ih, iw];
  return { iw, ih };
}

const NAMED = {
  vertical: [9, 16], story: [9, 16], reel: [9, 16], reels: [9, 16], tiktok: [9, 16], short: [9, 16], shorts: [9, 16], portrait: [4, 5],
  square: [1, 1], cuadrado: [1, 1], horizontal: [16, 9], wide: [16, 9], landscape: [16, 9], youtube: [16, 9], tv: [4, 3], cinema: [21, 9], cine: [21, 9],
};
const MODES = { blur: 'blur', difuminado: 'blur', pad: 'pad', bars: 'pad', barras: 'pad', crop: 'crop', recortar: 'crop', fill: 'crop', stretch: 'stretch', estirar: 'stretch' };

/** "9:16 crop" / "1080x1920" / "square pad" → { ratio, w?, h?, mode, label } o null. */
function parseSpec(text) {
  const parts = String(text || '').toLowerCase().replace(/,/g, '.').split(/\s+/).filter(Boolean);
  let mode = 'blur', ratio = null, w = null, h = null, label = '';
  for (const p of parts) {
    if (MODES[p]) { mode = MODES[p]; continue; }
    if (NAMED[p]) { ratio = NAMED[p][0] / NAMED[p][1]; label = `${NAMED[p][0]}:${NAMED[p][1]}`; continue; }
    let m = p.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
    if (m && +m[1] > 0 && +m[2] > 0) { ratio = +m[1] / +m[2]; label = `${m[1]}:${m[2]}`; continue; }
    m = p.match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/);
    if (m) { w = +m[1]; h = +m[2]; ratio = w / h; label = `${w}×${h}`; continue; }
    m = p.match(/^\d+(?:\.\d+)?$/);
    if (m && +p > 0) { ratio = +p; label = String(+p); continue; }
  }
  if (!ratio || ratio < 0.2 || ratio > 5) return null;
  return { ratio, w, h, mode, label };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Dimensiones de salida y filtro de ffmpeg para un video de iw×ih. */
function plan(iw, ih, { ratio, w, h, mode }) {
  let W, H;
  if (w && h) { W = even(w); H = even(h); }
  else if (mode === 'crop') { // el recorte nunca agranda: usa lo que cabe dentro del original
    if (iw / ih > ratio) { H = even(ih); W = even(ih * ratio); } else { W = even(iw); H = even(iw / ratio); }
  } else if (mode === 'stretch') { H = even(ih); W = even(ih * ratio); }
  else { W = even(Math.max(iw, ih * ratio)); H = even(Math.max(ih, iw / ratio)); } // pad / blur: el video entero cabe
  const cap = Number(process.env.ASPECT_MAX_SIDE) || 1920;
  const big = Math.max(W, H); if (big > cap) { const k = cap / big; W = even(W * k); H = even(H * k); }
  let vf;
  if (mode === 'crop') vf = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
  else if (mode === 'stretch') vf = `scale=${W}:${H},setsar=1`;
  else if (mode === 'pad') vf = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
  else vf = `split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=25:5,eq=brightness=-0.08[bg];[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
  return { W, H, vf };
}

async function convert(buffer, spec) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'asp-'));
  try {
    const inP = path.join(dir, 'in'); const outP = path.join(dir, 'out.mp4');
    await fs.promises.writeFile(inP, buffer);
    const { iw, ih } = await dims(inP);
    const { vf } = plan(iw, ih, spec);
    const args = ['-loglevel', 'error', '-y', '-i', inP, '-filter_complex', `[0:v]${vf}[o]`, '-map', '[o]'];
    args.push('-map', '0:a?', '-c:v', 'libx264', '-preset', process.env.ASPECT_PRESET || 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outP);
    await execP(FFMPEG, ['-hide_banner', ...args], { timeout: 240_000, maxBuffer: 1 << 20 });
    return await fs.promises.readFile(outP);
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

function register(app, auth) {
  const express = require('express');
  const MAX_MB = Number(process.env.ASPECT_MAX_MB) || 60;
  let busy = 0; const MAX_BUSY = Number(process.env.ASPECT_CONCURRENCY) || 2;
  app.post('/api/v1/video/aspect', auth, express.raw({ type: () => true, limit: `${MAX_MB}mb` }), async (req, res) => {
    const spec = parseSpec(`${req.query.ratio || ''} ${req.query.mode || ''}`);
    if (!spec) return res.status(400).json({ ok: false, error: 'Bad ratio. Use 9:16, 1:1, 16:9, 4:5, 1080x1920…' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: 'Send the video as the request body' });
    if (busy >= MAX_BUSY) return res.status(429).json({ ok: false, error: 'Busy, try again in a moment' });
    busy++;
    try {
      const out = await convert(req.body, spec);
      console.log(`[aspect] ${req.clientName} ${spec.label} ${spec.mode} ${Math.round(req.body.length / 1024)}KB → ${Math.round(out.length / 1024)}KB`);
      res.set('Content-Type', 'video/mp4').set('X-Aspect', spec.label).send(out);
    } catch (e) { console.warn('[aspect]', String(e.message).slice(0, 200)); res.status(422).json({ ok: false, error: String(e.message).slice(0, 160) }); }
    finally { busy--; }
  });
}

module.exports = { parseSpec, plan, convert, register };
