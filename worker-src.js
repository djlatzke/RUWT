// Tilt on Cloudflare: serves the app, watches live games every minute, and sends push alerts.
// CORE below is lifted from index.html by build.mjs, so alerts always use the app's own ratings.
import { DurableObject } from 'cloudflare:workers';

/*CORE*/

const RAW = 'https://raw.githubusercontent.com/djlatzke/tilt/main/';
const FILES = {
  'index.html': 'text/html; charset=utf-8', 'sw.js': 'text/javascript; charset=utf-8',
  'manifest.webmanifest': 'application/manifest+json', 'icon.svg': 'image/svg+xml',
  'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png',
  'icon-512.png': 'image/png', 'icon-maskable-512.png': 'image/png',
};
const SITE = 'https://tilt.danlatzke.com';
const MAX_DEVICES = 25;
// Alert levels, on the app's heat scale (matchup + live jump). MIN_JUMP is what the action alone must add.
const LEVELS = [100, 108, 113], MIN_JUMP = 30, PACE = 15 * 60000;
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname;
    const box = env.WATCHER.get(env.WATCHER.idFromName('main'));
    if (path.startsWith('/api/')) {
      if (req.method === 'GET') {
        if (path === '/api/charlotte') return json(await box.charlotte(), 200, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=600' });
        if (path === '/api/push/key') return json({ key: await box.publicKey() });
        if (path === '/api/status') return json(await box.status());
        return json({ error: 'not found' }, 404);
      }
      if (req.method !== 'POST') return json({ error: 'method' }, 405);
      if (req.headers.get('origin') !== SITE) return json({ error: 'origin' }, 403);
      const text = await req.text();
      if (text.length > 4000) return json({ error: 'too large' }, 413);
      let body; try { body = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
      if (path === '/api/push/subscribe') { const r = await box.subscribe(body); return json(r, r.error ? 400 : 200); }
      if (path === '/api/push/unsubscribe') return json(await box.unsubscribe(String(body?.endpoint || '')));
      if (path === '/api/push/test') { const r = await box.test(String(body?.endpoint || '')); return json(r, r.error ? 400 : 200); }
      return json({ error: 'not found' }, 404);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (!Object.hasOwn(FILES, name)) return new Response('Not found', { status: 404 });
    const file = await env.SITE_FILES.get('site:' + name, 'arrayBuffer');
    if (!file) return new Response('Tilt is starting up. Try again in a minute.', { status: 503, headers: { 'retry-after': '60' } });
    return new Response(req.method === 'HEAD' ? null : file, { headers: {
      'content-type': FILES[name], 'cache-control': name.endsWith('.png') ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-frame-options': 'DENY',
    } });
  },
  async scheduled(ev, env, ctx) {
    const minute = new Date(ev.scheduledTime).getUTCMinutes();
    if (minute % 5 === 0) ctx.waitUntil(syncSite(env).catch(e => console.error('sync', e.message)));
    const box = env.WATCHER.get(env.WATCHER.idFromName('main'));
    if (minute % 30 === 7) ctx.waitUntil(box.refreshCharlotte().catch(e => console.error('charlotte', e.message)));
    for (const key of await box.due()) {
      try { await box.check(key); } catch (e) { console.error('check', key, e.message); }   // one league failing never stops the rest
    }
  },
};

// Whatever is saved to the GitHub repo goes live here within a few minutes.
async function syncSite(env) {
  const have = new Map((await env.SITE_FILES.list()).keys.map(k => [k.name, k.metadata?.hash]));
  for (const name of [...Object.keys(FILES), 'worker.js']) {
    const r = await fetch(RAW + name, { headers: { 'user-agent': 'tilt-sync' } });
    if (!r.ok) continue;                                             // keep the last good copy
    const buf = await r.arrayBuffer();
    if (name === 'index.html') { const t = new TextDecoder().decode(buf); if (!t.includes('APP_NAME') || !t.trimEnd().endsWith('</html>')) continue; }
    const hash = b64u(await crypto.subtle.digest('SHA-256', buf));
    const key = (name === 'worker.js' ? 'repo:' : 'site:') + name;
    if (have.get(key) !== hash) await env.SITE_FILES.put(key, buf, { metadata: { hash } });
  }
}

export class Watcher extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const m = await ctx.storage.get(['meta', 'sent', 'odds', 'peaks', 'charlotte']);
      this.meta = m.get('meta') || {}; this.sent = m.get('sent') || {};
      Object.assign(CORE.state.oddsCache, m.get('odds') || {});
      Object.assign(CORE.state.peakMargin, m.get('peaks') || {});
      this.local = m.get('charlotte') || {}; Object.assign(CORE.LOCAL_NFL, this.local);
    });
  }
  async keys() {
    if (this.vapid) return this.vapid;
    let k = await this.ctx.storage.get('vapid');
    if (!k) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      k = { pub: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
      await this.ctx.storage.put('vapid', k);                        // the private key never leaves this object
    }
    return this.vapid = k;
  }
  async publicKey() { return (await this.keys()).pub; }
  async subs() { return this.ctx.storage.list({ prefix: 'sub:' }); }
  async subscribe(body) {
    const s = body?.subscription; let host = '';
    try { const u = new URL(s.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
    if (!PUSH_HOSTS.test(host)) return { error: 'unsupported push service' };
    try { if (unb64u(s.keys.p256dh).length !== 65 || unb64u(s.keys.auth).length !== 16) throw 0; } catch { return { error: 'bad keys' }; }
    const id = 'sub:' + await sha(s.endpoint), all = await this.subs();
    if (!all.has(id) && all.size >= MAX_DEVICES) return { error: 'too many devices' };
    const min = LEVELS.includes(body.min) ? body.min : 108;
    await this.ctx.storage.put(id, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, min, quiet: body.quiet !== false });
    return { ok: true, min };
  }
  async unsubscribe(endpoint) { await this.ctx.storage.delete('sub:' + await sha(endpoint)); return { ok: true }; }
  async test(endpoint) {
    const id = 'sub:' + await sha(endpoint), sub = await this.ctx.storage.get(id);
    if (!sub) return { error: 'not subscribed' };
    if (Date.now() - (this.lastTest || 0) < 5000) return { error: 'wait a few seconds' };
    this.lastTest = Date.now();
    const status = await this.push(id, sub, { title: 'Tilt alerts are on', body: 'This is what a heads-up will look like.', tag: 'test', url: SITE + '/' });
    return status < 300 ? { ok: true } : { error: 'push service said ' + status };
  }
  async push(id, sub, msg) {
    const r = await sendPush(sub, msg, await this.keys());
    if (r.status === 404 || r.status === 410) await this.ctx.storage.delete(id);   // app removed or alerts turned off
    else if (r.status >= 300) console.error('push', r.status, (await r.text()).slice(0, 200));
    return r.status;
  }

  // Which leagues need a look this minute: every minute while live, every 15 otherwise.
  async due() {
    if (!(await this.subs()).size) return [];
    const now = Date.now();
    return CORE.LEAGUES.filter(L => !L.event && !L.tennis && CORE.inSeason(L)).filter(L => {
      const m = this.meta[L.key];
      if (!m) return true;
      const age = now - m.at;
      return (m.live || (m.next && now >= m.next - 60000)) ? age >= 50000 : age >= 15 * 60000;
    }).sort((a, b) => (this.meta[a.key]?.at || 0) - (this.meta[b.key]?.at || 0)).slice(0, 5).map(L => L.key);
  }
  async check(key) {
    const L = CORE.LEAGUES.find(x => x.key === key); if (!L) return;
    const now = Date.now(), prev = this.meta[key];
    this.meta[key] = { ...(prev || {}), at: now };                   // count failures too, so a dead feed isn't hammered
    const games = await loadGames(L);
    const live = games.filter(g => g.state === 'in');
    if (key === 'mlb') CORE.state.mlbRace = CORE.mlbRace(games);
    live.forEach(CORE.scoreGame);
    const close = live.filter(g => g.rating >= 68 || CORE.isLate(g)).sort((a, b) => b.rating - a.rating).slice(0, 8);
    if (close.length) { await CORE.enrichWinProb(close); close.forEach(CORE.scoreGame); }
    const next = games.filter(g => g.state === 'pre' && +g.start > now - 3600000).map(g => +g.start).sort((a, b) => a - b)[0] || null;
    this.meta[key] = { at: now, ok: now, live: live.length, next, games: games.length };
    await this.alert(live);
    this.trim(now);
    await this.ctx.storage.put({ meta: this.meta, sent: this.sent, odds: CORE.state.oddsCache, peaks: CORE.state.peakMargin });
  }
  trim(now) {
    for (const [k, v] of Object.entries(this.sent)) if (now - v.last > 2 * 86400000) delete this.sent[k];
    const o = CORE.state.oddsCache; for (const k in o) if (now - (o[k].at || 0) > 2 * 86400000) delete o[k];
    const p = CORE.state.peakMargin, ks = Object.keys(p); if (ks.length > 600) ks.slice(0, ks.length - 600).forEach(k => delete p[k]);
  }
  async alert(games) {
    const now = Date.now(), hour = etHour(now);
    games = games.filter(g => g.jump >= MIN_JUMP && onBoard(g)).sort((a, b) => b.heat - a.heat);
    if (!games.length) return;
    for (const [id, sub] of await this.subs()) {
      if (sub.quiet && hour < 8) continue;
      const min = LEVELS.includes(sub.min) ? sub.min : 108, dev = id.slice(4, 20);
      for (const g of games) {
        const why = reason(g), k = dev + '|' + g.id;
        if (!why || g.heat < min || this.sent[k]) continue;          // one alert per game
        const last = Math.max(0, ...Object.entries(this.sent).filter(([x]) => x.startsWith(dev)).map(([, v]) => v.last));
        if (now - last < PACE && g.heat < min + 8) continue;         // no pile-ups unless it's special; retried next minute
        const status = await this.push(id, sub, message(g, why)).catch(e => { console.error('push', e.message); return 0; });
        if (status >= 200 && status < 300) this.sent[k] = { n: 1, last: now, kinds: [why.kind], heat: g.heat, jump: g.jump, name: g.away.abbr + '@' + g.home.abbr };
      }
    }
  }

  // Charlotte's Sunday-afternoon FOX and CBS games, matched against ESPN's real schedule.
  async refreshCharlotte() {
    const L = CORE.LEAGUES.find(x => x.key === 'nfl'); if (!CORE.inSeason(L)) return;
    const games = (await loadGames(L)).filter(g => CORE.sundayAfternoon(g) && g.state !== 'post' && g.broadcasts.some(b => /^(fox|cbs)$/i.test(b.name)));
    if (!games.length) return;
    const r = await fetch('https://entitledsports.com/schedule/markets/charlotte/', { headers: { 'user-agent': 'Tilt/1.0 (+' + SITE + ')' } });
    if (!r.ok) throw new Error('lineup page ' + r.status);
    const found = parseLineup(await r.text(), games);
    this.lineup = { at: Date.now(), seen: found.length };
    const day = CORE.dayKey(games[0].start), panthers = games.find(g => [g.away.abbr, g.home.abbr].includes('CAR'));
    // Only trust a full-looking slate: 2 or 3 games, with the Panthers in it when they play.
    if (found.length < 2 || found.length > 3 || (panthers && !found.includes(panthers))) return;
    this.local = { [day]: found.map(g => [g.away.abbr, g.home.abbr]) };
    Object.assign(CORE.LOCAL_NFL, this.local);
    await this.ctx.storage.put('charlotte', this.local);
  }
  async charlotte() { return this.local; }
  async status() { return { leagues: this.meta, charlotte: this.local, lineup: this.lineup || null, devices: (await this.subs()).size,
    alerts: Object.entries(this.sent).map(([k, v]) => ({ game: k.split('|')[1], name: v.name, why: v.kinds.join(','), heat: v.heat, jump: v.jump, at: new Date(v.last).toISOString() })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40) }; }
}

