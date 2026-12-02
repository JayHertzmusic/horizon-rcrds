/* Release emails (panel → Calendar): correos automáticos a los artistas de cada release del calendario.
   - Content: el día en que faltan 14 días (a cualquier hora; si ya faltan 13, no sale).
   - Pre-save: en cuanto el bot publica el pre-save en Discord (/announce presave → /api/hooks/discord-presave).
   - Release day: el día del release, en cuanto el release está en la web con su enlace (el de la descripción de SoundCloud);
     si a las 20:00 (España) aún no está, con el enlace del pre-save.
   A quién: los artistas del release según su Release Form (mismo track y artista). Si no se encuentra, en el panel se elige
   a mano (desplegable) y no se envía nada hasta entonces. Un solo correo con todos los artistas en el «Para».
   Cada correo se apunta ANTES de enviarse (release_mails): nunca sale dos veces. Si Resend falla, se reintenta (máx. 5). */
import { sendHtml } from './contract-mail.js';

export const RELMAIL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS release_mails (cal_id TEXT NOT NULL, kind TEXT NOT NULL, date TEXT, status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, at INTEGER, sent_to TEXT, subject TEXT, error TEXT, PRIMARY KEY (cal_id, kind))`,
  `CREATE TABLE IF NOT EXISTS release_mail_picks (cal_id TEXT PRIMARY KEY, resp_ids TEXT NOT NULL, by_email TEXT, at INTEGER)`,
];
export class RelMailError extends Error { constructor(status, message) { super(message); this.status = status; } }

const KINDS = ['content', 'presave', 'day'];
const LATE = 20, MAX_TRIES = 5, CONTENT_DAYS = 14, AHEAD = 45;
const FROM = 'contact@horizonrcrds.com';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const norm = v => String(v || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const names = s => String(s || '').split(/\s*(?:,|&|\/|\+|\band\b|\bx\b|\bfeat\b\.?|\bft\b\.?|\bwith\b)\s*/i).map(norm).filter(Boolean);
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;

// fecha y hora de España (los días que faltan se cuentan así)
export function madrid(t = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
const dayDiff = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

async function getCfg(DB) {
  const v = parse((await DB.prepare("SELECT value FROM panel_settings WHERE key = 'relmail'").first())?.value) || {};
  return { on: !!v.on, since: Number(v.since) || 0 };
}
// releases a los que no se les mandan los correos (los apagas uno a uno en el Calendar)
async function getOff(DB) {
  const v = parse((await DB.prepare("SELECT value FROM panel_settings WHERE key = 'relmail_off'").first())?.value);
  return new Set(Array.isArray(v) ? v.map(String) : []);
}

/* ---------- textos (los aprobados) ---------- */
const SIGN = '<b style="color:#111111;font-style:italic;text-decoration:underline;text-underline-offset:3px">HORIZON RCRDS</b>';
// «Hey A,» · «Hey A & B,» · «Hey A, B & C,» (tal cual se escriben en el calendario)
function hello(artist) {
  const p = String(artist || '').split(/\s*(?:,|&)\s*/).map(x => x.trim()).filter(Boolean);
  return p.length > 1 ? `${p.slice(0, -1).join(', ')} & ${p[p.length - 1]}` : p[0] || 'there';
}
function whenTxt(n) {
  if (n === 1) return 'TOMORROW';
  if (n >= 2 && n <= 6) return `IN ${n} DAYS`;
  if (n === 7) return 'IN ONE WEEK';
  if (n >= 8 && n <= 13) return 'NEXT WEEK';
  if (n === 14) return 'IN TWO WEEKS';
  return `IN ${n} DAYS`;
}
const FONT = 'Helvetica,Arial,sans-serif', SITE = 'https://horizonrcrds.com';
// cada párrafo en su propia fila (la traducción de Gmail no lo saca de la tarjeta); nada fuera de la tarjeta
function layout(title, paras, button) {
  const C = 'align="center" style="text-align:center;';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#ffffff">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#ffffff"><tr><td align="center" style="text-align:center;padding:36px 12px 28px">
<table role="presentation" align="center" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;margin:0 auto;font-family:${FONT};color:#111111;text-align:left">
<tr><td ${C}padding:0"><a href="${SITE}" style="text-decoration:none"><img src="${SITE}/assets/favicon_icon.png" width="52" height="52" alt="HORIZON RCRDS" style="display:block;margin:0 auto;border:0;width:52px;height:52px;border-radius:12px"></a></td></tr>
<tr><td ${C}padding:14px 0 24px 6px;font-family:${FONT};font-size:13px;font-weight:400;letter-spacing:6px;color:#111111">HORIZON RCRDS</td></tr>
<tr><td style="background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;padding:32px 30px 30px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%">
  <tr><td style="font-family:${FONT};font-size:22px;line-height:1.3;font-weight:700;color:#111111">${title}</td></tr>
  ${paras.map(p => `<tr><td style="padding-top:16px;font-family:${FONT};font-size:15px;line-height:1.65;color:#374151">${p}</td></tr>`).join('')}
  ${button ? `<tr><td style="padding-top:26px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:#050505;border-radius:4px"><a href="${esc(button.href)}" style="display:inline-block;padding:15px 32px;font-family:${FONT};font-size:13px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#ffffff;text-decoration:none">${esc(button.label)}</a></td></tr></table></td></tr>` : ''}
  </table>
</td></tr>
</table></td></tr></table></body></html>`;
}
export function renderMail(kind, it, link, left) {
  const T = esc(String(it.title || '').toUpperCase()), t = esc(it.title), hey = `Hey ${esc(hello(it.artist))},`;
  if (kind === 'content') return { subject: `“${it.title.toUpperCase()}” SOCIAL MEDIA CONTENT`, html: layout(`“${T}” RELEASES IN TWO WEEKS`, [hey,
    'If you create any content around the release, invite @horizon_rcrds as a collaborator on Instagram. If we think it works for our audience, we will accept the invite.',
    'Some ideas that work well:<br>• A breakdown of how you made the track<br>• A performance or DJ video playing it<br>• A short clip with the cover art and the drop',
    'Looking forward to the release.', SIGN]) };
  if (kind === 'presave') { const w = whenTxt(left); return { subject: `“${it.title.toUpperCase()}” RELEASES ${w}!`, html: layout(`“${T}” RELEASES ${w}!`, [hey,
    'We are super excited for it. The pre-save is live, share it with your fans so the track lands in their library on release day.',
    'Let us know if you have any questions.', SIGN], { href: link, label: 'Pre-save' }) }; }
  return { subject: `HAPPY RELEASE DAY! “${it.title.toUpperCase()}” IS OUT NOW`, html: layout('HAPPY RELEASE DAY!', [hey,
    `<b style="color:#111111">“${t}”</b> is finally out. Congratulations! It’s been great working with you and we’re really happy to have you on the label. Thanks for trusting us with your music.`,
    'Our doors are always open for you. Hope to work together again soon!', SIGN], { href: link, label: 'Listen now' }) };
}

