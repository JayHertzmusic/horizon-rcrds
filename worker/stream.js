/* HORIZON RCRDS — Stream (cola de tracks para los directos).
   Página pública /stream: cualquiera manda su track (nombre, enlace, nota) mientras el envío está abierto.
   Panel → Stream: la cola en pantalla completa (escuchar, Listened, Save, Delete, ruleta, historial…).
   Estados: new (en cola) | kept (Save) | listened | deleted (papelera; se borra sola a los 30 días). */

export class StreamError extends Error { constructor(status, message) { super(message); this.status = status; } }
const now = () => Date.now();
const one = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[<>]/g, '').trim().slice(0, n);
const line = (v, n) => one(v, n).replace(/\s+/g, ' ');
const rid = () => [...crypto.getRandomValues(new Uint8Array(10))].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

export const STREAM_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stream_subs (id TEXT PRIMARY KEY, name TEXT NOT NULL, link TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'new',
     submitted_at INTEGER NOT NULL, listened_at INTEGER, deleted_at INTEGER, restored_at INTEGER, ip TEXT)`,
  `CREATE INDEX IF NOT EXISTS stream_subs_status ON stream_subs (status, submitted_at)`,
];

const AUTO_CLEAN_MS = 12 * 3600e3;   // Auto-clean: lo que lleva más de 12 h (menos lo guardado con Save) va a la papelera
const TRASH_MS = 30 * 864e5;         // la papelera se vacía sola a los 30 días
const MAX_PER_HOUR = 8;              // envíos por persona (IP) y hora en la página pública
const STATUSES = ['new', 'kept', 'listened', 'deleted'];

async function settings(env) {
  const r = await env.DB.prepare("SELECT key, value FROM panel_settings WHERE key IN ('stream_open', 'stream_autoclean', 'stream_v')").all();
  const m = Object.fromEntries(r.results.map(x => [x.key, x.value]));
  return { open: m.stream_open === '1', autoclean: m.stream_autoclean === '1', v: Number(m.stream_v) || 0 };
}
const setKey = (env, k, v) => env.DB.prepare('INSERT INTO panel_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v));
const bump = env => setKey(env, 'stream_v', now()).run();

// enlace: http(s) de verdad (si viene sin https:// se le pone, como hacía el panel de NEUTRO)
function normLink(raw) {
  const s = one(raw, 600).replace(/\s+/g, '');
  if (!s) return '';
  for (const t of [s, 'https://' + s]) {
    try { const u = new URL(t); if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.')) return u.toString().slice(0, 600); } catch { /* siguiente */ }
  }
  return '';
}

/* Limpieza: Auto-clean (si está encendido) y papelera de más de 30 días. La llaman el cron y el propio panel. */
let lastSweep = 0;
export async function streamSweep(env, force = false) {
  if (!force && now() - lastSweep < 5 * 60e3) return;
  lastSweep = now();
  const st = await settings(env).catch(() => null);
  if (!st) return;
  const t = now(); let changed = 0;
  if (st.autoclean) {
    const r = await env.DB.prepare("UPDATE stream_subs SET status = 'deleted', deleted_at = ? WHERE status IN ('new', 'listened') AND MAX(submitted_at, COALESCE(restored_at, 0)) < ?").bind(t, t - AUTO_CLEAN_MS).run();
    changed += r.meta?.changes || 0;
  }
  const d = await env.DB.prepare("DELETE FROM stream_subs WHERE status = 'deleted' AND deleted_at < ?").bind(t - TRASH_MS).run();
  if (changed || d.meta?.changes) await bump(env);
}

/* ---------------- Página pública (/stream) ---------------- */
export async function streamPublic(req, env) {
  if (req.method === 'GET') return { open: (await settings(env)).open };
  if (req.method !== 'POST') throw new StreamError(405, 'Not allowed.');
  const b = await req.json().catch(() => ({}));
  if (one(b.website, 200)) return { ok: true };   // trampa para bots: se hace como que ha ido bien
  if (!(await settings(env)).open) throw new StreamError(403, 'Submissions are closed right now.');
  const name = line(b.name, 150), link = normLink(b.link), note = one(b.note, 500);
  if (!name) throw new StreamError(400, 'Write your name.');
  if (!link) throw new StreamError(400, 'Paste a valid link to your track.');
  const ip = await sha('stream:' + (req.headers.get('cf-connecting-ip') || 'local'));
  const t = now();
  const n = await env.DB.prepare('SELECT COUNT(*) n FROM stream_subs WHERE ip = ? AND submitted_at > ?').bind(ip, t - 3600e3).first();
  if ((n?.n || 0) >= MAX_PER_HOUR) throw new StreamError(429, 'You have sent a lot of tracks already. Try again later.');
  await env.DB.batch([
    env.DB.prepare("INSERT INTO stream_subs (id, name, link, note, status, submitted_at, ip) VALUES (?, ?, ?, ?, 'new', ?, ?)").bind(rid(), name, link, note, t, ip),
    setKey(env, 'stream_v', t),
  ]);
  return { ok: true };
}

const driveNames = new Map();
const unHtml = s => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  const k = e.toLowerCase(); if (k[0] === '#') { const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n ? String.fromCodePoint(n) : m; }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k] ?? m;
});
async function driveName(id) {
  if (driveNames.has(id)) return driveNames.get(id);
  let name = null;
  try {
    const r = await fetch(`https://drive.google.com/file/d/${id}/view`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; HorizonSite/1.0)', 'accept-language': 'en' }, signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const h = (await r.text()).slice(0, 300000);
      const raw = (h.match(/<meta property="og:title" content="([^"]*)"/) || h.match(/<title>([^<]*?)(?: - Google Drive)?<\/title>/) || [])[1];
      const t = raw ? line(unHtml(raw), 200) : '';
      if (t && !/^(google drive|sign in|meet google drive)/i.test(t)) name = t;
    }
  } catch { /* sin nombre */ }
  if (driveNames.size > 500) driveNames.clear();
  driveNames.set(id, name);
  return name;
}