async function loadGames(L) {
  const base = `https://site.api.espn.com/apis/site/v2/sports/${L.path}/scoreboard`, q = L.qs ? '?' + L.qs : '';
  const parse = d => (d.events || []).flatMap(ev => CORE.normalizeEvent(L, ev)).filter(Boolean);
  if (L.weekly) return parse(await CORE.getJSON(base + q));
  const now = new Date(), days = etHour(+now) < 5 ? [CORE.shiftDay(now, -1), now] : [now], out = new Map();
  for (const d of days) for (const g of parse(await CORE.getJSON(base + (q ? q + '&' : '?') + 'dates=' + CORE.ymd(d)))) out.set(g.id, g);
  return [...out.values()];
}
export function parseLineup(html, games) {
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ')
    .split(/not on local tv/i)[0];                                   // below this heading are the Sunday Ticket games
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return games.filter(g => {
    const station = g.broadcasts.some(b => /^fox$/i.test(b.name)) ? 'WJZY' : 'WBTV';
    // The Charlotte station has to come straight after the matchup: "CAR Panthers @ PIT Steelers WJZY 46".
    return new RegExp(esc(g.away.name) + '\\s*(?:at|@|vs\\.?)\\s*(?:[A-Z]{2,3}\\s+)?' + esc(g.home.name) + '[^A-Za-z]{0,6}' + station).test(text);
  });
}