// Release Form de una demo aceptada: un correo por artista, con SU enlace personal (others = los demás artistas del release)
export function renderReleaseFormMail(name, track, link, others = []) {
  const T = esc(String(track || '').toUpperCase());
  return { subject: `“${String(track || '').toUpperCase()}” RELEASE FORM`, html: layout(`“${T}” RELEASE FORM`, [`Hey ${esc(name)},`,
    'To get everything ready for the release, please fill in the Release Form with your details.',
    `This link is personal: it only works for you, once, and for 30 days.${others.length ? ` ${esc(hello(others.join(' & ')))} will get their own link.` : ''}`,
    'Let us know if you have any questions.', SIGN], { href: link, label: 'Fill in the form' }) };
}

/* ---------- datos: Release Forms, pre-saves, releases de la web ---------- */
async function formResponses(DB) {
  const f = await DB.prepare("SELECT id, fields FROM forms WHERE id = 'f_releaseform' OR slug = 'release-form' ORDER BY id = 'f_releaseform' DESC LIMIT 1").first();
  const fields = parse(f?.fields) || [];
  const by = (...res) => { for (const re of res) { const x = fields.find(q => q.type !== 'section' && re.test(q.label || '')); if (x) return x.id; } return null; };
  const em = fields.find(q => q.type === 'email')?.id, ar = by(/^\s*artist name/i, /artist/i), tr = by(/track title/i, /title/i);
  if (!em || !ar || !tr || ![em, ar, tr].every(x => /^[\w-]+$/.test(x))) return [];
  return (await DB.prepare(`SELECT id, at, json_extract(data, '$.${ar}') AS artist, json_extract(data, '$.${tr}') AS track, json_extract(data, '$.${em}') AS email FROM form_responses WHERE form_id = ? ORDER BY id DESC LIMIT 600`).bind(f.id).all()).results;
}
// respuestas del Release Form de este release: mismo track (también «ARTISTA - TRACK») y uno de sus artistas
export function matchResponses(it, resps) {
  const T = norm(it.title), A = norm(it.artist), ns = names(it.artist);
  if (!T) return [];
  return resps.filter(r => {
    const t = norm(r.track);
    if (!t) return false;
    const titleOk = t === T || t === A + T || ns.some(n => t === n + T) || (t.endsWith(T) && ns.some(n => t.startsWith(n)));
    return titleOk && (names(r.artist).some(n => ns.includes(n)) || ns.some(n => t.startsWith(n)));
  });
}
/* Lo que pone #horizon-calendar manda: si un artista del release no sale en ningún Release Form con ese título
   (lo cambiaron después, p. ej. «Follow You» → «Follow Me»), se usa su Release Form más reciente, solo para el email.
   Primero uno que mandó él (su nombre va primero); si no, cualquiera en el que salga. resps ya viene del más nuevo al más viejo. */