/* ---------------- Panel → Stream ---------------- */
// can(act): permiso del rol en «Stream» (los owners siempre)
export async function streamApi(req, env, s, url, can, audit, ctx) {
  const p = url.pathname.replace(/\/+$/, '');
  const need = act => { if (s.sync || !can(act)) throw new StreamError(403, act === 'view' ? 'You can’t see Stream.' : 'You can’t make changes in Stream.'); };
  if (p === '/api/stream' && req.method === 'GET') {
    need('view');
    ctx?.waitUntil?.(streamSweep(env).catch(e => console.error('stream sweep', e)));
    const st = await settings(env);
    if (url.searchParams.get('v') && Number(url.searchParams.get('v')) === st.v) return { same: true, ...st };
    const r = await env.DB.prepare("SELECT id, name, link, note, status, submitted_at, listened_at, restored_at FROM stream_subs WHERE status <> 'deleted' ORDER BY submitted_at").all();
    return { ...st, items: r.results };
  }
  // nombre del archivo de un enlace de Google Drive (Drive no deja leerlo desde el navegador)
  if (p === '/api/stream/title' && req.method === 'GET') {
    need('view');
    const id = String(url.searchParams.get('drive') || '');
    if (!/^[\w-]{10,100}$/.test(id)) throw new StreamError(400, 'Unknown link.');
    return { title: await driveName(id) };
  }
  need('edit');
  const b = await req.json().catch(() => ({}));
  const t = now();
  if (p === '/api/stream/settings' && req.method === 'POST') {
    const q = [];
    if (typeof b.open === 'boolean') q.push(setKey(env, 'stream_open', b.open ? '1' : '0'));
    if (typeof b.autoclean === 'boolean') q.push(setKey(env, 'stream_autoclean', b.autoclean ? '1' : '0'));
    if (!q.length) throw new StreamError(400, 'Nothing to change.');
    q.push(setKey(env, 'stream_v', t));
    await env.DB.batch(q);
    if (typeof b.open === 'boolean') await audit(b.open ? 'Stream: opened submissions' : 'Stream: closed submissions');
    if (typeof b.autoclean === 'boolean') { await audit(b.autoclean ? 'Stream: auto-clean on' : 'Stream: auto-clean off'); if (b.autoclean) await streamSweep(env, true); }
    return settings(env);
  }
  // mandar a la papelera de golpe: todo lo que hay («Clean all») o lo escuchado («Clear all» del historial)
  if (p === '/api/stream/clean' && req.method === 'POST') {
    const what = b.what === 'listened' ? "status = 'listened'" : "status <> 'deleted'";
    const r = await env.DB.prepare(`UPDATE stream_subs SET status = 'deleted', deleted_at = ? WHERE ${what}`).bind(t).run();
    await bump(env);
    await audit(b.what === 'listened' ? `Stream: cleared listened (${r.meta?.changes || 0})` : `Stream: clean all (${r.meta?.changes || 0})`);
    return { ok: true, n: r.meta?.changes || 0 };
  }
  const m = p.match(/^\/api\/stream\/([a-f0-9]{20})$/);
  if (m && req.method === 'POST') {
    const status = String(b.status || '');
    if (!STATUSES.includes(status)) throw new StreamError(400, 'Unknown action.');
    const cur = await env.DB.prepare('SELECT status FROM stream_subs WHERE id = ?').bind(m[1]).first();
    if (!cur) throw new StreamError(404, 'That track is no longer in the queue.');
    let q;
    if (status === 'listened') q = env.DB.prepare("UPDATE stream_subs SET status = 'listened', listened_at = ? WHERE id = ?").bind(t, m[1]);
    else if (status === 'deleted') q = env.DB.prepare("UPDATE stream_subs SET status = 'deleted', deleted_at = ? WHERE id = ?").bind(t, m[1]);
    // vuelve a la cola (Undo / Restore): cuenta desde ahora para el Auto-clean
    else if (status === 'new') q = env.DB.prepare("UPDATE stream_subs SET status = 'new', listened_at = NULL, restored_at = ? WHERE id = ?").bind(t, m[1]);
    else q = env.DB.prepare("UPDATE stream_subs SET status = 'kept' WHERE id = ?").bind(m[1]);
    await env.DB.batch([q, setKey(env, 'stream_v', t)]);
    return { ok: true };
  }
  throw new StreamError(404, 'Not found.');
}
