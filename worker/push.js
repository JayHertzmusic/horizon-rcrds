// Notificaciones push al móvil (Web Push): el panel instalado como app («Añadir a pantalla de inicio» en el iPhone)
// recibe un aviso cuando llega una respuesta a un formulario (demos, Release Form…) o alguien firma un contrato.
// Sin librerías: cifrado RFC 8291 (aes128gcm) y firma VAPID (RFC 8292) con WebCrypto.
// Las claves VAPID se crean solas la primera vez y se guardan en panel_settings ('vapid').
// Los owners siempre pueden; del team, solo a quien un owner se lo dé en Team (y solo de lo que puede ver).

import { canSeeForm } from './forms.js';

const now = () => Date.now();
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const enc = new TextEncoder();

export const PUSH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, email TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, ua TEXT, created_at INTEGER NOT NULL, last_ok INTEGER, fails INTEGER NOT NULL DEFAULT 0)`,
  // qué avisos ha apagado cada persona (lista de claves: 'mail', 'contracts', 'form:<id>'); sin fila = todos encendidos
  `CREATE TABLE IF NOT EXISTS push_prefs (email TEXT PRIMARY KEY, off TEXT NOT NULL DEFAULT '[]', updated_at INTEGER)`,
];
// clave de cada tipo de aviso (la misma que guarda push_prefs)
const needKey = need => need?.form ? 'form:' + need.form.id : typeof need === 'string' ? need : '';

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); };
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

/* ---------------- Claves VAPID (una sola vez) ---------------- */
let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  let row = await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const v = { jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    // (si dos peticiones las crean a la vez, se queda la primera)
    await env.DB.prepare("INSERT OR IGNORE INTO panel_settings (key, value) VALUES ('vapid', ?)").bind(JSON.stringify(v)).run();
    row = await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'vapid'").first();
  }
  const v = parse(row.value);
  vapidCache = { pub: v.pub, key: await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
  return vapidCache;
}
export async function vapidPublicKey(env) { return (await vapid(env)).pub; }

async function vapidAuth(env, endpoint) {
  const v = await vapid(env);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  // sub: un contacto del que envía (Apple lo exige); el correo de Horizon
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + 12 * 3600, sub: 'mailto:' + (env.MAIL_TO || 'contacthorizonids@gmail.com') })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

/* ---------------- Cifrado del mensaje (aes128gcm) ---------------- */
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}
async function encrypt(sub, text) {
  const uaPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   // tamaño de registro 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

/* ---------------- Enviar ---------------- */
async function sendOne(env, sub, msg) {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    body: await encrypt(sub, JSON.stringify(msg)),
  });
  if (res.status === 404 || res.status === 410) {   // el móvil quitó el permiso o borró la app: fuera
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
    return false;
  }
  if (!res.ok) {
    console.error('push', res.status, (await res.text().catch(() => '')).slice(0, 200));
    // (un móvil que falla 20 veces seguidas ya no sirve: fuera)
    await env.DB.batch([env.DB.prepare('UPDATE push_subs SET fails = fails + 1 WHERE endpoint = ?').bind(sub.endpoint), env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND fails >= 20').bind(sub.endpoint)]);
    return false;
  }
  await env.DB.prepare('UPDATE push_subs SET last_ok = ?, fails = 0 WHERE endpoint = ?').bind(now(), sub.endpoint).run();
  return true;
}
// quién recibe un aviso: los owners siempre; del team, los que tienen los avisos activados (lo decide un owner en Team)
// y solo si pueden ver lo que ha llegado (ese formulario, Contracts o Mail)
async function recipients(env, need) {
  const ok = new Set(String(env.OWNER_EMAILS || '').toLowerCase().split(/[\s,;]+/).filter(Boolean));
  const ms = (await env.DB.prepare('SELECT email, mail, perms, forms FROM panel_members WHERE push = 1').all().catch(() => ({ results: [] }))).results;
  for (const m of ms) {
    const perms = parse(m.perms) || {}, forms = parse(m.forms);
    const sees = sec => !!(perms[sec]?.view || perms[sec]?.edit || perms[sec]?.delete);
    const s = { owner: false, email: m.email, perms, role: { id: null, forms: forms && typeof forms === 'object' ? forms : {} } };
    let yes = false;
    if (need?.form) yes = canSeeForm(s, need.form);
    else if (need === 'contracts') yes = sees('contracts');
    else if (need === 'mail') yes = m.mail === 1;
    if (yes) ok.add(m.email);
  }
  // cada uno puede apagar los avisos que no quiere (Notifications en el panel)
  const key = needKey(need);
  if (key && ok.size) {
    const rows = (await env.DB.prepare('SELECT email, off FROM push_prefs WHERE email IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...ok])).all().catch(() => ({ results: [] }))).results;
    for (const r of rows) if ((parse(r.off) || []).includes(key)) ok.delete(r.email);
  }
  return ok;
}
// los avisos que puede recibir esta persona (solo lo que puede ver), para elegir cuáles quiere
async function pushChoices(env, s) {
  const sees = sec => !!s.owner || !!(s.perms?.[sec]?.view || s.perms?.[sec]?.edit || s.perms?.[sec]?.delete);
  const forms = (await env.DB.prepare('SELECT id, slug, title, access FROM forms ORDER BY position, title').all().catch(() => ({ results: [] }))).results.filter(f => canSeeForm(s, f));
  return [
    ...forms.map(f => ({ key: 'form:' + f.id, label: /demo/i.test(f.slug || '') && !/demo/i.test(f.title || '') ? `${f.title} (demos)` : f.title, kind: 'form', demo: /demo/i.test(f.slug || '') })),
    ...(sees('contracts') ? [{ key: 'contracts', label: 'Contracts', sub: 'When someone signs', kind: 'contracts' }] : []),
    ...(s.owner || s.mail ? [{ key: 'mail', label: 'Emails', sub: 'New emails from people (no spam or ads)', kind: 'mail' }] : []),
  ];
}
// a los móviles de quien deba recibirlo (o solo a los de un email: aviso de prueba)
export async function notify(env, msg, email = null) {
  const { need, ...payload } = msg;   // (need no viaja al móvil)
  const who = email ? new Set([email]) : await recipients(env, need);
  const subs = (await env.DB.prepare('SELECT * FROM push_subs').all().catch(() => ({ results: [] }))).results.filter(s => who.has(s.email));
  const ok = await Promise.all(subs.map(s => sendOne(env, s, payload).catch(e => { console.error('push', e); return false; })));
  return ok.filter(Boolean).length;
}
// (sin esperar a que termine si se puede: el artista no tiene que esperar a Apple)
export function notifyLater(env, ctx, msg) {
  const job = notify(env, msg).catch(e => console.error('push', e));
  if (ctx?.waitUntil) ctx.waitUntil(job); else return job;
}

/* ---------------- Mensajes ---------------- */
// respuesta nueva a un formulario: «🎧 New demo · Artista — Track» / «📝 Release Form · Artista»
export function formMessage(f, data, responseId) {
  data = data && typeof data === 'object' ? data : {};   // (nunca rompe el guardado de la respuesta)
  const qs = (parse(f.fields) || []).filter(x => x.type !== 'section');
  const val = x => { const v = x && data[x.id]; return Array.isArray(v) ? v.join(', ') : String(v || '').trim(); };
  const artist = val(qs.find(x => x.type === 'text' && /artist|name/i.test(x.label || '')));
  const track = val(qs.find(x => x.type === 'text' && /track|title|song|tema/i.test(x.label || '')));
  const first = val(qs.find(x => x.type === 'text' && val(x)));
  const demo = /demo/i.test(f.slug || '');
  const who = [artist || (!track ? first : ''), track].filter(Boolean).join(' — ').slice(0, 140);
  return {
    title: demo ? '🎧 New demo' : `📝 ${String(f.title || 'Form').slice(0, 60)}`,
    body: who || 'New response',
    tag: `form-${f.id}-${responseId || now()}`,
    open: `form:${f.id}`,
    need: { form: { id: f.id, access: f.access } },
  };
}
export function contractMessage(title, signer, all) {
  return {
    title: all ? '✅ Contract signed' : '✍️ New signature',
    body: all ? `${title} — everyone has signed` : `${signer} signed “${title}”`.slice(0, 160),
    tag: `contract-${now()}`,   // (cada firma su propio aviso: con el mismo tag, la segunda tapaba la primera sin sonar)
    open: 'contracts',
    need: 'contracts',
  };
}

/* ---------------- API del panel (/api/push/*) ---------------- */
export async function pushApi(req, env, s, p) {
  if (s.sync || !(s.owner || s.push)) return { error: 'Ask an owner to give you phone notifications.', status: 403 };
  if (p === '/api/push/key' && req.method === 'GET') return { key: await vapidPublicKey(env) };
  const b = req.method === 'POST' ? parse(await req.text()) || {} : {};
  const endpoint = String(b.endpoint || '');
  if (endpoint && !/^https:\/\/[\w.-]+(:\d+)?\//.test(endpoint)) return { error: 'Invalid subscription.', status: 400 };
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    const k = b.keys || {};
    if (!endpoint || !/^[\w-]{40,200}$/.test(String(k.p256dh || '')) || !/^[\w-]{10,60}$/.test(String(k.auth || ''))) return { error: 'Invalid subscription.', status: 400 };
    await env.DB.prepare('INSERT INTO push_subs (endpoint, email, p256dh, auth, ua, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua, fails = 0')
      .bind(endpoint, s.email, String(k.p256dh), String(k.auth), String(req.headers.get('User-Agent') || '').slice(0, 200), now()).run();
    const sent = await notify(env, { title: '🔔 Notifications on', body: 'You will get a notification here for new demos, forms, signed contracts and emails.', tag: 'push-test', open: '' }, s.email);
    return { ok: true, sent };
  }
  if (p === '/api/push/unsubscribe' && req.method === 'POST') {
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND email = ?').bind(endpoint, s.email).run();
    return { ok: true };
  }
  if (p === '/api/push/test' && req.method === 'POST') {
    const sent = await notify(env, { title: '🔔 HORIZON RCRDS', body: 'Test notification. Everything works.', tag: 'push-test', open: '' }, s.email);
    return { ok: true, sent };
  }
  // qué avisos quiere cada uno (vale para todos sus dispositivos)
  if (p === '/api/push/prefs' && req.method === 'GET') {
    const row = await env.DB.prepare('SELECT off FROM push_prefs WHERE email = ?').bind(s.email).first().catch(() => null);
    return { items: await pushChoices(env, s), off: parse(row?.off) || [] };
  }
  if (p === '/api/push/prefs' && req.method === 'POST') {
    const allowed = new Set((await pushChoices(env, s)).map(x => x.key));
    const row = await env.DB.prepare('SELECT off FROM push_prefs WHERE email = ?').bind(s.email).first().catch(() => null);
    // (se guardan también las de cosas que ahora no ve, por si se las vuelven a dar: no se pierden)
    const keep = (parse(row?.off) || []).filter(k => !allowed.has(k));
    const off = [...new Set([...keep, ...(Array.isArray(b.off) ? b.off.map(String).filter(k => allowed.has(k)) : [])])].slice(0, 200);
    await env.DB.prepare('INSERT INTO push_prefs (email, off, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET off = excluded.off, updated_at = excluded.updated_at').bind(s.email, JSON.stringify(off), now()).run();
    return { ok: true, off: off.filter(k => allowed.has(k)) };
  }
  if (p === '/api/push/status' && req.method === 'POST') {
    const row = endpoint ? await env.DB.prepare('SELECT 1 FROM push_subs WHERE endpoint = ? AND email = ?').bind(endpoint, s.email).first() : null;
    return { on: !!row };
  }
  return { error: 'Not found.', status: 404 };
}