export function byArtist(it, resps, found) {
  const have = new Set(found.flatMap(r => names(r.artist)));
  const out = [];
  for (const n of names(it.artist)) {
    if (have.has(n)) continue;
    const ok = r => String(r.email || '').trim() && !found.includes(r) && !out.includes(r);
    const r = resps.find(r => ok(r) && names(r.artist)[0] === n) || resps.find(r => ok(r) && names(r.artist).includes(n));
    if (r) out.push(r);
  }
  return out;
}
function recipients(it, resps, picks) {
  const pick = picks.get(it.id);
  const found = pick ? [] : matchResponses(it, resps);
  const extra = pick ? [] : byArtist(it, resps, found);
  const list = pick ? resps.filter(r => pick.includes(r.id)) : found.concat(extra);
  const seen = new Set(), to = [], covered = new Set();
  for (const r of list) {
    // a veces ponen varios emails en la misma casilla («a@x.com , b@y.com»): se usan todos
    const es = String(r.email || '').toLowerCase().split(/[\s,;]+/).filter(e => EMAIL.test(e));
    if (!es.length) continue;
    names(r.artist).forEach(n => covered.add(n));
    // how: 'title' = su Release Form de este track · 'artist' = su Release Form más reciente (otro título) · 'picked' = elegido a mano
    for (const e of es) if (!seen.has(e)) { seen.add(e); to.push({ email: e, name: String(r.artist || '').trim(), resp: r.id, track: String(r.track || '').trim(), how: pick ? 'picked' : extra.includes(r) ? 'artist' : 'title' }); }
  }
  // en el orden de #horizon-calendar (el artista 1 primero), no en el de los Release Forms
  const order = names(it.artist), pos = t => { const i = names(t.name).map(n => order.indexOf(n)).filter(i => i >= 0); return i.length ? Math.min(...i) : 99; };
  to.sort((a, b) => pos(a) - pos(b));
  // artistas del calendario sin ningún email (se avisa en el panel)
  const missing = String(it.artist || '').split(/\s*(?:,|&|\/|\+|\band\b|\bx\b|\bfeat\b\.?|\bft\b\.?|\bwith\b)\s*/i).map(s => s.trim()).filter(s => norm(s) && !covered.has(norm(s)));
  return { to, picked: !!pick, missing };
}
async function getPicks(DB) {
  const m = new Map();
  for (const r of (await DB.prepare('SELECT cal_id, resp_ids FROM release_mail_picks').all()).results) m.set(r.cal_id, (parse(r.resp_ids) || []).map(Number));
  return m;
}
async function allPresaves(DB) { return (await DB.prepare('SELECT id, artist, title, link, at FROM presaves ORDER BY at DESC').all()).results; }
function presaveFor(it, ps) {
  const T = norm(it.title), ns = names(it.artist), A = norm(it.artist);
  return ps.find(p => norm(p.title) === T && /^https:\/\//i.test(p.link || '') && (!p.artist || !it.artist || names(p.artist).some(n => ns.includes(n)) || A.includes(norm(p.artist)) || norm(p.artist).includes(A))) || null;
}
async function siteReleases(DB) {
  const j = parse((await DB.prepare("SELECT json FROM site_data WHERE name = 'releases'").first())?.json);
  return Array.isArray(j) ? j : Array.isArray(j?.releases) ? j.releases : [];
}
const normCat = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^([A-Z]+)0*(\d)/, '$1$2');
function releaseLink(it, rels) {
  const T = norm(it.title), ns = names(it.artist);
  const r = rels.find(x => norm(x.title) === T && (!it.artist || names(x.artist).some(n => ns.includes(n))))
    || rels.find(x => it.cat && x.catalog && normCat(x.catalog) === normCat(it.cat) && norm(x.title) === T);
  return /^https:\/\//i.test(r?.stream_link || '') ? r.stream_link : '';
}

