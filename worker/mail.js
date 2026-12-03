/* Mail: el Gmail de Horizon dentro del panel (Gmail API, gratis).
   - El permiso de Google sale del script de Apps Script de Horizon (el mismo token que Contracts, con el permiso de Gmail).
   - Lo ven los owners y la persona a la que un owner le dé acceso (panel_members.mail = 1), las dos con la bandeja completa.
   - Los correos salen como contact@horizonrcrds.com cuando ese «Enviar como» está listo en Gmail; si no, como el Gmail.
   - Carpetas (Inbox, Starred, Important, Sent, Drafts, Spam, Trash, All mail), etiquetas propias, pestañas de Gmail
     (Primary/Promotions/Social/Updates), acciones en lote, firma de Gmail y plantillas (guardadas en el panel).
   - El servidor casi no procesa nada (plan gratis = poca CPU): el navegador descodifica los correos y monta el mensaje. */
import { readMail, sortMail } from './inbound.js';
import { horizonToken, dropHorizonToken } from './gdocs.js';

export class MailError extends Error { constructor(status, message) { super(message); this.status = status; } }
export const MAIL_FROM_ADDR = 'contact@horizonrcrds.com';
const G = 'https://gmail.googleapis.com/gmail/v1/users/me';
// carpeta → etiquetas de Gmail (o búsqueda)
const BOXES = {
  inbox: { labels: ['INBOX'] }, starred: { labels: ['STARRED'] }, important: { labels: ['IMPORTANT'] }, sent: { labels: ['SENT'] },
  drafts: { labels: ['DRAFT'] }, spam: { labels: ['SPAM'], st: true }, trash: { labels: ['TRASH'], st: true }, all: { q: '-in:trash -in:spam' },
};
const CATS = { primary: 'CATEGORY_PERSONAL', promotions: 'CATEGORY_PROMOTIONS', social: 'CATEGORY_SOCIAL', updates: 'CATEGORY_UPDATES', forums: 'CATEGORY_FORUMS' };
const ID = /^[\w-]{1,80}$/;
const BUSY = 'Gmail is busy for a moment (too many requests in the last minute). Wait a few seconds and try again.';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function gmail(env, path, init = {}, retry = true, again = true) {
  let tok;
  try { tok = await horizonToken(env); } catch (e) { throw new MailError(503, e.message); }
  const r = await fetch(path.startsWith('http') ? path : G + path, { ...init, headers: { Authorization: `Bearer ${tok}`, ...(init.headers || {}) } });
  if (r.ok) return r.status === 204 ? {} : r.json().catch(() => ({}));
  const j = await r.json().catch(() => ({}));
  const msg = j.error?.message || `Error ${r.status}`;
  // token antiguo (sin el permiso de Gmail) o caducado: se pide uno nuevo una vez
  if (retry && (r.status === 401 || (r.status === 403 && /insufficient|scope/i.test(msg)))) { await dropHorizonToken(env); return gmail(env, path, init, false, again); }
  const busy = r.status === 429 || /quota|rate limit|too many|backend error/i.test(msg) || r.status >= 500;
  if (busy && again) { await sleep(1500); return gmail(env, path, init, retry, false); }
  if (busy) throw new MailError(429, BUSY);
  if (/has not been used|is disabled|not been enabled/i.test(msg)) throw new MailError(503, 'The Gmail API is not enabled in the Horizon script (Services → + → Gmail API).');
  if (r.status === 403 && /insufficient|scope/i.test(msg)) throw new MailError(503, 'The Horizon script has no Gmail permission yet. Run _gmailScope in the script and deploy a new version.');
  if (r.status === 404) throw new MailError(404, 'That email no longer exists.');
  throw new MailError(502, `Gmail: ${msg}`);
}
const post = (env, path, body) => gmail(env, path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
// varias lecturas en UNA sola petición a Google (batch): el plan gratis solo deja 6 conexiones a la vez,
// así que pedir 20 correos uno a uno iba en tandas y tardaba. Devuelve un resultado (o null) por ruta, en orden.
async function gmailBatch(env, paths, retry = true, again = true) {
  if (!paths.length) return [];
  let tok;
  try { tok = await horizonToken(env); } catch (e) { throw new MailError(503, e.message); }
  const b = 'hzb' + crypto.randomUUID().replace(/-/g, '');
  // cada elemento: '/ruta' (lectura) o { p: '/ruta', b: {…} } (acción POST)
  const body = paths.map((p, i) => typeof p === 'string'
    ? `--${b}\r\nContent-Type: application/http\r\nContent-ID: <q${i}>\r\n\r\nGET /gmail/v1/users/me${p}\r\n\r\n`
    : `--${b}\r\nContent-Type: application/http\r\nContent-ID: <q${i}>\r\n\r\nPOST /gmail/v1/users/me${p.p}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(p.b || {})}\r\n`).join('') + `--${b}--`;
  const r = await fetch('https://gmail.googleapis.com/batch/gmail/v1', { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': `multipart/mixed; boundary=${b}` }, body });
  if (r.status === 401 && retry) { await dropHorizonToken(env); return gmailBatch(env, paths, false, again); }
  if (r.status === 429 || r.status >= 500) { if (again) { await sleep(1500); return gmailBatch(env, paths, retry, false); } throw new MailError(429, BUSY); }
  if (!r.ok) return Promise.all(paths.slice(0, 15).map(p => (typeof p === 'string' ? gmail(env, p) : post(env, p.p, p.b)).catch(() => null)));   // (si el batch falla, uno a uno; pocos)
  const rb = (r.headers.get('Content-Type') || '').match(/boundary="?([^";]+)"?/)?.[1];
  const text = await r.text(), out = paths.map(() => null), gone = new Set(), slow = new Set();
  for (const part of rb ? text.split('--' + rb) : []) {
    const id = part.match(/Content-ID:\s*<response-q(\d+)>/i)?.[1];
    if (id == null) continue;
    const st = Number(part.match(/HTTP\/1\.1\s+(\d{3})/)?.[1] || 0), a = part.indexOf('{'), z = part.lastIndexOf('}');
    if (st >= 200 && st < 300) { try { out[+id] = a >= 0 ? JSON.parse(part.slice(a, z + 1)) : {}; continue; } catch { out[+id] = {}; continue; } }
    const limited = st === 429 || (st === 403 && /rate ?limit|quota/i.test(part));
    if ((st === 401 || st === 403) && !limited && retry) { await dropHorizonToken(env); return gmailBatch(env, paths, false, again); }
    if (st === 404) gone.add(+id);
    if (limited || st >= 500) slow.add(+id);
  }
  // Google pide esperar con algunas: se espera un poco y se piden solo esas otra vez (una vez)
  if (slow.size) {
    if (again) { await sleep(1500); const idx = [...slow], got = await gmailBatch(env, idx.map(i => paths[i]), retry, false).catch(() => []); idx.forEach((i, k) => { out[i] = got[k] ?? null; }); }
    if (out.every(x => x == null)) throw new MailError(429, BUSY);
    return out;
  }
  // lo que Google no contestó bien en el batch (p. ej. demasiadas a la vez), uno a uno
  const redo = out.map((x, i) => x == null && !gone.has(i) ? i : -1).filter(i => i >= 0).slice(0, 20);
  if (redo.length) await Promise.all(redo.map(async i => { const p = paths[i]; out[i] = await (typeof p === 'string' ? gmail(env, p) : post(env, p.p, p.b)).catch(() => null); }));
  return out;
}
const hdr = (m, name) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === name)?.value || '';
// asunto sin «Re:», «Fwd:», «RE:»… (para juntar respuestas que Gmail dejó en otra conversación)
const baseSubject = s => String(s || '').replace(/^\s*((re|fwd?|rv|aw)\s*(\[\d+\])?\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
const addrs = v => (String(v || '').match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) || []).map(x => x.toLowerCase());
async function related(env, t) {
  const msgs = t.messages || [];
  if (!msgs.length) return [];
  const subj = baseSubject(hdr(msgs[0], 'subject'));
  if (subj.length < 4) return [];
  const me = new Set(msgs.filter(x => (x.labelIds || []).includes('SENT')).flatMap(x => addrs(hdr(x, 'from'))));
  const people = [...new Set(msgs.flatMap(x => (x.labelIds || []).includes('SENT') ? addrs(hdr(x, 'to')) : addrs(hdr(x, 'from'))))].filter(a => !me.has(a)).slice(0, 3);
  if (!people.length) return [];
  // sólo palabras: con signos como «|» dentro de subject:"…" Gmail no encuentra nada
  const words = subj.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!words) return [];
  const q = `subject:(${words}) {${people.map(a => `from:${a} to:${a}`).join(' ')}}`;
  const j = await gmail(env, `/threads?maxResults=6&q=${encodeURIComponent(q)}`);
  const ids = (j.threads || []).map(x => x.id).filter(id => id !== t.id).slice(0, 4);
  if (!ids.length) return [];
  const got = (await gmailBatch(env, ids.map(id => `/threads/${id}?format=full`))).filter(Boolean);
  // sólo si de verdad es el mismo asunto y la misma persona
  return got.filter(o => (o.messages || []).length && baseSubject(hdr(o.messages[0], 'subject')) === subj
    && (o.messages || []).some(x => [...addrs(hdr(x, 'from')), ...addrs(hdr(x, 'to'))].some(a => people.includes(a))));
}

// remitente (contact@ si Gmail ya lo tiene verificado como «Enviar como»; si no, el propio Gmail) y su firma de Gmail
let sendAsCache = null;
async function senders(env) {
  if (sendAsCache && sendAsCache.at > Date.now() - 10 * 60e3) return sendAsCache;
  const j = await gmail(env, '/settings/sendAs');
  const list = j.sendAs || [], primary = list.find(x => x.isPrimary) || {};
  const c = list.find(x => x.sendAsEmail?.toLowerCase() === MAIL_FROM_ADDR);
  const ready = c && (c.verificationStatus === 'accepted' || c.isPrimary);
  const from = ready ? c : primary;
  sendAsCache = { at: Date.now(), me: primary.sendAsEmail || '', contact: !!ready, from: from.sendAsEmail || '', name: 'HORIZON RCRDS', signature: from.signature || primary.signature || '' };
  return sendAsCache;
}
// carpetas y etiquetas con sus contadores
let foldersCache = null;
async function folders(env, fresh) {
  if (!fresh && foldersCache && foldersCache.at > Date.now() - 20e3) return foldersCache.v;
  const list = (await gmail(env, '/labels')).labels || [];
  // todas las etiquetas propias (también las ocultas: el panel las pone en «More», como Gmail)
  const user = list.filter(l => l.type === 'user').sort((a, b) => a.name.localeCompare(b.name)).slice(0, 90);
  const ids = ['INBOX', 'STARRED', 'IMPORTANT', 'DRAFT', 'SPAM', 'TRASH', ...user.map(l => l.id)];
  const [got, prim] = await Promise.all([gmailBatch(env, ids.map(id => `/labels/${encodeURIComponent(id)}`)),
    gmail(env, '/threads?maxResults=500&q=' + encodeURIComponent('in:inbox category:primary is:unread')).catch(() => null)]);
  const n = Object.fromEntries(ids.map((id, i) => [id, got[i] || {}]));
  const v = {
    counts: { inbox: n.INBOX.threadsUnread || 0, drafts: n.DRAFT.messagesTotal || 0, spam: n.SPAM.threadsUnread || 0, important: n.IMPORTANT.threadsUnread || 0, primary: prim ? (prim.threads || []).length : null },
    labels: user.map(l => ({ id: l.id, name: l.name, unread: n[l.id]?.threadsUnread || 0, color: l.color?.backgroundColor || '', text: l.color?.textColor || '',
      list: l.labelListVisibility || 'labelShow', msg: l.messageListVisibility || 'show' })),
  };
  foldersCache = { at: Date.now(), v };
  return v;
}
const ACTS = {
  archive: { removeLabelIds: ['INBOX'] }, read: { removeLabelIds: ['UNREAD'] }, unread: { addLabelIds: ['UNREAD'] },
  star: { addLabelIds: ['STARRED'] }, unstar: { removeLabelIds: ['STARRED'] }, spam: { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] },
  notspam: { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM'] }, important: { addLabelIds: ['IMPORTANT'] }, unimportant: { removeLabelIds: ['IMPORTANT'] },
};
// colores de etiqueta que Gmail acepta (los de su menú «Color de etiqueta»)
export const LABEL_COLORS = ['#000000', '#434343', '#666666', '#999999', '#cccccc', '#efefef', '#f3f3f3', '#ffffff',
  '#fb4c2f', '#ffad47', '#fad165', '#16a766', '#43d692', '#4a86e8', '#a479e2', '#f691b3',
  '#f6c5be', '#ffe6c7', '#fef1d1', '#b9e4d0', '#c6f3de', '#c9daf8', '#e4d7f5', '#fcdee8',
  '#efa093', '#ffd6a2', '#fce8b3', '#89d3b2', '#a0eac9', '#a4c2f4', '#d0bcf1', '#fbc8d9',
  '#e66550', '#ffbc6b', '#fcda83', '#44b984', '#68dfa9', '#6d9eeb', '#b694e8', '#f7a7c0',
  '#cc3a21', '#eaa041', '#f2c960', '#149e60', '#3dc789', '#3c78d8', '#8e63ce', '#e07798',
  '#ac2b16', '#cf8933', '#d5ae49', '#0b804b', '#2a9c68', '#285bac', '#653e9b', '#b65775',
  '#822111', '#a46a21', '#aa8831', '#076239', '#1a764d', '#1c4587', '#41236d', '#83334c'];
const lightBg = c => { const n = parseInt(c.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 150; };
const LABEL_NAME = s => String(s || '').replace(/[\u0000-\u001f]/g, '').replace(/\s*\/\s*/g, '/').replace(/^\/+|\/+$/g, '').trim().slice(0, 200);
// etiquetas: crear, cambiar (nombre con sus subetiquetas, color, dónde se ven) y eliminar
async function labelsApi(env, req, p, m, audit) {
  const mt = p.match(/^\/api\/mail\/labels(?:\/([\w-]{1,80}))?$/);
  if (!mt) return null;
  const all = (await gmail(env, '/labels')).labels || [], mine = all.filter(l => l.type === 'user');
  const taken = (name, skip) => all.some(l => l.id !== skip && l.name.toLowerCase() === name.toLowerCase());
  const done = r => { foldersCache = null; return r; };
  if (!mt[1] && m === 'POST') {
    const b = await req.json().catch(() => ({})), name = LABEL_NAME(b.name);
    if (!name) throw new MailError(400, 'Give the label a name.');
    if (taken(name)) throw new MailError(409, `The label “${name}” already exists.`);
    const l = await post(env, '/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
    await audit(`Created the Mail label “${name}”`);
    return done({ ok: true, id: l.id });
  }
  const lab = mine.find(l => l.id === mt[1]);
  if (!lab) throw new MailError(404, 'That label no longer exists.');
  if (m === 'DELETE') {
    const kids = mine.filter(l => l.name.startsWith(lab.name + '/'));   // sus subetiquetas se van con ella (si no, quedarían sueltas como «padre/hija»)
    for (const l of [...kids.reverse(), lab]) await gmail(env, `/labels/${l.id}`, { method: 'DELETE' });
    await audit(`Deleted the Mail label “${lab.name}”${kids.length ? ` and its ${kids.length} sublabel${kids.length > 1 ? 's' : ''}` : ''} (the emails were not deleted)`);
    return done({ ok: true });
  }
  if (m !== 'PATCH') throw new MailError(405, 'Not allowed.');
  const b = await req.json().catch(() => ({})), body = {};
  if ('list' in b) { if (!['labelShow', 'labelShowIfUnread', 'labelHide'].includes(b.list)) throw new MailError(400, 'Unknown option.'); body.labelListVisibility = b.list; }
  if ('msg' in b) { if (!['show', 'hide'].includes(b.msg)) throw new MailError(400, 'Unknown option.'); body.messageListVisibility = b.msg; }
  if ('color' in b) {
    if (b.color == null || b.color === '') body.color = { backgroundColor: null, textColor: null };
    else { const c = String(b.color).toLowerCase(); if (!LABEL_COLORS.includes(c)) throw new MailError(400, 'Gmail does not accept that colour.'); body.color = { backgroundColor: c, textColor: lightBg(c) ? '#000000' : '#ffffff' }; }
  }
  let renamed = null;
  if ('name' in b) {
    const name = LABEL_NAME(b.name);
    if (!name) throw new MailError(400, 'Give the label a name.');
    if (name.toLowerCase().startsWith(lab.name.toLowerCase() + '/')) throw new MailError(400, 'A label can’t go inside itself.');
    if (name !== lab.name) { if (taken(name, lab.id)) throw new MailError(409, `The label “${name}” already exists.`); body.name = name; renamed = name; }
  }
  if (Object.keys(body).length) await gmail(env, `/labels/${lab.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // como en Gmail: al cambiar el nombre (o moverla dentro de otra), sus subetiquetas van con ella
  if (renamed) {
    for (const k of mine.filter(l => l.name.startsWith(lab.name + '/')))
      await gmail(env, `/labels/${k.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: renamed + k.name.slice(lab.name.length) }) }).catch(() => {});
    await audit(`Renamed the Mail label “${lab.name}” to “${renamed}”`);
  }
  return done({ ok: true });
}
const ACT_LOG = { archive: 'Archived', trash: 'Moved to the Gmail trash', untrash: 'Restored from the trash', spam: 'Reported as spam', notspam: 'Marked as not spam', move: 'Moved' };
async function templates(env) {
  const row = await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'mail_templates'").first().catch(() => null);
  try { const v = JSON.parse(row?.value || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

// buscar trozos de palabra: Gmail solo encuentra palabras enteras («1001» no encuentra «1001tracklists»).
// Guardamos las palabras que salen en asunto / remitente / destinatario / vista previa de los correos que se listan
// y al buscar «1001» se pregunta a Gmail por {1001 1001tracklists 1001recordings …}.
let wordsReady = false;
async function wordsTable(DB) {
  if (wordsReady) return;
  await DB.prepare('CREATE TABLE IF NOT EXISTS mail_words (w TEXT PRIMARY KEY)').run();
  wordsReady = true;
}
const WORD_RX = /[\p{L}\p{N}]{3,40}/gu;
async function saveWords(env, texts) {
  const set = new Set();
  for (const t of texts) for (const w of String(t || '').toLowerCase().replace(/&#?\w+;/g, ' ').match(WORD_RX) || []) set.add(w);
  if (!set.size) return;
  await wordsTable(env.DB);
  await env.DB.prepare('INSERT OR IGNORE INTO mail_words (w) SELECT value FROM json_each(?)').bind(JSON.stringify([...set].slice(0, 3000))).run();
}
const threadTexts = t => (t.messages || []).flatMap(x => [x.snippet, ...(x.payload?.headers || []).filter(h => /^(from|to|cc|subject)$/i.test(h.name)).map(h => h.value)]);
async function widenQuery(env, q) {
  // solo palabras sueltas (sin «from:», comillas, «-» ni {}); el resto se pasa tal cual
  const parts = q.match(/"[^"]*"|\S+/g) || [];
  if (!parts.some(p => /^[\p{L}\p{N}]{2,40}$/u.test(p))) return q;
  try { await wordsTable(env.DB); } catch { return q; }
  const out = [];
  for (const p of parts.slice(0, 8)) {
    if (!/^[\p{L}\p{N}]{2,40}$/u.test(p)) { out.push(p); continue; }
    const lo = p.toLowerCase();
    const r = await env.DB.prepare("SELECT w FROM mail_words WHERE w LIKE ? ESCAPE '\\' AND w <> ? ORDER BY (w LIKE ? ESCAPE '\\') DESC, length(w) LIMIT 25")
      .bind('%' + lo + '%', lo, lo + '%').all().catch(() => ({ results: [] }));
    const more = (r.results || []).map(x => x.w);
    out.push(more.length ? `{${[lo, ...more].join(' ')}}` : p);
  }
  return out.concat(parts.slice(8)).join(' ');
}

// quién del team ha abierto cada correo (at = la última vez) y quién lo ha contestado desde el panel (replied)
let seenReady = false;
async function seenTable(DB) {
  if (seenReady) return;
  await DB.prepare('CREATE TABLE IF NOT EXISTS mail_seen (thread_id TEXT NOT NULL, email TEXT NOT NULL, at INTEGER NOT NULL, replied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (thread_id, email))').run();
  seenReady = true;
}
async function seenMap(DB, ids) {
  if (!ids.length) return {};
  await seenTable(DB);
  const rows = (await DB.prepare(`SELECT x.thread_id AS tid, x.email, x.at, x.replied,
      COALESCE(m.label, (SELECT ps.name FROM panel_sessions ps WHERE ps.email = x.email AND length(ps.name) > 0 ORDER BY ps.created_at DESC LIMIT 1), m.name) AS name,
      COALESCE(CASE WHEN p.avatar IS NOT NULL THEN '/api/public/avatar/' || p.avatar END, m.picture, (SELECT ps.picture FROM panel_sessions ps WHERE ps.email = x.email AND length(ps.picture) > 0 ORDER BY ps.created_at DESC LIMIT 1)) AS picture,
      COALESCE(p.color, m.color) AS color
    FROM mail_seen x LEFT JOIN panel_members m ON m.email = x.email LEFT JOIN panel_profiles p ON p.email = x.email
    WHERE x.thread_id IN (SELECT value FROM json_each(?)) ORDER BY x.at`).bind(JSON.stringify(ids)).all()).results;
  const out = {};
  for (const r of rows) (out[r.tid] = out[r.tid] || []).push({ email: r.email, name: r.name || r.email.split('@')[0], picture: r.picture || '', color: r.color || '', at: r.at, replied: r.replied || 0 });
  return out;
}
async function markSeen(DB, tid, email, replied) {
  if (!email || !ID.test(tid)) return;
  await seenTable(DB);
  mineCache.delete(email);
  const t = Date.now();
  await DB.prepare(`INSERT INTO mail_seen (thread_id, email, at, replied) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, email) DO UPDATE SET at = excluded.at${replied ? ', replied = excluded.replied' : ''}`).bind(tid, email, t, replied ? t : 0).run();
}

// «leído» de cada persona (como en Demo Submission): desde MAIL_MINE_SINCE, un correo que otro del team ya abrió
// sigue sin leer para ti hasta que lo abras tú. Gmail solo tiene un «leído» para todos; esto suma a los contadores
// los que Gmail ya da por leídos y tú aún no has abierto (el panel los pinta en negrita con la misma regla).
export const MAIL_MINE_SINCE = Date.UTC(2026, 11, 3);
const mineCache = new Map();
async function mineExtra(env, email) {
  if (!email) return { inbox: 0, primary: 0 };
  const c = mineCache.get(email);
  if (c && c.at > Date.now() - 30e3) return c.v;
  const after = ' after:' + Math.floor(MAIL_MINE_SINCE / 1000);
  const [all, prim] = await Promise.all(['in:inbox -is:unread', 'in:inbox category:primary -is:unread'].map(q =>
    gmail(env, '/threads?maxResults=500&q=' + encodeURIComponent(q + after)).then(j => (j.threads || []).map(t => t.id)).catch(() => [])));
  await seenTable(env.DB);
  const ids = [...new Set([...all, ...prim])];
  const seen = ids.length ? new Set((await env.DB.prepare('SELECT thread_id FROM mail_seen WHERE email = ? AND thread_id IN (SELECT value FROM json_each(?))').bind(email, JSON.stringify(ids)).all()).results.map(r => r.thread_id)) : new Set();
  const v = { inbox: all.filter(id => !seen.has(id)).length, primary: prim.filter(id => !seen.has(id)).length };
  mineCache.set(email, { at: Date.now(), v });
  if (mineCache.size > 50) mineCache.delete(mineCache.keys().next().value);
  return v;
}

// correos nuevos (aviso en directo): los últimos sin leer de Primary. Una pregunta barata (historyId) y, solo si cambió, la lista
let newCache = null;
async function newMail(env) {
  if (newCache && newCache.at > Date.now() - 20e3) return newCache.v;
  const prof = await gmail(env, '/profile');
  if (newCache && newCache.h === prof.historyId) { newCache.at = Date.now(); return newCache.v; }
  const j = await gmail(env, '/threads?maxResults=5&labelIds=INBOX&labelIds=CATEGORY_PERSONAL&labelIds=UNREAD');
  const got = await gmailBatch(env, (j.threads || []).map(t => `/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`));
  const v = { threads: got.filter(Boolean).map(t => {
    const ms = t.messages || [], last = ms[ms.length - 1] || {}, other = [...ms].reverse().find(x => !(x.labelIds || []).includes('SENT')) || last;
    return { id: t.id, k: t.id + '.' + (last.id || ''), from: hdr(other, 'from'), subject: hdr(ms[0] || {}, 'subject'), at: Number(last.internalDate) || 0, mine: (last.labelIds || []).includes('SENT') };
  }) };
  newCache = { at: Date.now(), h: prof.historyId, v };
  return v;
}

export async function mailApi(req, env, s, url, audit) {
  if (s.sync || !(s.owner || s.mail)) throw new MailError(403, 'You have no access to Mail. Ask an owner.');
  const p = url.pathname, m = req.method, peek = url.searchParams.get('peek') === '1';   // peek: «Test» (no marca como leído)
  if (p === '/api/mail/info' && m === 'GET') {
    const [who, f, x] = await Promise.all([senders(env), folders(env, url.searchParams.get('fresh') === '1'), peek ? { inbox: 0, primary: 0 } : mineExtra(env, s.email)]);
    const counts = { ...f.counts, inbox: f.counts.inbox + x.inbox, primary: f.counts.primary == null ? null : f.counts.primary + x.primary };
    return { me: who.me, from: who.from, contact: who.contact, name: who.name, signature: who.signature, unread: counts.inbox, counts, labels: f.labels, mine_since: MAIL_MINE_SINCE };
  }
  if (p === '/api/mail/new' && m === 'GET') return newMail(env);
  if (p.startsWith('/api/mail/labels')) { const r = await labelsApi(env, req, p, m, audit); if (r) return r; }
  // prueba del filtro de entrada (solo owners): qué decidiría con correos que ya están en el Gmail (no mueve nada)
  if (p === '/api/mail/sorttest' && m === 'POST') {
    if (!s.owner) throw new MailError(403, 'Only owners.');
    const b = await req.json().catch(() => ({}));
    const out = [];
    for (const id of (Array.isArray(b.ids) ? b.ids : []).map(String).filter(x => ID.test(x)).slice(0, 25)) {
      try {
        const t = await gmail(env, `/threads/${id}?format=minimal`);
        const msg = (t.messages || []).find(x => !(x.labelIds || []).includes('SENT')) || (t.messages || [])[0];
        const raw = await gmail(env, `/messages/${msg.id}?format=raw`);
        const b64 = raw.raw.slice(0, 340000).replace(/-/g, '+').replace(/_/g, '/'), bytes = Uint8Array.from(atob(b64.slice(0, b64.length - (b64.length % 4))), c => c.charCodeAt(0));
        const mm = readMail(bytes), d = await sortMail(env, mm);
        out.push({ id, from: mm.from, subject: mm.subject, text: mm.text.slice(0, 120), verdict: d.v, why: d.why });
      } catch (e) { out.push({ id, error: e.message }); }
    }
    return { results: out };
  }
  // rellenar las palabras de búsqueda con el correo que ya hay (solo owners; de 20 en 20 conversaciones, despacio para no gastar el cupo de Gmail)
  if (p === '/api/mail/wordsfill' && m === 'POST') {
    if (!s.owner) throw new MailError(403, 'Only owners.');
    const b = await req.json().catch(() => ({})), page = String(b.page || '').replace(/[^\w-]/g, '').slice(0, 80);
    const n = Math.max(5, Math.min(50, Number(b.n) || 20)), j = await gmail(env, `/threads?maxResults=${n}&q=${encodeURIComponent('-in:trash -in:spam')}${page ? '&pageToken=' + page : ''}`);
    const got = await gmailBatch(env, (j.threads || []).map(t => `/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject`));
    await saveWords(env, got.filter(Boolean).flatMap(threadTexts));
    return { done: (j.threads || []).length, next: j.nextPageToken || '' };
  }
  if (p === '/api/mail/threads' && m === 'GET') {
    const boxId = String(url.searchParams.get('box') || 'inbox');
    const userQ = String(url.searchParams.get('q') || '').trim().slice(0, 200);
    // al buscar se busca en todo el correo (como Gmail: enviados, etiquetas, archivados…), menos en Spam / Papelera
    const box = userQ && boxId !== 'spam' && boxId !== 'trash' ? BOXES.all : BOXES[boxId] || (/^L:[\w-]+$/.test(boxId) ? { labels: [boxId.slice(2)] } : BOXES.inbox);
    const cat = !userQ && boxId === 'inbox' && CATS[url.searchParams.get('cat')] ? CATS[url.searchParams.get('cat')] : '';
    const q = [box.q || '', userQ ? await widenQuery(env, userQ) : ''].filter(Boolean).join(' ');
    const page = String(url.searchParams.get('page') || '').replace(/[^\w-]/g, '').slice(0, 80);
    const n = Math.max(5, Math.min(25, Number(url.searchParams.get('n')) || 12));
    const qs = [`maxResults=${n}`, ...(box.labels || []).concat(cat ? [cat] : []).map(l => 'labelIds=' + encodeURIComponent(l)), q ? 'q=' + encodeURIComponent(q) : '', page ? 'pageToken=' + page : '', box.st ? 'includeSpamTrash=true' : ''].filter(Boolean).join('&');
    const sentBox = boxId === 'sent' || boxId === 'drafts', sk = sentBox ? 's' : 'r';
    const known = new Set(String(url.searchParams.get('known') || '').split(',').filter(x => /^[\w-]{6,40}\.\d{1,24}\.[sr]$/.test(x)).slice(0, 400));
    const j = await gmail(env, `/threads?${qs}`);
    const list = j.threads || [], key = t => `${t.id}.${t.historyId}.${sk}`;
    const need = list.filter(t => !known.has(key(t)));
    const all = await gmailBatch(env, [...need.map(t => `/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`), '/labels/INBOX']);
    const lab = all.pop(), got = Object.fromEntries(all.filter(Boolean).map(t => [t.id, t]));
    await saveWords(env, all.filter(Boolean).flatMap(threadTexts)).catch(() => {});
    const row = (t, k) => {
      const msgs = t.messages || [], first = msgs[0] || {}, last = msgs[msgs.length - 1] || {};
      const other = [...msgs].reverse().find(x => !(x.labelIds || []).some(l => l === 'SENT' || l === 'DRAFT')) || last;
      const labs = [...new Set(msgs.flatMap(x => x.labelIds || []))];
      return { id: t.id, k, subject: hdr(first, 'subject'), from: hdr(sentBox ? last : other, sentBox ? 'to' : 'from'), at: Number(last.internalDate) || 0, in_at: Number(other.internalDate) || 0, snippet: last.snippet || '', count: msgs.length,
        unread: labs.includes('UNREAD'), starred: labs.includes('STARRED'), important: labs.includes('IMPORTANT'), draft: labs.includes('DRAFT'), labels: labs.filter(l => /^Label_/.test(l)),
        files: msgs.some(x => /mixed/i.test(x.payload?.mimeType || '')) };
    };
    // en orden; los que el panel ya tiene van solo con su clave
    const threads = list.map(t => known.has(key(t)) ? { id: t.id, k: key(t), same: 1 } : got[t.id] ? row(got[t.id], key(t)) : null).filter(Boolean);
    const [seen, x] = await Promise.all([seenMap(env.DB, list.map(t => t.id)).catch(() => ({})), peek ? { inbox: 0 } : mineExtra(env, s.email)]);
    return { threads, seen, next: j.nextPageToken || '', total: j.resultSizeEstimate || 0, unread: lab ? (lab.threadsUnread || 0) + x.inbox : null };
  }
  let mt = p.match(/^\/api\/mail\/thread\/([\w-]{6,40})$/);
  if (mt && m === 'GET') {
    const t = await gmail(env, `/threads/${mt[1]}?format=full`);
    // marcar como leído va a la vez que la búsqueda de respuestas separadas (antes iban una detrás de otra)
    const markRead = !peek && (t.messages || []).some(x => (x.labelIds || []).includes('UNREAD')) ? post(env, `/threads/${mt[1]}/modify`, { removeLabelIds: ['UNREAD'] }).catch(() => {}) : null;
    // la respuesta a un correo enviado como contact@ a veces llega como otra conversación (el servidor de envío cambia el Message-ID):
    // se juntan aquí las de la misma persona con el mismo asunto (sin «Re:»/«Fwd:»)
    const extra = await related(env, t).catch(() => []);
    await Promise.all([markRead, ...extra.filter(o => !peek && (o.messages || []).some(x => (x.labelIds || []).includes('UNREAD'))).map(o => post(env, `/threads/${o.id}/modify`, { removeLabelIds: ['UNREAD'] }).catch(() => {}))]);
    if (extra.length) t.messages = [...(t.messages || []), ...extra.flatMap(o => o.messages || [])].filter((x, i, a) => a.findIndex(y => y.id === x.id) === i).sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
    return { id: t.id, also: extra.map(o => o.id), messages: (t.messages || []).map(x => ({ id: x.id, labels: x.labelIds || [], at: Number(x.internalDate) || 0, payload: x.payload })) };
  }
  // una acción sobre uno o varios correos: archivar, papelera, restaurar, spam, leído, estrella, mover a una etiqueta…
  mt = p.match(/^\/api\/mail\/thread\/([\w-]{6,40})\/(\w+)$/);
  // abierto en el panel: queda quién lo ha visto (en «Test» no)
  if (mt && m === 'POST' && mt[2] === 'seen') { if (!peek) await markSeen(env.DB, mt[1], s.email, false); return { seen_by: (await seenMap(env.DB, [mt[1]]))[mt[1]] || [] }; }
  if ((mt && m === 'POST') || (p === '/api/mail/bulk' && m === 'POST')) {
    const b = mt ? { ids: [mt[1]], act: mt[2] } : await req.json().catch(() => ({}));
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(x => ID.test(x)).slice(0, 40), act = String(b.act || '');
    if (!ids.length) throw new MailError(400, 'Choose at least one email.');
    let one;
    if (act === 'trash' || act === 'untrash') one = id => ({ p: `/threads/${id}/${act}` });
    else if (act === 'move' || act === 'label' || act === 'unlabel') {
      const label = String(b.label || '');
      if (!ID.test(label)) throw new MailError(400, 'Choose a label.');
      const from = ID.test(String(b.from || '')) && b.from !== label ? [String(b.from)] : [];
      const body = act === 'unlabel' ? { removeLabelIds: [label] } : act === 'label' ? { addLabelIds: [label] } : label === 'INBOX' ? { addLabelIds: ['INBOX'], ...(from.length ? { removeLabelIds: from } : {}) } : { addLabelIds: [label], removeLabelIds: ['INBOX', ...from] };
      one = id => ({ p: `/threads/${id}/modify`, b: body });
    } else if (ACTS[act]) one = id => ({ p: `/threads/${id}/modify`, b: ACTS[act] });
    else throw new MailError(400, 'Unknown action.');
    // todas en una sola petición a Google
    const res = ids.length === 1 ? [await (async () => { const x = one(ids[0]); return post(env, x.p, x.b).then(() => true, e => { if (e.status === 429) throw e; return false; }); })()]
      : (await gmailBatch(env, ids.map(one))).map(x => x != null);
    const ok = res.filter(Boolean).length;
    if (ACT_LOG[act]) await audit(`${ACT_LOG[act]} ${ok} email${ok === 1 ? '' : 's'} in Mail`);
    if (!ok) throw new MailError(502, 'Gmail did not accept the change. Try again.');
    // leído / no leído también para ti (tu «leído» propio)
    if (!peek && act === 'read') await Promise.all(ids.map(id => markSeen(env.DB, id, s.email, false)));
    if (!peek && act === 'unread') { await seenTable(env.DB); mineCache.delete(s.email); await env.DB.prepare('DELETE FROM mail_seen WHERE email = ? AND thread_id IN (SELECT value FROM json_each(?))').bind(s.email, JSON.stringify(ids)).run(); }
    return { ok: true, done: ok };
  }
  mt = p.match(/^\/api\/mail\/attachment\/([\w-]{6,40})\/([\w-]{6,40})\/([\w-]{6,1200})$/);
  if (mt && m === 'GET') {
    const a = await gmail(env, `/messages/${mt[2]}/attachments/${mt[3]}`);
    return new Response(JSON.stringify({ data: a.data || '' }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
  // plantillas (las de Gmail no se pueden leer desde fuera: se guardan aquí; se pueden importar desde los borradores de Gmail)
  if (p === '/api/mail/templates' && m === 'GET') return { templates: await templates(env) };
  if (p === '/api/mail/templates' && (m === 'POST' || m === 'DELETE')) {
    let list = await templates(env);
    if (m === 'DELETE') list = list.filter(t => t.id !== url.searchParams.get('id'));
    else {
      const b = await req.json().catch(() => ({}));
      const name = String(b.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80), html = String(b.html || '').slice(0, 60000);
      if (!name) throw new MailError(400, 'Give the template a name.');
      const old = list.find(t => t.id === b.id || t.name.toLowerCase() === name.toLowerCase());
      const t = { id: old?.id || crypto.randomUUID().slice(0, 12), name, subject: String(b.subject || '').slice(0, 200), html };
      list = old ? list.map(x => x === old ? t : x) : [...list, t];
      if (JSON.stringify(list).length > 400000) throw new MailError(413, 'Too many templates (or too long). Delete some first.');
    }
    await env.DB.prepare("INSERT INTO panel_settings (key, value) VALUES ('mail_templates', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(list)).run();
    await audit(m === 'DELETE' ? 'Deleted a Mail template' : 'Saved a Mail template');
    return { templates: list };
  }
  // borradores de Gmail (para importar plantillas)
  if (p === '/api/mail/drafts' && m === 'GET') {
    const j = await gmail(env, '/drafts?maxResults=25');
    const got = await gmailBatch(env, (j.drafts || []).map(d => `/drafts/${d.id}?format=full`));
    return { drafts: got.filter(Boolean).map(d => ({ id: d.id, subject: hdr(d.message || {}, 'subject'), to: hdr(d.message || {}, 'to'), snippet: d.message?.snippet || '', payload: d.message?.payload })) };
  }
  if (p === '/api/mail/draft-delete' && m === 'POST') {
    const msg = String((await req.json().catch(() => ({}))).msg || '');
    if (!ID.test(msg)) throw new MailError(400, 'No draft.');
    const j = await gmail(env, '/drafts?maxResults=100');
    const d = (j.drafts || []).find(x => x.message?.id === msg);
    if (d) await gmail(env, `/drafts/${d.id}`, { method: 'DELETE' }).catch(() => {});
    return { ok: true };
  }
  if (p === '/api/mail/send' && m === 'POST') {
    // el navegador manda el correo ya montado (RFC 822); aquí solo se miran las cabeceras
    const raw = await req.text();
    if (raw.length > 18e6) throw new MailError(413, 'Too big: attachments can be up to 12 MB in total.');
    const end = raw.search(/\r?\n\r?\n/), head = raw.slice(0, end < 0 ? 20000 : Math.min(end, 20000));
    // ([ \t]*: con \s* una cabecera vacía se comía la línea siguiente y el historial ponía «Date: …» como asunto)
    const get = n => (head.match(new RegExp(`^${n}:[ \\t]*((?:.*)(?:\\r?\\n[ \\t].*)*)`, 'im')) || [])[1]?.replace(/\r?\n[ \t]/g, ' ').trim() || '';
    const who = await senders(env);
    const from = (get('From').match(/<([^>]+)>/) || [, get('From')])[1].trim().toLowerCase();
    if (!who.from || from !== who.from.toLowerCase()) throw new MailError(400, 'The sender is not valid.');
    if (!get('To') && !get('Cc') && !get('Bcc')) throw new MailError(400, 'Add who it goes to.');
    // sin asunto, el servidor que envía como contact@ (Resend) lo devuelve: «550 Missing subject field»
    if (!get('Subject')) throw new MailError(400, 'Add a subject: emails without one are bounced and never arrive.');
    const thread = String(url.searchParams.get('thread') || '').replace(/[^\w-]/g, '').slice(0, 40);
    const b = 'hz' + crypto.randomUUID().replace(/-/g, '');
    const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(thread ? { threadId: thread } : {})}\r\n--${b}\r\nContent-Type: message/rfc822\r\n\r\n${raw}\r\n--${b}--`;
    const r = await gmail(env, 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body }, true, false);   // (sin reintento: nunca dos envíos)
    if (thread) await markSeen(env.DB, thread, s.email, true).catch(() => {});
    await audit(`Sent an email${thread ? ' (reply)' : ''} to ${decodeWord(get('To')).slice(0, 120)}: ${decodeWord(get('Subject')).slice(0, 120)}`);
    return { ok: true, id: r.id, threadId: r.threadId };
  }
  throw new MailError(404, 'Not found.');
}
// =?UTF-8?B?…?= → texto (solo para el historial)
function decodeWord(s) {
  return String(s).replace(/=\?utf-8\?b\?([^?]+)\?=/gi, (_, x) => { try { return new TextDecoder().decode(Uint8Array.from(atob(x), c => c.charCodeAt(0))); } catch { return x; } });
}
