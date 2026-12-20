'use strict';
/**
 * tiktokOriginal.js — busca el archivo "original" de un post (download_addr / bit_rate de la API de la app),
 * que puede ser mayor que lo que anuncia la página web (p. ej. 2160p60). Fase de sondeo: por ahora solo
 * registra en logs lo que devuelve TikTok ([tiktok-orig]); no altera la descarga. TIKTOK_PROBE=0 lo apaga.
 */
const crypto = require('crypto');

const HOSTS = (process.env.TIKTOK_API_HOSTS || 'api16-normal-c-useast1a.tiktokv.com,api22-normal-c-alisg.tiktokv.com,api19-normal-c-useast1a.musical.ly').split(',').map((s) => s.trim()).filter(Boolean);
const UA = 'com.zhiliaoapp.musically/2022600030 (Linux; U; Android 12; en_US; Pixel 6; Build/SD1A.210817.036;tt-ok/3.12.13.4-tiktok)';

const hex = (n) => crypto.randomBytes(n).toString('hex');
const digits = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

function query(id) {
  const q = {
    aweme_id: id, version_name: '26.1.3', version_code: '260103', build_number: '26.1.3', manifest_version_code: '260103',
    update_version_code: '260103', openudid: hex(8), uuid: digits(16), _rticket: Date.now(), ts: Math.floor(Date.now() / 1000),
    device_brand: 'Google', device_type: 'Pixel 6', device_platform: 'android', resolution: '1080*2400', dpi: 420,
    os_version: '12', os_api: 31, carrier_region: 'US', sys_region: 'US', region: 'US', app_name: 'musical_ly', app_language: 'en',
    language: 'en', timezone_name: 'America/New_York', timezone_offset: -18000, channel: 'googleplay', ac: 'wifi', mcc_mnc: '310260',
    is_my_cn: 0, aid: 1233, ssmix: 'a', device_id: digits(19), iid: digits(19),
  };
  return Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

const size = (a) => a ? `${a.width || '?'}x${a.height || '?'} ${a.data_size ? (a.data_size / 1048576).toFixed(1) + 'MB' : 'size?'} urls=${(a.url_list || []).length}` : 'none';

async function probe(id) {
  for (const host of HOSTS) {
    const t0 = Date.now();
    try {
      const res = await fetch(`https://${host}/aweme/v1/feed/?${query(id)}`, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip' }, signal: AbortSignal.timeout(8000) });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      const aw = (json?.aweme_list || []).find((a) => String(a.aweme_id) === String(id)) || json?.aweme_list?.[0];
      if (!aw) { console.log(`[tiktok-orig] ${host} HTTP ${res.status} ${Date.now() - t0}ms sin aweme (${text.length}B${json?.status_code != null ? ', status_code=' + json.status_code : ''}${json?.status_msg ? ' ' + json.status_msg : ''})`); continue; }
      const v = aw.video || {};
      const br = (v.bit_rate || []).map((b) => `${b.play_addr?.width || '?'}x${b.play_addr?.height || '?'} ${b.gear_name || ''} ${b.is_h265 ? 'h265' : 'h264'} ${Math.round((b.bit_rate || 0) / 1000)}kbps`);
      console.log(`[tiktok-orig] ${host} OK ${Date.now() - t0}ms video=${v.width}x${v.height} download_addr=${size(v.download_addr)} play_addr=${size(v.play_addr)} h264=${size(v.play_addr_h264)} bytevc1=${size(v.play_addr_bytevc1)} bit_rate=[${br.join(' | ')}] allow_download=${aw.status?.allow_download ?? aw.video_control?.allow_download ?? '?'}`);
      return aw;
    } catch (e) { console.log(`[tiktok-orig] ${host} error ${Date.now() - t0}ms ${String(e.message).slice(0, 100)}`); }
  }
  return null;
}

module.exports = { probe };