/* ---------- envío ---------- */
async function sendOne(env, it, kind, to, link, left) {
  const DB = env.DB, m = renderMail(kind, it, link, left), t = Date.now();
  // se apunta antes de enviar: si otra revisión llega a la vez, solo una lo consigue (y nunca se repite uno enviado)
  const claim = await DB.prepare(`INSERT INTO release_mails (cal_id, kind, date, status, tries, at, subject) VALUES (?, ?, ?, 'sending', 1, ?, ?)
    ON CONFLICT(cal_id, kind) DO UPDATE SET status = 'sending', tries = release_mails.tries + 1, at = excluded.at, date = excluded.date, subject = excluded.subject
    WHERE release_mails.status = 'failed' AND release_mails.tries < ${MAX_TRIES}`).bind(it.id, kind, it.date, t, m.subject).run();
  if (!claim.meta?.changes) return false;
  try {
    await sendHtml(env, { to: to.map(x => x.email), from: env.RELEASE_FROM || FROM, subject: m.subject, html: m.html });
    await DB.batch([
      DB.prepare("UPDATE release_mails SET status = 'sent', at = ?, sent_to = ?, error = NULL WHERE cal_id = ? AND kind = ?").bind(Date.now(), JSON.stringify(to.map(x => x.email)), it.id, kind),
      DB.prepare('INSERT INTO panel_audit (at, email, name, action, detail) VALUES (?, ?, ?, ?, ?)').bind(Date.now(), '', 'Release emails', `Sent ${m.subject} to ${to.map(x => x.name || x.email).join(', ')}`.slice(0, 300), ''),
    ]);
    return true;
  } catch (e) {
    await DB.prepare("UPDATE release_mails SET status = 'failed', error = ? WHERE cal_id = ? AND kind = ?").bind(String(e.message || e).slice(0, 300), it.id, kind).run();
    console.error('release mail', it.id, kind, e.message);
    return false;
  }
}

/* Revisión: cada 30 min (cron) y en cuanto llega un pre-save del bot o se elige un Release Form en el panel.
   Primero solo con fechas (barato); los Release Forms y los releases de la web solo se leen si algo toca. */