const etHour = ms => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(ms)) % 24;
const NAMES = { NFLN: 'NFL Network', BTN: 'Big Ten Network', SECN: 'SEC Network', ACCN: 'ACC Network', NHLN: 'NHL Network' };
const ORDER = [[/^(ot|extras)$/i, 'ot'], [/comeback/i, 'comeback'], [/upset/i, 'upset'], [/down to the wire/i, 'wire']];
// Only games the app itself would show Dan.
const onBoard = g => !(g.league.college && !CORE.collegeRelevant(g)) && !(g.league.watchableOnly && !g.watch.ok && !CORE.hasFav(g));
// What the game rated before it took off.
export function before(g) { const c = { ...g, state: 'pre' }; CORE.scoreGame(c); return c.rating; }
export function reason(g) {
  for (const [re, kind] of ORDER) { const t = g.tags.find(t => t[1] === 'hot' && re.test(t[0])); if (t) return { kind, label: t[0] === 'OT' ? 'Overtime' : t[0] === 'Extras' ? 'Extra innings' : t[0] }; }
  const p = g.tags.find(t => t[1] === 'perf'); return p ? { kind: 'perf', label: p[0] } : null;
}
export function message(g, why) {
  const p = g.watch?.primary, tv = p ? (NAMES[p.label] || p.label) + (p.ch ? `, ch. ${p.ch}` : '') : '';
  const was = before(g);
  return { title: `${why.label}: ${g.away.name} ${g.away.score}, ${g.home.name} ${g.home.score}`,
    body: [g.detail, tv && 'Flip to ' + tv, g.rating - was >= 5 ? `Jumped from ${was} to ${g.rating}` : 'Rated ' + g.rating].filter(Boolean).join(' · '), tag: g.id, url: SITE + '/' };
}

/* Web Push: RFC 8291 encryption and RFC 8292 sign-in, with the built-in crypto. */
const enc = new TextEncoder();
export function b64u(b) { const u = new Uint8Array(b); let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
export function unb64u(s) { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); }
const sha = async s => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encrypt(sub, text) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const me = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', me.publicKey));
  const peer = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, me.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(enc.encode('WebPush: info\0'), ua, pub), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, pub.length]), pub, data);
}
export async function vapidHeader(endpoint, keys) {
  const part = o => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE });
  const key = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return `vapid t=${head}.${b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head)))}, k=${keys.pub}`;
}
async function sendPush(sub, msg, keys) {
  return fetch(sub.endpoint, { method: 'POST', body: await encrypt(sub, JSON.stringify(msg)), headers: {
    authorization: await vapidHeader(sub.endpoint, keys), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
    ttl: '900', urgency: 'high', topic: (await sha(msg.tag)).slice(0, 32) } });
}