export async function runReleaseMails(env) {
  const DB = env.DB, cfg = await getCfg(DB);
  if (!cfg.on) return { off: true };
  const now = madrid();
  const off = await getOff(DB);
  const items = (await DB.prepare("SELECT id, date, artist, title, cat FROM calendar WHERE kind = 'release' AND date >= ? AND date <= ? ORDER BY date").bind(now.date, addDays(now.date, AHEAD)).all()).results.filter(x => !off.has(String(x.id)));
  if (!items.length) return { sent: 0 };
  const recs = new Map((await DB.prepare(`SELECT cal_id, kind, status, tries FROM release_mails WHERE cal_id IN (${items.map(() => '?').join(',')})`).bind(...items.map(x => x.id)).all()).results.map(r => [r.cal_id + '|' + r.kind, r]));
  const open = (it, k) => { const r = recs.get(it.id + '|' + k); return !r || (r.status === 'failed' && r.tries < MAX_TRIES); };
  let todo = [];
  for (const it of items) {
    const left = dayDiff(now.date, it.date);
    if (left === CONTENT_DAYS && open(it, 'content')) todo.push({ it, kind: 'content', left });
    if (left >= 1 && open(it, 'presave')) todo.push({ it, kind: 'presave', left });
    if (left === 0 && open(it, 'day')) todo.push({ it, kind: 'day', left });
  }
  if (!todo.length) return { sent: 0 };
  const ps = todo.some(x => x.kind !== 'content') ? await allPresaves(DB) : [];
  // pre-save: solo los publicados desde que se activaron los correos
  todo = todo.filter(x => { if (x.kind !== 'presave') return true; const p = presaveFor(x.it, ps); x.link = p && p.at >= cfg.since ? p.link : ''; return !!x.link; });
  const rels = todo.some(x => x.kind === 'day') ? await siteReleases(DB) : [];
  todo = todo.filter(x => { if (x.kind !== 'day') return true; x.link = releaseLink(x.it, rels) || (now.hour >= LATE ? presaveFor(x.it, ps)?.link || '' : ''); return !!x.link; });
  if (!todo.length) return { sent: 0 };
  const resps = await formResponses(DB), picks = await getPicks(DB);
  let sent = 0;
  for (const x of todo) {
    const { to } = recipients(x.it, resps, picks);
    if (!to.length) continue;   // sin emails: espera (el panel lo marca en rojo para elegir su Release Form)
    if (await sendOne(env, x.it, x.kind, to, x.link || '', x.left)) sent++;
  }
  return { sent };
}

/* ---------- panel: /api/calendar/mails ---------- */
function stateOf(kind, it, left, rec, ctx) {
  if (rec?.status === 'sent') return { s: 'sent', at: rec.at };
  if (rec?.status === 'sending') return { s: 'sending', at: rec.at };
  if (rec?.status === 'failed') return { s: rec.tries >= MAX_TRIES ? 'failed' : 'retry', error: rec.error || '' };
  const noTo = !ctx.to.length;
  if (kind === 'content') {
    if (left > CONTENT_DAYS) return { s: 'scheduled', on: addDays(it.date, -CONTENT_DAYS) };
    if (left === CONTENT_DAYS) return { s: noTo ? 'blocked' : 'due' };
    return { s: 'skip' };
  }
  if (kind === 'presave') {
    if (left < 1) return { s: 'none' };
    if (!ctx.presave) return { s: 'wait' };
    return { s: noTo ? 'blocked' : 'due' };
  }
  if (left > 0) return { s: 'scheduled', on: it.date };
  if (left < 0) return { s: 'none' };
  if (!ctx.link) return { s: 'wait' };
  return { s: noTo ? 'blocked' : 'due' };
}
export async function releaseMailsApi(req, env, s, can, audit) {
  const DB = env.DB, m = req.method;
  /* quien ve el calendario de releases ve los puntitos (sin los emails); solo los owners cambian algo */
  if (s.sync || !can('view') || (!s.owner && s.perms?.calendar?.mixtapes)) throw new RelMailError(403, 'Your role can’t see the release emails.');
  if (m !== 'GET' && !s.owner) throw new RelMailError(403, 'Only owners can change the release emails.');
  if (m === 'GET') {
    const cfg = await getCfg(DB), now = madrid();
    // el panel enseña los 3 correos de todos los releases que vienen (aunque falten meses), no solo los de los próximos 45 días
    const items = (await DB.prepare("SELECT id, date, artist, title, cat FROM calendar WHERE kind = 'release' AND date >= ? ORDER BY date").bind(addDays(now.date, -7)).all()).results;
    const recs = items.length ? (await DB.prepare(`SELECT cal_id, kind, status, tries, at, error, sent_to FROM release_mails WHERE cal_id IN (${items.map(() => '?').join(',')})`).bind(...items.map(x => x.id)).all()).results : [];
    const resps = await formResponses(DB), picks = await getPicks(DB), ps = await allPresaves(DB), rels = await siteReleases(DB), off = await getOff(DB);
    const out = items.map(it => {
      const left = dayDiff(now.date, it.date), { to, picked, missing } = recipients(it, resps, picks), p = presaveFor(it, ps);
      const ctx = { to, presave: !!(p && p.at >= cfg.since), link: releaseLink(it, rels) || (now.hour >= LATE ? p?.link || '' : '') };
      const kinds = Object.fromEntries(KINDS.map(k => [k, stateOf(k, it, left, recs.find(r => r.cal_id === it.id && r.kind === k), ctx)]));
      return { id: it.id, date: it.date, left, to: to.map(x => s.owner ? { name: x.name, email: x.email, resp: x.resp, track: x.track, how: x.how } : { name: x.name, email: '', resp: x.resp, track: x.track, how: x.how }), picked, missing, kinds, off: off.has(String(it.id)) };
    });
    // para el desplegable: los Release Forms (más nuevos primero)
    const forms = s.owner ? resps.slice(0, 300).map(r => ({ id: r.id, artist: String(r.artist || '').slice(0, 80), track: String(r.track || '').slice(0, 80), email: String(r.email || '').slice(0, 120) })) : [];
    return { on: cfg.on, items: out, forms };
  }
  if (m === 'POST') {
    if (s.sync) throw new RelMailError(403, 'Not allowed.');
    const b = parse(await req.text()) || {};
    if (typeof b.on === 'boolean') {
      if (!s.owner) throw new RelMailError(403, 'Only owners can turn the release emails on or off.');
      const cfg = await getCfg(DB);
      await DB.prepare("INSERT OR REPLACE INTO panel_settings (key, value) VALUES ('relmail', ?)").bind(JSON.stringify({ on: b.on, since: cfg.since || Date.now() })).run();
      await audit(`Release emails turned ${b.on ? 'on' : 'off'}`);
      if (b.on) await runReleaseMails(env).catch(e => console.error('release mails', e));
      return { ok: true, on: b.on };
    }
    if (!can('edit')) throw new RelMailError(403, 'Your role can only view the calendar.');
    const cal = await DB.prepare("SELECT id, artist, title FROM calendar WHERE id = ? AND kind = 'release'").bind(String(b.cal_id || '')).first();
    if (!cal) throw new RelMailError(404, 'That release is no longer in the calendar.');
    const name = `${cal.artist ? cal.artist + ' - ' : ''}${cal.title}`;
    // apagar / encender los correos solo de este release
    if (typeof b.off === 'boolean') {
      if (!s.owner) throw new RelMailError(403, 'Only owners can turn the emails on or off for a release.');
      const off = await getOff(DB);
      if (b.off) off.add(String(cal.id)); else off.delete(String(cal.id));
      await DB.prepare("INSERT OR REPLACE INTO panel_settings (key, value) VALUES ('relmail_off', ?)").bind(JSON.stringify([...off])).run();
      await audit(`Release emails turned ${b.off ? 'off' : 'on'} for ${name}`);
      if (!b.off) await runReleaseMails(env).catch(e => console.error('release mails', e));
      return { ok: true, off: b.off };
    }
    const ids = [...new Set((Array.isArray(b.resp_ids) ? b.resp_ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 6);
    // auto: vuelve a buscarlos solo · si no, se guarda la lista elegida (también vacía: «ninguno», hasta que elijas)
    if (b.auto === true) await DB.prepare('DELETE FROM release_mail_picks WHERE cal_id = ?').bind(cal.id).run();
    else {
      if (ids.length) {
        const ok = (await DB.prepare(`SELECT id FROM form_responses WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results.map(r => r.id);
        if (ok.length !== ids.length) throw new RelMailError(400, 'That Release Form response no longer exists.');
      }
      await DB.prepare('INSERT OR REPLACE INTO release_mail_picks (cal_id, resp_ids, by_email, at) VALUES (?, ?, ?, ?)').bind(cal.id, JSON.stringify(ids), s.email, Date.now()).run();
    }
    await audit(`Release emails: ${b.auto === true ? 'back to automatic Release Forms' : ids.length ? 'chose the Release Form' + (ids.length > 1 ? 's' : '') : 'removed all Release Forms'} for ${cal.artist ? cal.artist + ' - ' : ''}${cal.title}`);
    await runReleaseMails(env).catch(e => console.error('release mails', e));
    return { ok: true };
  }
  throw new RelMailError(404, 'Not found.');
}
