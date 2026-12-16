/* HORIZON RCRDS — la web en Cloudflare (Worker "horizon-web").
   - Las páginas, estilos y portadas de siempre se sirven tal cual (carpeta de la web, "static assets").
   - releases.json, mixtapes.json, playlists.json y sync-ignore.json salen de la base de datos (D1).
   - Lo que se sube desde el panel o llega de SoundCloud (portadas, fragmentos mp3, logo…) se guarda en KV.
   - Panel: /admin (owners) y /team (equipo) con login de Google; /api/* comprueba el rol en cada cambio.
   - La sincronización con SoundCloud (GitHub Actions) se identifica con el token OIDC que GitHub da a ese
     workflow: no hay claves guardadas en ningún sitio. */
import { inboundMail } from './inbound.js';
export { TeamRoom } from './room.js';
import STATIC_FILES from './static-files.json';
import { FORM_SCHEMA, FORM_LINK_COLUMNS, FormError, formsApi, publicFormsApi, formsCount, formsUnseen, gformHook, shortLinkForm } from './forms.js';
import { CONTRACT_SCHEMA, CONTRACT_COLUMNS, SIGNER_COLUMNS, ContractError, contractsApi, signApi, checkDriveFiles } from './contracts.js';
import { EmailMessage } from 'cloudflare:email';
import { loginCodeMail } from './contract-mail.js';
import { CALENDAR_SCHEMA, CalendarError, calendarApi, discordCalendarHook, presaveHook, calendarCover } from './calendar.js';
import { CHAIN_SCHEMA, ChainError, chainApi, scOauth, chainPublic, runChainActions, keepChainTokens } from './chain.js';
import { horizonToken } from './gdocs.js';
import { MailError, mailApi } from './mail.js';
import { refreshStats, statsApi } from './stats.js';
import { VISIT_SCHEMA, countVisit, visitStats, pruneVisitors } from './visits.js';
import { TRACKS_SCHEMA, TracksError, tracksApi, refreshTracks } from './tracks.js';
import { STREAM_SCHEMA, StreamError, streamApi, streamPublic, streamSweep } from './stream.js';
import { RELMAIL_SCHEMA, RelMailError, releaseMailsApi, runReleaseMails } from './release-mails.js';
import { PUSH_SCHEMA, pushApi } from './push.js';
import { PreviewError, previewsApi, previewPage } from './previews.js';

// Secciones del panel y lo que se puede hacer en cada una. Una sección nueva (p. ej. eventos) se añade aquí.
const SECTIONS = [
  { id: 'releases', label: 'Releases', actions: ['view', 'edit', 'delete'] },
  { id: 'radio', label: 'Mixtapes', actions: ['view', 'edit', 'delete'] },
  { id: 'playlists', label: 'Playlists', actions: ['view', 'edit', 'delete'] },
  { id: 'player', label: 'Player', actions: ['view', 'edit'] },
  { id: 'forms', label: 'Forms', actions: ['view', 'edit', 'delete'] },
  { id: 'contracts', label: 'Contracts', actions: ['view', 'edit'] },
  { id: 'calendar', label: 'Calendar', actions: ['view', 'edit'] },
  { id: 'chain', label: 'Gates', actions: ['view', 'edit'] },
  { id: 'stream', label: 'Stream', actions: ['view', 'edit'] },
];
// Gates en un rol: el owner elige cada pestaña (None / View / Edit). Stats solo se puede ver.
const CHAIN_TABS = ['gates', 'stats', 'support', 'members', 'settings'];
// Datos de la web: nombre en la API → archivo público y sección del panel
const DATA = {
  releases: { file: 'releases.json', sec: 'releases' },
  mixtapes: { file: 'mixtapes.json', sec: 'radio' },
  playlists: { file: 'playlists.json', sec: 'playlists' },
  ignore: { file: 'sync-ignore.json', sec: null },
};
const BY_FILE = Object.fromEntries(Object.entries(DATA).map(([k, v]) => [v.file, k]));
// Archivos fijos que se sustituyen (no van ligados a un release)
const PROTECTED = { 'release_preview.mp3': 'player', 'logo.png': 'brand', 'favicon_icon.png': 'brand' };
// (la dirección no cambia al sustituirlos: se guardan 5 min y luego se enseña el guardado mientras se comprueba)
const FIXED_CACHE = 'public, max-age=300, stale-while-revalidate=86400';
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg' };
const MAX_FILE = 25 * 1024 * 1024;
const SESSION_MS = 14 * 864e5;
const OWNER_MS = 100 * 365 * 864e5;   // a los owners no se les cierra la sesión (sólo con Sign out)
const SYNC_WORKFLOW = '.github/workflows/soundcloud-sync.yml';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/* ---------------- Utilidades ---------------- */
const enc = new TextEncoder();
const now = () => Date.now();
function b64uToBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - s.length % 4) % 4);
  const bin = atob(s), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function randomToken() {
  const u = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;
const FILE_NAME = /^[\w-][\w.-]{0,80}$/;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const owners = env => String(env.OWNER_EMAILS || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (status, message) => json({ message, panel: true }, status);
const isDevOrigin = o => /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o || '');

/* ---------------- Base de datos ---------------- */
// tablas y columnas de la base de datos. Solo se repasan cuando cambian (firma guardada en panel_settings):
// así cada arranque del Worker hace 1 consulta en vez de ~60.
const BASE_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS site_data (name TEXT PRIMARY KEY, json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER, updated_by TEXT)`,
    `CREATE TABLE IF NOT EXISTS site_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS site_history (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL, by_email TEXT, message TEXT)`,
    `CREATE TABLE IF NOT EXISTS site_files (name TEXT PRIMARY KEY, type TEXT, size INTEGER, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS panel_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, perms TEXT NOT NULL DEFAULT '{}', created_at INTEGER, updated_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS panel_members (email TEXT PRIMARY KEY, role_id TEXT, name TEXT, picture TEXT, added_by TEXT, added_at INTEGER, last_login INTEGER)`,
    `CREATE TABLE IF NOT EXISTS panel_sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, area TEXT NOT NULL, name TEXT, picture TEXT, created_at INTEGER, expires_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS panel_sessions_email ON panel_sessions (email)`,
    `CREATE TABLE IF NOT EXISTS panel_profiles (email TEXT PRIMARY KEY, avatar TEXT, updated_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS panel_presence (email TEXT PRIMARY KEY, at INTEGER NOT NULL, st TEXT)`,   // quién tiene el panel abierto ahora (los bichos)
    `CREATE TABLE IF NOT EXISTS panel_settings (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS panel_email_codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, area TEXT, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS panel_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, email TEXT, name TEXT, action TEXT NOT NULL, detail TEXT)`,
    `INSERT OR IGNORE INTO site_meta (k, v) VALUES ('version', 0)`,
    ...FORM_SCHEMA,
    ...CONTRACT_SCHEMA,
    ...CALENDAR_SCHEMA,
    ...CHAIN_SCHEMA,
    ...TRACKS_SCHEMA,
    ...STREAM_SCHEMA,
    ...RELMAIL_SCHEMA,
    ...PUSH_SCHEMA,
];
// columnas añadidas después: [ALTER, lo que hay que hacer solo la vez que se añade]
const ALTERS = [
  ['ALTER TABLE panel_members ADD COLUMN label TEXT'],   // nombre que le pone el owner a cada persona
  ['ALTER TABLE panel_members ADD COLUMN color TEXT'],
  ['ALTER TABLE panel_members ADD COLUMN mail INTEGER NOT NULL DEFAULT 0'],
  ['ALTER TABLE panel_members ADD COLUMN last_seen INTEGER'],   // última conexión real (cualquier petición con su sesión), no solo al entrar
  // entrar con código: bloqueo tras 5 fallos y máximo de códigos al día (que nadie pueda ir probando códigos sin fin)
  ['ALTER TABLE panel_email_codes ADD COLUMN lock_until INTEGER NOT NULL DEFAULT 0'],
  ['ALTER TABLE panel_email_codes ADD COLUMN day_at INTEGER NOT NULL DEFAULT 0'],
  ['ALTER TABLE panel_email_codes ADD COLUMN day_n INTEGER NOT NULL DEFAULT 0'],   // acceso a Mail (el Gmail de Horizon): solo quien elija un owner
  ['ALTER TABLE panel_profiles ADD COLUMN color TEXT'],
  ['ALTER TABLE panel_profiles ADD COLUMN soundcloud TEXT'],   // perfil de SoundCloud (la foto se toma de ahí) y la última foto copiada
  ['ALTER TABLE panel_profiles ADD COLUMN sc_pic TEXT'],
  ['ALTER TABLE panel_profiles ADD COLUMN bot TEXT'],   // su bicho (admin/bots.js)
  ['ALTER TABLE panel_roles ADD COLUMN forms TEXT'],
  // sin roles: cada persona lleva sus propios permisos (se copian del rol que tenía)
  ['ALTER TABLE panel_members ADD COLUMN forms TEXT'],
  ['ALTER TABLE panel_members ADD COLUMN perms TEXT', 'UPDATE panel_members SET perms = (SELECT r.perms FROM panel_roles r WHERE r.id = panel_members.role_id), forms = (SELECT r.forms FROM panel_roles r WHERE r.id = panel_members.role_id)'],
  ['ALTER TABLE forms ADD COLUMN google TEXT'],   // Google Form conectado
  ['ALTER TABLE forms ADD COLUMN collab TEXT'],   // preguntas que contestan los artistas invitados de un collab (JSON de ids)
  ...FORM_LINK_COLUMNS.map(c => [`ALTER TABLE form_links ADD COLUMN ${c}`]),
  // formulario privado (solo con enlace personal). El Release Form lo es desde el principio.
  ['ALTER TABLE forms ADD COLUMN invite INTEGER NOT NULL DEFAULT 0', "UPDATE forms SET invite = 1 WHERE slug = 'release-form'"],
  ...CONTRACT_COLUMNS.map(c => [`ALTER TABLE contracts ADD COLUMN ${c}`]),
  ...SIGNER_COLUMNS.map(c => [`ALTER TABLE contract_signers ADD COLUMN ${c}`]),
  ['ALTER TABLE sc_gates ADD COLUMN downloads INTEGER NOT NULL DEFAULT 0'],
  ['ALTER TABLE sc_members ADD COLUMN auth_error TEXT'],   // SoundCloud no quiso renovar su acceso (motivo); se borra al volver a conectar
  ['ALTER TABLE form_responses ADD COLUMN gseen INTEGER'],   // última vez que la respuesta se vio en su Google Form (si luego falta allí, es que se borró)
  ['ALTER TABLE gform_del ADD COLUMN tries INTEGER NOT NULL DEFAULT 0'],   // veces que se pidió al script borrar esa respuesta en Google   // conteo de descargas reales por release
  ['ALTER TABLE panel_members ADD COLUMN push INTEGER NOT NULL DEFAULT 0'],   // avisos al móvil (la app): solo quien elija un owner
];
const ALL_SCHEMA = [...BASE_SCHEMA, ...VISIT_SCHEMA];   // (ya lleva las tablas de formularios, contratos y calendario)
const SCHEMA_SIG = (() => { let h = 5381; for (const ch of JSON.stringify([ALL_SCHEMA, ALTERS])) h = (h * 33 + ch.charCodeAt(0)) >>> 0; return 'v' + h.toString(36); })();
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  try { if ((await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'schema_sig'").first())?.value === SCHEMA_SIG) { schemaReady = true; return; } } catch { /* base nueva: se crea todo */ }
  await env.DB.batch(ALL_SCHEMA.map(q => env.DB.prepare(q)));
  for (const [q, then] of ALTERS) { try { await env.DB.prepare(q).run(); if (then) await env.DB.prepare(then).run(); } catch { /* ya existe */ } }
  try {
    if (!(await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'roles_gone'").first())) {
      const mem = (await env.DB.prepare('SELECT email, role_id FROM panel_members').all()).results;
      for (const f of (await env.DB.prepare('SELECT id, access FROM forms').all()).results) {
        const a = parse(f.access) || {};
        if (!Array.isArray(a.roles) || !a.roles.length) continue;
        const emails = [...new Set([...(Array.isArray(a.emails) ? a.emails : []), ...mem.filter(x => a.roles.includes(x.role_id)).map(x => x.email)])];
        await env.DB.prepare('UPDATE forms SET access = ? WHERE id = ?').bind(JSON.stringify({ roles: [], emails }), f.id).run();
      }
      await env.DB.prepare("INSERT OR REPLACE INTO panel_settings (key, value) VALUES ('roles_gone', '1')").run();
    }
  } catch (e) { console.error('roles → personas', e); }
  await env.DB.prepare("INSERT OR REPLACE INTO panel_settings (key, value) VALUES ('schema_sig', ?)").bind(SCHEMA_SIG).run();
  schemaReady = true;
}
const audit = (env, who, action, detail = '') => env.DB.prepare('INSERT INTO panel_audit (at, email, name, action, detail) VALUES (?, ?, ?, ?, ?)')
  .bind(now(), who.email, who.name || '', clean(action, 300), clean(detail, 300)).run();

/* ---------------- Permisos ---------------- */
// permisos que manda el panel: secciones + un nivel por formulario ({ id: 'view' | 'edit' }); «Forms» queda activado si tiene alguno
function accessFrom(b) {
  const fm = {};
  if (b?.forms && typeof b.forms === 'object' && !Array.isArray(b.forms)) for (const [k, v] of Object.entries(b.forms).slice(0, 200)) if (v === 'view' || v === 'edit') fm[String(k)] = v;
  const lv = Object.values(fm);
  return { perms: JSON.stringify(normPerms({ ...(b?.perms || {}), forms: { view: lv.length > 0, edit: lv.includes('edit'), delete: false } })), forms: JSON.stringify(fm) };
}
// orden de las secciones (lo eligen los owners): menú del panel y ventana de roles
async function sections(env) {
  const row = await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'section_order'").first().catch(() => null);
  const order = parse(row?.value) || [];
  const at = id => { const i = order.indexOf(id); return i < 0 ? 99 + SECTIONS.findIndex(x => x.id === id) : i; };
  return [...SECTIONS].sort((a, b) => at(a.id) - at(b.id));
}
function normPerms(p) {
  const out = {};
  for (const s of SECTIONS) {
    const v = {};
    for (const a of s.actions) v[a] = !!(p && p[s.id] && p[s.id][a]);
    if (v.edit || v.delete) v.view = true;
    out[s.id] = v;
  }
  // Calendar: el rol solo ve (y cambia) los mixtapes
  if (out.calendar?.view && p?.calendar?.mixtapes) out.calendar.mixtapes = true;
  // Gates: solo las pestañas que el owner haya elegido; la sección se abre si hay alguna
  const t = p?.chain?.tabs, tabs = {};
  if (t && typeof t === 'object') for (const k of CHAIN_TABS) { const v = t[k]; if (v === 'edit' && k !== 'stats') tabs[k] = 'edit'; else if (v === 'view' || v === 'edit') tabs[k] = 'view'; }
  const lv = Object.values(tabs);
  out.chain = { view: lv.length > 0, edit: lv.includes('edit'), tabs };
  return out;
}
const fullPerms = () => { const o = Object.fromEntries(SECTIONS.map(s => [s.id, Object.fromEntries(s.actions.map(a => [a, true]))])); o.chain.tabs = Object.fromEntries(CHAIN_TABS.map(k => [k, k === 'stats' ? 'view' : 'edit'])); return o; };
async function resolve(env, email) {
  if (owners(env).includes(email)) return { owner: true, push: true, role: { id: 'owner', name: 'Owner' }, perms: fullPerms() };
  return memberOf(await env.DB.prepare('SELECT email, label, mail, push, perms, forms FROM panel_members WHERE email = ?').bind(email).first());
}
function memberOf(m) {
  if (!m) return null;
  const forms = parse(m.forms);
  return { owner: false, label: m.label || '', mail: m.mail === 1, push: m.push === 1, role: { id: null, name: null, forms: forms && typeof forms === 'object' ? forms : {} }, perms: normPerms(parse(m.perms)) };
}
const can = (s, sec, act) => s.owner || !!s.perms?.[sec]?.[act];
const anyCan = (s, act) => s.owner || SECTIONS.some(x => s.perms?.[x.id]?.[act]);
function need(s, sec, act) {
  if (can(s, sec, act)) return;
  const label = SECTIONS.find(x => x.id === sec)?.label || sec;
  const what = { view: 'view', edit: 'edit', delete: 'delete or exclude' }[act] || act;
  throw new HttpError(403, `You are not allowed to ${what} in ${label}.`);
}

/* ---------------- Firmas (Google y GitHub) ---------------- */
const jwksCache = new Map();
async function jwks(url, force) {
  const c = jwksCache.get(url);
  if (!force && c && now() - c.at < 3600e3) return c.keys;
  const r = await fetch(url);
  if (!r.ok) throw new HttpError(502, 'Could not verify the signature. Please try again.');
  const keys = (await r.json()).keys || [];
  jwksCache.set(url, { at: now(), keys });
  return keys;
}
async function verifyJwt(token, jwksUrl, bad) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw bad;
  const dec = s => JSON.parse(new TextDecoder().decode(b64uToBytes(s)));
  let header, p;
  try { header = dec(parts[0]); p = dec(parts[1]); } catch { throw bad; }
  if (header.alg !== 'RS256') throw bad;
  let jwk = (await jwks(jwksUrl)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await jwks(jwksUrl, true)).find(k => k.kid === header.kid);
  if (!jwk) throw bad;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uToBytes(parts[2]), enc.encode(parts[0] + '.' + parts[1]))) throw bad;
  const t = now() / 1000;
  if (!(p.exp > t - 60) || (p.nbf && p.nbf > t + 60)) throw bad;
  return p;
}
async function verifyGoogle(token, env) {
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError(500, 'The Google client ID is missing on the server.');
  const bad = new HttpError(401, 'Could not verify your Google account. Please try again.');
  const p = await verifyJwt(token, 'https://www.googleapis.com/oauth2/v3/certs', bad);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(p.iss) || p.aud !== env.GOOGLE_CLIENT_ID) throw bad;
  if (p.email_verified !== true && p.email_verified !== 'true') throw new HttpError(403, 'Your Google email is not verified.');
  return { email: String(p.email || '').toLowerCase(), name: clean(p.name, 80), picture: /^https:\/\/[\w.-]+\.googleusercontent\.com\//.test(p.picture || '') ? p.picture : '' };
}
// Token OIDC del workflow de sincronización (solo ese archivo, en la rama main del repositorio de la web)
async function verifyGithubSync(token, env) {
  const bad = new HttpError(401, 'Sync not authorised.');
  const p = await verifyJwt(token, 'https://token.actions.githubusercontent.com/.well-known/jwks', bad);
  const repo = String(env.SYNC_REPO || '');
  if (p.iss !== 'https://token.actions.githubusercontent.com' || p.aud !== 'horizon-web') throw bad;
  if (!repo || p.repository !== repo || p.ref !== 'refs/heads/main') throw bad;
  if (!String(p.workflow_ref || '').startsWith(`${repo}/${SYNC_WORKFLOW}@`)) throw bad;
  return { hash: 'sync', area: 'sync', email: 'sync@github', name: 'Sync SoundCloud', picture: '', owner: true, sync: true, role: { id: 'sync', name: 'Sync' }, perms: fullPerms() };
}

/* aviso de arriba de la web (Home → Site message, owners) */
async function siteNotice(env) {
  const row = await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'site_notice'").first().catch(() => null);
  return noticeOut(row);
}
function noticeOut(row) {
  try { const v = JSON.parse(row?.value || 'null'); if (v && typeof v === 'object') return { on: !!v.on, title: String(v.title || ''), text: String(v.text || ''), v: Number(v.v) || 0 }; } catch { /* nada */ }
  return { on: false, title: '', text: '', v: 0 };
}

/* ---------------- Sesiones ---------------- */
async function startSession(env, g, area) {
  const who = await resolve(env, g.email);
  if (!who) throw new HttpError(403, `The account ${g.email} has no access. Ask an owner to add you to the team.`);
  if (area === 'admin' && !who.owner) throw new HttpError(403, 'This area is for owners only. Go to horizonrcrds.com/team');
  const token = randomToken(), hash = await sha256(token), t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM panel_sessions WHERE expires_at < ?').bind(t),
    env.DB.prepare('INSERT INTO panel_sessions (hash, email, area, name, picture, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(hash, g.email, area, g.name, g.picture, t, t + (who.owner ? OWNER_MS : SESSION_MS)),
    env.DB.prepare('UPDATE panel_members SET name = ?, picture = ?, last_login = ? WHERE email = ?').bind(g.name, g.picture, t, g.email),
  ]);
  await audit(env, g, `Signed in to /${area}`);
  return { token, user: { email: g.email, name: who.label || g.name, picture: g.picture, ...who, formsCount: await formsCount(env, { ...who, email: g.email }) }, sections: await sections(env) };
}
async function session(req, env) {
  // (un WebSocket no puede llevar Authorization: la sesión va en Sec-WebSocket-Protocol, nunca en la dirección)
  const wsTok = req.headers.get('Upgrade') === 'websocket' ? (req.headers.get('Sec-WebSocket-Protocol') || '').match(/^hz,\s*([\w-]{20,80})$/)?.[1] : '';
  const m = (wsTok ? 'Bearer ' + wsTok : req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/);
  if (!m) throw new HttpError(401, 'You need to sign in.');
  if (m[1].includes('.')) return verifyGithubSync(m[1], env);
  const hash = await sha256(m[1]);
  // la sesión, sus permisos y su perfil en una sola pregunta (antes tres o cuatro seguidas en cada petición del panel)
  const s = await env.DB.prepare(`SELECT s.*, m.email AS m_email, m.label, m.mail, m.push, m.perms, m.forms, m.last_seen, p.avatar, p.soundcloud, p.bot, COALESCE(p.color, m.color) AS color
    FROM panel_sessions s LEFT JOIN panel_members m ON m.email = s.email LEFT JOIN panel_profiles p ON p.email = s.email WHERE s.hash = ?`).bind(hash).first();
  if (!s) throw new HttpError(401, 'Your session expired. Sign in again.');
  const who = owners(env).includes(s.email) ? await resolve(env, s.email) : memberOf(s.m_email ? s : null);
  if (s.expires_at < now() && !who?.owner) throw new HttpError(401, 'Your session expired. Sign in again.');
  if (who?.owner && s.expires_at < now() + OWNER_MS / 2) await env.DB.prepare('UPDATE panel_sessions SET expires_at = ? WHERE hash = ?').bind(now() + OWNER_MS, hash).run(); else if (who && !who.owner && s.expires_at > now() + SESSION_MS) await env.DB.prepare('UPDATE panel_sessions SET expires_at = ? WHERE hash = ?').bind(now() + SESSION_MS, hash).run();   // ya no es owner: vuelve a los 14 días
  if (!who || (s.area === 'admin' && !who.owner)) {
    await env.DB.prepare('DELETE FROM panel_sessions WHERE hash = ?').bind(hash).run();
    throw new HttpError(401, 'You no longer have access to this panel.');
  }
  if (!who.owner && (s.last_seen || 0) < now() - 60e3) { const t = now(); await env.DB.prepare('UPDATE panel_members SET last_seen = ? WHERE email = ? AND COALESCE(last_seen, 0) < ?').bind(t, s.email, t - 60e3).run().catch(() => {}); }   // como mucho una escritura por minuto
  const pf = s;
  return { hash, area: s.area, email: s.email, picture: pf?.avatar ? avatarUrl(pf.avatar) : s.picture || '', color: pf?.color || '', soundcloud: pf?.soundcloud || '', bot: pf?.bot || '', ...who, name: who.label || s.name || '' };
}
const avatarUrl = id => `/api/public/avatar/${id}`;
const AVATAR_SQL = `CASE WHEN p.avatar IS NOT NULL THEN '/api/public/avatar/' || p.avatar END`;
/* Foto desde SoundCloud: se guarda el perfil y se copia su foto; cada 30 min se mira si ha cambiado (cron). */
const SC_URL = /^https:\/\/(?:www\.|m\.)?soundcloud\.com\/([\w-]{2,100})\/?$/i;
const normSc = u => { const m = String(u || '').trim().match(SC_URL); return m ? `https://soundcloud.com/${m[1].toLowerCase()}` : null; };
async function scPhoto(env, email, force = false) {
  const row = await env.DB.prepare('SELECT avatar, soundcloud, sc_pic FROM panel_profiles WHERE email = ?').bind(email).first();
  if (!row?.soundcloud) return false;
  const r = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(row.soundcloud)}`, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new HttpError(400, 'That SoundCloud profile was not found.');
  const thumb = String((await r.json()).thumbnail_url || '');
  if (!/^https:\/\/i\d?\.sndcdn\.com\/avatars-[\w-]+\.(jpg|png)$/i.test(thumb)) return false;   // sin foto (la de por defecto)
  const pic = thumb.replace(/-(t\d+x\d+|large|crop|original)\./, '-t300x300.');
  if (!force && pic === row.sc_pic && row.avatar) return false;
  const img = await fetch(pic);
  if (!img.ok) return false;
  const buf = await img.arrayBuffer(), type = img.headers.get('Content-Type') || 'image/jpeg';
  if (!buf.byteLength || buf.byteLength > 400 * 1024 || !/^image\//.test(type)) return false;
  const id = crypto.randomUUID().replace(/-/g, '');
  await env.FILES.put('avatars/' + id, buf, { metadata: { type } });
  await env.DB.prepare('UPDATE panel_profiles SET avatar = ?, sc_pic = ?, updated_at = ? WHERE email = ?').bind(id, pic, now(), email).run();
  if (row.avatar) await env.FILES.delete('avatars/' + row.avatar);
  return true;
}
async function setSoundcloud(env, email, url) {
  const sc = url ? normSc(url) : null;
  if (url && !sc) throw new HttpError(400, 'Paste the SoundCloud profile link (soundcloud.com/name).');
  await env.DB.prepare('INSERT INTO panel_profiles (email, soundcloud, sc_pic, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT(email) DO UPDATE SET soundcloud = excluded.soundcloud, sc_pic = NULL, updated_at = excluded.updated_at').bind(email, sc, now()).run();
  if (sc) await scPhoto(env, email, true);
  return sc;
}
async function refreshScPhotos(env) {
  await ensureSchema(env);
  const rows = (await env.DB.prepare('SELECT email FROM panel_profiles WHERE soundcloud IS NOT NULL').all()).results;
  for (const r of rows) { try { await scPhoto(env, r.email); } catch (e) { console.error('sc photo', r.email, e.message); } }
}
/* Foto de perfil: cada uno sube la suya (JPEG/PNG/WebP pequeño, ya recortado en el navegador). */
async function avatarApi(req, env, s) {
  if (s.sync) throw new HttpError(403, 'Not available.');
  const DB = env.DB;
  const old = await DB.prepare('SELECT avatar, soundcloud FROM panel_profiles WHERE email = ?').bind(s.email).first();
  // las fotos del equipo las ponen los owners (desde SoundCloud): los demás no las cambian ni las quitan
  if (!s.owner) throw new HttpError(403, 'Only owners can change profile photos.');
  if (req.method === 'DELETE') {
    if (old?.avatar) await env.FILES.delete('avatars/' + old.avatar);
    await DB.prepare('UPDATE panel_profiles SET avatar = NULL WHERE email = ?').bind(s.email).run();
    return { ok: true, picture: '' };
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Not allowed.');
  const type = (req.headers.get('Content-Type') || '').split(';')[0];
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new HttpError(400, 'Upload an image (JPG, PNG or WebP).');
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > 400 * 1024) throw new HttpError(400, 'The image is too big.');
  const id = crypto.randomUUID().replace(/-/g, '');
  await env.FILES.put('avatars/' + id, buf, { metadata: { type } });
  if (old?.avatar) await env.FILES.delete('avatars/' + old.avatar);
  await DB.prepare('INSERT INTO panel_profiles (email, avatar, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET avatar = excluded.avatar, soundcloud = NULL, sc_pic = NULL, updated_at = excluded.updated_at').bind(s.email, id, now()).run();
  return { ok: true, picture: avatarUrl(id) };
}
/* Bichos del equipo: quién está conectado ahora. El panel avisa en cada /api/live (st: w trabajando · i tranquilo · z dormido);
   si deja de avisar 200 s, ya no está. En directo (entradas, salidas, movimientos): room.js. A los demás solo les llega nombre, color y bicho (nunca el email). */
const BOTS = ['ghost', 'cat', 'bunny', 'bear', 'frog', 'octopus', 'mushroom', 'devil', 'mech', 'alien', 'dino', 'penguin', 'bat', 'cactus', 'flame', 'shark', 'dj', 'axolotl'];
const ONLINE_MS = 200e3;   // (una pestaña de fondo solo avisa una vez por minuto, y a veces el navegador la retrasa)
async function online(env, s, st) {
  const DB = env.DB, t = now();
  if (!BOTS.includes(s.bot)) {   // la primera vez (o si el suyo ya no existe) se le da uno que no tenga nadie (luego lo cambia en su perfil)
    const used = (await DB.prepare('SELECT bot FROM panel_profiles WHERE bot IS NOT NULL').all()).results.map(r => r.bot), left = BOTS.filter(b => !used.includes(b)), from = left.length ? left : BOTS;
    await DB.prepare('INSERT INTO panel_profiles (email, bot, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET bot = excluded.bot').bind(s.email, from[crypto.getRandomValues(new Uint8Array(1))[0] % from.length], t).run();
  }
  // (se escribe como mucho cada 40 s, o al despertarse: con el panel en dos sitios, el dormido no pisa al despierto)
  await DB.prepare("INSERT INTO panel_presence (email, at, st) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET at = excluded.at, st = excluded.st WHERE panel_presence.at < ? OR instr('ziw', excluded.st) > instr('ziw', panel_presence.st)").bind(s.email, t, st, t - 40e3).run();
  const rows = (await DB.prepare(`SELECT o.rowid AS id, o.email, o.st, p.bot, COALESCE(p.color, m.color) AS color, m.email AS member, COALESCE(m.label, (SELECT ps.name FROM panel_sessions ps WHERE ps.email = o.email AND length(ps.name) > 0 ORDER BY ps.created_at DESC LIMIT 1), m.name) AS name
    FROM panel_presence o LEFT JOIN panel_profiles p ON p.email = o.email LEFT JOIN panel_members m ON m.email = o.email WHERE o.at > ? ORDER BY o.rowid LIMIT 24`).bind(t - ONLINE_MS).all()).results;
  const own = owners(env);
  return rows.filter(r => r.member || own.includes(r.email)).map(r => ({ id: r.id, name: String(r.name || 'Team').split('@')[0], color: r.color || '', bot: BOTS.includes(r.bot) ? r.bot : BOTS[r.id % BOTS.length], st: r.st, me: r.email === s.email }));
}
// los owners los encienden y apagan para todo el equipo
const botsOn = async env => (await env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'bots_off'").first())?.value !== '1';
async function botsSwitch(req, env, s) {
  if (!s.owner || s.sync || req.method !== 'POST') throw new HttpError(403, 'Only owners can do this.');
  const on = (parse(await req.text()) || {}).on;
  if (typeof on !== 'boolean') throw new HttpError(400, 'On or off.');
  await env.DB.prepare("INSERT OR REPLACE INTO panel_settings (key, value) VALUES ('bots_off', ?)").bind(on ? '0' : '1').run();
  await audit(env, s, on ? 'Turned the team creatures on' : 'Turned the team creatures off');
  return { ok: true, on };
}
async function botApi(req, env, s) {
  if (s.sync || req.method !== 'POST') throw new HttpError(405, 'Not allowed.');
  const b = String((parse(await req.text()) || {}).bot || '');
  if (!BOTS.includes(b)) throw new HttpError(400, 'Pick one of the creatures.');
  await env.DB.prepare('INSERT INTO panel_profiles (email, bot, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET bot = excluded.bot').bind(s.email, b, now()).run();
  return { ok: true, bot: b };
}
async function colorApi(req, env, s) {
  if (s.sync || req.method !== 'POST') throw new HttpError(405, 'Not allowed.');
  const c = String((parse(await req.text()) || {}).color || '').toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) throw new HttpError(400, 'Pick a valid colour.');
  await env.DB.prepare('INSERT INTO panel_profiles (email, color, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET color = excluded.color, updated_at = excluded.updated_at').bind(s.email, c, now()).run();
  return { ok: true, color: c };
}
const userOut = s => ({ email: s.email, name: s.name, picture: s.picture, color: s.color, bot: s.bot || '', soundcloud: s.soundcloud || '', owner: s.owner, mail: !!(s.owner || s.mail), push: !!(s.owner || s.push), role: s.role, perms: s.perms });

/* ---------------- Datos y archivos de la web ---------------- */
async function readData(env) {
  const [{ results: rows }, { results: [ver] }] = await env.DB.batch([env.DB.prepare('SELECT name, json FROM site_data'), env.DB.prepare(`SELECT v FROM site_meta WHERE k = 'version'`)]);
  const out = {};
  for (const k of Object.keys(DATA)) {
    const v = parse(rows.find(r => r.name === k)?.json || '[]');
    out[k] = Array.isArray(v) ? v : [];
  }
  return { version: ver?.v || 0, ...out };
}
/* Spotify de los últimos releases sin él (cada 30 min, sin esperar a la sincronización de GitHub, que se retrasa horas):
   el enlace de Spotify se lee del smart link (too.fm / ffm.to) y se añade detrás de stream_link. Nunca reemplaza. */
async function spotifyFromSmartLink(url) {
  try {
    if (!/^https:\/\/(too\.fm|ffm\.to)\//i.test(url || '')) return '';
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; HorizonSiteSync/1.0)' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return '';
    const block = (await res.text()).match(/service:"spotify"[\s\S]{0,3000}?cta:\{[^}]*?url:"([^"]+)"/);
    const cd = block?.[1].match(/[?&]cd=([A-Za-z0-9_\-]+)/);
    if (!cd) return '';
    const b64 = cd[1].replace(/-/g, '+').replace(/_/g, '/');
    const dest = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)), c => c.charCodeAt(0)))).destUrl || '';
    return dest.match(/^https:\/\/open\.spotify\.com\/(intl-[a-z-]+\/)?(track|album)\/[A-Za-z0-9]+/)?.[0] || '';
  } catch { return ''; }
}
async function fillSpotify(env) {
  const old = await readData(env);
  const found = {};
  for (const r of old.releases.slice(0, 6)) if (!r.spotify_link && r.stream_link) { const sp = await spotifyFromSmartLink(r.stream_link); if (sp) found[r.id] = sp; }
  if (!Object.keys(found).length) return;
  const rel = old.releases.map(r => {
    if (!found[r.id] || r.spotify_link) return r;
    const o = {};
    for (const [k, v] of Object.entries(r)) { o[k] = v; if (k === 'stream_link') o.spotify_link = found[r.id]; }
    return o;
  });
  const names = old.releases.filter(r => found[r.id]).map(r => `${r.catalog || r.title} — ${r.title}`).join(', ');
  const t = now(), version = old.version + 1;
  // solo si nadie ha publicado mientras tanto (la versión no ha cambiado); si no, se reintenta en 30 min
  const ok = await env.DB.prepare(`UPDATE site_meta SET v = ? WHERE k = 'version' AND v = ?`).bind(version, old.version).run();
  if (!ok.meta?.changes) return;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO site_data (name, json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by').bind('releases', JSON.stringify(rel, null, 2) + '\n', version, t, 'sync'),
    env.DB.prepare('INSERT INTO site_history (name, json, at, by_email, message) VALUES (?, ?, ?, ?, ?)').bind('releases', JSON.stringify(old.releases), t, 'sync', `Add Spotify link to ${names}`),
  ]);
  console.log('spotify link for', names);
}
// Todos los archivos de assets/: los de la web publicada + los subidos (KV), sin los borrados
async function fileList(env) {
  const files = {};
  for (const [name, f] of Object.entries(STATIC_FILES)) files[name] = { v: f.v, size: f.size };
  const rows = (await env.DB.prepare('SELECT name, size, updated_at, deleted FROM site_files').all()).results;
  for (const r of rows) {
    if (r.deleted) delete files[r.name];
    else files[r.name] = { v: r.updated_at.toString(36), size: r.size };
  }
  return files;
}
async function serveData(key, req, env) {
  const row = await env.DB.prepare('SELECT json, version FROM site_data WHERE name = ?').bind(key).first();
  const etag = `"${key}-${row?.version ?? 0}"`;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag, 'X-Content-Type-Options': 'nosniff' };
  if (req.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === 'HEAD' ? null : (row?.json ?? '[]'), { headers });
}
/* Páginas públicas (portada, catálogo, release): los datos y el aviso van ya dentro del HTML y la portada grande se pide
   desde la primera línea, sin esperar a tres peticiones más. Si la base de datos falla, sale la página normal (que pide
   los datos ella misma). */
const BOOT_PAGES = { '/': 'home', '/catalogue': 'catalogue', '/release': 'release' };
const ownFile = f => typeof f === 'string' && /^[\w-][\w.-]{0,70}$/.test(f);
const coverSet = f => `/assets/s-${f}.webp 320w, /assets/m-${f}.webp 640w, /assets/${f} 1000w`;
// (los mismos «sizes» que la portada grande en index.html y release.html: si no coinciden, se bajaría dos veces)
const HERO_SIZES = { home: '(max-width: 640px) 180px, min(620px, max(350px, calc((100vh - 170px) * .8)))', release: '(max-width: 640px) 180px, min(600px, calc(100vh - 240px))' };
const PHONE = /iPhone|Android.+Mobile|Mobile.+Firefox/i;
async function servePage(kind, req, env, url) {
  const plain = new Request(url, { method: 'GET' });   // (sin If-None-Match: la huella de aquí no es la del archivo)
  const [page, rows] = await Promise.all([
    env.ASSETS.fetch(plain),
    env.DB.batch([env.DB.prepare("SELECT name, json, version FROM site_data WHERE name IN ('releases', 'mixtapes', 'playlists')"),
      env.DB.prepare("SELECT value FROM panel_settings WHERE key = 'site_notice'")]).catch(e => { console.error('boot', e); return null; }),
  ]);
  if (page.status !== 200 || !rows) return page;
  const d = {}, vers = [];
  for (const r of rows[0].results) { d[r.name] = parse(r.json); vers.push(r.name[0] + r.version); }
  if (!Array.isArray(d.releases) || !d.releases.length) return page;
  const notice = noticeOut(rows[1].results[0]);
  const headers = new Headers(page.headers);
  headers.set('Cache-Control', 'no-cache');
  headers.delete('Content-Length');
  const etag = `W/"${(page.headers.get('ETag') || '').replace(/[^\w-]/g, '')}-${vers.sort().join('')}-${notice.v}"`;
  headers.set('ETag', etag);
  if (req.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  if (req.method === 'HEAD') return new Response(null, { headers });
  const boot = { notice }, q = url.searchParams;
  let cover = '';
  if (kind === 'home') {
    boot.releases = d.releases.slice(0, 9).concat(d.releases.slice(9).map(r => ({ image: r.image, color: r.color })));   // (el resto: solo la portada y su color, para el muro de Demos: el mismo color = la misma portada)
    boot.mixtapes = (d.mixtapes || []).slice(0, 8); boot.playlists = d.playlists || [];
    cover = d.releases[0].image;
  } else if (kind === 'catalogue') { boot.releases = d.releases; boot.mixtapes = d.mixtapes || []; }
  else {
    const mix = q.get('mix'), id = mix || q.get('id'), list = (mix ? d.mixtapes : d.releases) || [];
    let i = list.findIndex(r => r.id === id);
    if (i < 0 && !mix) i = list.findIndex(r => Array.isArray(r.aliases) && r.aliases.includes(id));
    boot[mix ? 'mixtapes' : 'releases'] = list.map((r, k) => k === i || k === 0 ? r : { id: r.id });
    cover = (list[i] || (id ? null : list[0]))?.image;
  }
  const js = JSON.stringify(boot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const head = `<script>window.HZ_BOOT=${js}</script>` +
    (!ownFile(cover) ? '' : `<link rel="preload" as="image" fetchpriority="high" ${PHONE.test(req.headers.get('User-Agent') || '')
      ? `href="/assets/m-${cover}.webp"`   // (el móvil aún no sabe su ancho al leer esta línea y elegiría la portada grande: se le da ya elegida)
      : `imagesrcset="${coverSet(cover)}" imagesizes="${HERO_SIZES[kind]}"`}>`);
  return new HTMLRewriter().on('meta[name="viewport"]', { element(e) { e.after(head, { html: true }); } }).transform(new Response(page.body, { headers }));
}
async function serveFile(name, req, env) {
  const obj = await env.FILES.getWithMetadata('f/' + name, { type: 'arrayBuffer' });
  if (!obj.value) {          // no se ha subido: el de la web publicada (o 404)
    const res = await env.ASSETS.fetch(req);
    if (PROTECTED[name] && res.ok) { const h = new Headers(res.headers); h.set('Cache-Control', FIXED_CACHE); return new Response(res.body, { status: res.status, headers: h }); }
    // copia ligera de una portada (s-… / m-….webp) que aún no existe: la original, con poca caché (la copia se crea sola en unas horas)
    const light = res.status === 404 && name.match(/^[sm]-([\w-][\w.-]*\.(?:jpe?g|png|webp))\.webp$/i);
    if (!light) return res;
    const full = await serveFile(light[1], new Request(new URL('/assets/' + light[1], req.url), { method: req.method }), env);
    if (!full.ok) return full;
    const h = new Headers(full.headers); h.set('Cache-Control', 'public, max-age=600');
    return new Response(full.body, { status: full.status, headers: h });
  }
  const data = obj.value, size = data.byteLength, meta = obj.metadata || {};
  const headers = new Headers({
    'Content-Type': meta.type || TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream',
    'Cache-Control': PROTECTED[name] ? FIXED_CACHE : 'public, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    ETag: `"${meta.at || size}"`,
  });
  if (req.headers.get('If-None-Match') === headers.get('ETag')) return new Response(null, { status: 304, headers });
  // Safari (iPhone) necesita poder pedir trozos del audio
  const range = (req.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(req.method === 'HEAD' ? null : data.slice(start, end + 1), { status: 206, headers });
  }
  headers.set('Content-Length', String(size));
  return new Response(req.method === 'HEAD' ? null : data, { headers });
}

/* ¿"after" es "before" con algunos elementos quitados (sin cambiar nada más)? */
function onlyRemoved(after, before) {
  let i = 0;
  for (const b of before) if (i < after.length && JSON.stringify(after[i]) === JSON.stringify(b)) i++;
  return i === after.length;
}
function assetRefs(d) {
  const refs = new Map();
  const add = (f, sec) => { if (typeof f === 'string' && f) { if (!refs.has(f)) refs.set(f, new Set()); refs.get(f).add(sec); } };
  for (const r of d.releases) add(r?.image, 'releases');
  for (const m of d.mixtapes) { add(m?.image, 'radio'); add(m?.preview, 'radio'); }
  for (const p of d.playlists) add(p?.image, 'playlists');
  return refs;
}
/* Revisa un cambio de alguien que no es owner contra su rol, lista por lista y archivo por archivo. */
function checkChange(s, old, next, uploads, removes) {
  for (const [k, d] of Object.entries(DATA)) {
    if (!d.sec || JSON.stringify(next[k]) === JSON.stringify(old[k])) continue;
    if (next[k].length < old[k].length) need(s, d.sec, 'delete');
    if (!onlyRemoved(next[k], old[k])) need(s, d.sec, 'edit');
  }
  if (JSON.stringify(next.ignore) !== JSON.stringify(old.ignore)) {
    const key = x => JSON.stringify(x), a = new Set(next.ignore.map(key)), b = new Set(old.ignore.map(key));
    const secOf = x => (x?.kind || (/mixtape/i.test(x?.title || '') ? 'mixtape' : 'release')) === 'mixtape' ? 'radio' : 'releases';
    for (const x of [...next.ignore.filter(x => !b.has(key(x))), ...old.ignore.filter(x => !a.has(key(x)))]) need(s, secOf(x), 'delete');
  }
  const oldRefs = assetRefs(old), newRefs = assetRefs(next);
  for (const f of uploads) {
    if (PROTECTED[f]) { need(s, PROTECTED[f], 'edit'); continue; }
    const secs = [...(newRefs.get(f) || [])];
    if (!secs.length) throw new HttpError(403, `You can’t upload ${f}.`);
    if (!secs.some(sec => can(s, sec, 'edit'))) need(s, secs[0], 'edit');
  }
  for (const f of removes) {
    const secs = [...(oldRefs.get(f) || [])];
    if (PROTECTED[f] || !secs.length || newRefs.has(f)) throw new HttpError(403, `You can’t delete ${f}.`);
    if (!secs.some(sec => can(s, sec, 'edit') || can(s, sec, 'delete'))) need(s, secs[0], 'delete');
  }
}

/* Seguridad: lo que se publica en la web (panel o sincronización con SoundCloud) se limpia: enlaces solo http(s),
   imágenes solo nombres de archivo o https, colores #hex y textos sin < > " (no se puede colar HTML en la web). */
function cleanSite(k, v) {
  if (typeof v === 'string') {
    const t = v.trim();
    if (/(^|_)(link|url|href)$/i.test(k)) return /^https?:\/\/[^\s"'<>]+$/i.test(t) ? t : '';
    if (/^(image|preview|cover|audio)$/i.test(k)) return /^(https:\/\/[^\s"'<>]+|(\.?\/)?(?!.*\.\.)[\w\/.-]{1,200})$/i.test(t) ? t : '';
    if (k === 'color') return /^#[0-9a-f]{3,8}$/i.test(t) ? t : '';
    return v.replace(/</g, '\u2039').replace(/>/g, '\u203a').replace(/"/g, '\u201d').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  }
  if (Array.isArray(v)) return v.map(x => cleanSite(k, x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, cleanSite(kk, vv)]));
  return v;
}

const RELEASE_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
/* Publicar: un cambio = listas nuevas + archivos subidos + archivos que ya no se usan. */
async function publish(req, env, s) {
  if (!s.sync && !anyCan(s, 'edit') && !anyCan(s, 'delete')) throw new HttpError(403, 'You can only view.');
  let form;
  try { form = await req.formData(); } catch { throw new HttpError(400, 'Invalid request.'); }
  const meta = parse(form.get('meta')) || {};
  const old = await readData(env);
  if (Number(meta.base) !== old.version) throw new HttpError(409, 'Someone published at the same time. Try again.');
  const next = { ...old }, changed = [];
  for (const k of Object.keys(DATA)) {
    if (!(meta.lists && k in meta.lists)) continue;
    let v = meta.lists[k];
    if (!Array.isArray(v) || v.some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw new HttpError(400, `${DATA[k].file} is not a valid list.`);
    v = v.map(x => cleanSite('', x));
    if (JSON.stringify(v).length > 1_000_000) throw new HttpError(400, `${DATA[k].file} is too big.`);
    if (JSON.stringify(v) !== JSON.stringify(old[k])) { next[k] = v; changed.push(k); }
  }
  if (!next.releases.length) throw new HttpError(400, 'The site needs at least one release.');
  const uploads = [];
  for (const [field, f] of form.entries()) {
    if (!field.startsWith('file:') || typeof f === 'string') continue;
    const name = field.slice(5), ext = name.split('.').pop().toLowerCase();
    if (!FILE_NAME.test(name) || !TYPES[ext]) throw new HttpError(400, `Invalid file name: ${name}`);
    if (f.size > MAX_FILE) throw new HttpError(400, `${name} is too big (max 25 MB).`);
    uploads.push({ name, type: TYPES[ext], data: await f.arrayBuffer() });
  }
  const files = await fileList(env);
  const removes = [...new Set(Array.isArray(meta.remove) ? meta.remove : [])].filter(n => typeof n === 'string' && FILE_NAME.test(n) && files[n] && !uploads.some(u => u.name === n));
  if (!s.owner) checkChange(s, old, next, uploads.map(u => u.name), removes);
  if (!changed.length && !uploads.length && !removes.length) return json({ unchanged: true, version: old.version });

  const t = now(), version = old.version + 1, who = s.sync ? 'sync' : s.email, message = clean(meta.message, 300) || 'Changed the site';
  for (const u of uploads) await env.FILES.put('f/' + u.name, u.data, { metadata: { type: u.type, at: t } });
  // la versión sube SOLO si nadie ha publicado desde que se leyó; si no, el INSERT de detrás choca (la clave ya existe)
  // y se deshace todo el lote: dos publicaciones a la vez ya no se pisan (antes la segunda borraba la primera)
  const q = [env.DB.prepare(`UPDATE site_meta SET v = ? WHERE k = 'version' AND v = ?`).bind(version, old.version),
    env.DB.prepare(`INSERT INTO site_meta (k, v) SELECT 'version', 0 WHERE changes() = 0`)];
  for (const k of changed) {
    const body = JSON.stringify(next[k], null, 2) + '\n';
    q.push(env.DB.prepare('INSERT INTO site_data (name, json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by').bind(k, body, version, t, who));
    q.push(env.DB.prepare('INSERT INTO site_history (name, json, at, by_email, message) VALUES (?, ?, ?, ?, ?)').bind(k, JSON.stringify(old[k]), t, who, message));
  }
  for (const u of uploads) q.push(env.DB.prepare('INSERT INTO site_files (name, type, size, updated_at, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(name) DO UPDATE SET type = excluded.type, size = excluded.size, updated_at = excluded.updated_at, deleted = 0').bind(u.name, u.type, u.data.byteLength, t));
  for (const n of removes) q.push(env.DB.prepare('INSERT INTO site_files (name, updated_at, deleted) VALUES (?, ?, 1) ON CONFLICT(name) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at').bind(n, t));
  // link del release cambiado en el panel (id → otro id): lo que cuelga del id viejo pasa al nuevo
  for (const rn of (Array.isArray(meta.renames) ? meta.renames : []).slice(0, 20)) {
    const from = String(rn?.from || ''), to = String(rn?.to || '');
    if (!RELEASE_ID.test(from) || !RELEASE_ID.test(to) || from === to) continue;
    if (!old.releases.some(r => r.id === from) || !next.releases.some(r => r.id === to && (r.aliases || []).includes(from))) continue;
    if (await env.DB.prepare('SELECT 1 FROM sc_gates WHERE release_id = ?').bind(to).first()) throw new HttpError(409, `The link ${to} already has download data. Choose another link.`);
    for (const tb of ['sc_gates', 'sc_unlocks', 'sc_actions', 'sc_downloads']) q.push(env.DB.prepare(`UPDATE ${tb} SET release_id = ? WHERE release_id = ?`).bind(to, from));
  }
  q.push(env.DB.prepare('INSERT INTO panel_audit (at, email, name, action, detail) VALUES (?, ?, ?, ?, ?)').bind(t, s.email, s.name || '', message, `v${version}`));
  try { await env.DB.batch(q); }
  catch (e) { if (/UNIQUE|constraint/i.test(e.message)) throw new HttpError(409, 'Someone published at the same time. Try again.'); throw e; }
  for (const n of removes) await env.FILES.delete('f/' + n);
  return json({ version });
}

/* nombre de la cuenta de Google de cada uno (última sesión); se saltan los que son solo el principio del email */
async function googleNames(DB) {
  const ns = (await DB.prepare("SELECT email, name FROM panel_sessions WHERE name IS NOT NULL AND name <> '' AND name <> substr(email, 1, instr(email, '@') - 1) ORDER BY created_at").all()).results, names = Object.fromEntries(ns.map(r => [r.email, r.name]));
  return names;
}

/* ---------------- Equipo (solo owners) ---------------- */
async function team(req, env, s, p) {
  if (!s.owner || s.sync) throw new HttpError(403, 'Only owners can manage the team.');
  const m = req.method, url = new URL(req.url), DB = env.DB;
  const body = m === 'POST' ? parse(await req.text()) || {} : null;
  if (p === '/api/team' && m === 'GET') {
    const [members, roles] = await Promise.all([
      DB.prepare(`SELECT m.email, m.label, m.mail, m.push, m.perms, m.forms, COALESCE(p.color, m.color) AS color, m.name, COALESCE(${AVATAR_SQL}, m.picture) AS picture, p.soundcloud, m.added_at, m.last_login, m.last_seen FROM panel_members m LEFT JOIN panel_profiles p ON p.email = m.email ORDER BY m.added_at`).all(),
    ]);
    for (const x of members.results) { const f = parse(x.forms); x.perms = normPerms(parse(x.perms)); x.forms = f && typeof f === 'object' ? f : {}; }
    const profs = (await DB.prepare(`SELECT p.email, ${AVATAR_SQL} AS picture, p.color FROM panel_profiles p`).all()).results, pics = Object.fromEntries(profs.map(r => [r.email, r.picture])), cols = Object.fromEntries(profs.map(r => [r.email, r.color]));
    // nombre de cada owner: el de su cuenta de Google (última sesión), no el del email
    const names = await googleNames(DB);
    return json({ owners: owners(env), ownerNames: Object.fromEntries(owners(env).map(e => [e, names[e] || ''])), ownerPics: Object.fromEntries(owners(env).map(e => [e, pics[e] || ''])), ownerColors: Object.fromEntries(owners(env).map(e => [e, cols[e] || ''])), sections: await sections(env), members: members.results });
  }
  if (p === '/api/team/audit' && m === 'GET') {
    // historial completo, de 100 en 100 (before = id del último que ya se ve), de todos o de una persona
    const email = String(url.searchParams.get('email') || '').toLowerCase();
    const before = Number(url.searchParams.get('before')) || 9e15;
    const rows = email
      ? (await DB.prepare('SELECT a.id, a.at, a.email, COALESCE(m.label, (SELECT ps.name FROM panel_sessions ps WHERE ps.email = a.email AND length(ps.name) > 0 ORDER BY ps.created_at DESC LIMIT 1), a.name) AS name, COALESCE(p.color, m.color) AS color, a.action, a.detail FROM panel_audit a LEFT JOIN panel_members m ON m.email = a.email LEFT JOIN panel_profiles p ON p.email = a.email WHERE a.email = ? AND a.id < ? ORDER BY a.id DESC LIMIT 101').bind(email, before).all()).results
      : (await DB.prepare('SELECT a.id, a.at, a.email, COALESCE(m.label, (SELECT ps.name FROM panel_sessions ps WHERE ps.email = a.email AND length(ps.name) > 0 ORDER BY ps.created_at DESC LIMIT 1), a.name) AS name, COALESCE(p.color, m.color) AS color, a.action, a.detail FROM panel_audit a LEFT JOIN panel_members m ON m.email = a.email LEFT JOIN panel_profiles p ON p.email = a.email WHERE a.id < ? ORDER BY a.id DESC LIMIT 101').bind(before).all()).results;
    // todo el equipo (owners y miembros, hayan entrado o no) + quien aparezca en el registro
    const members = (await DB.prepare('SELECT email, COALESCE(label, name) AS name FROM panel_members').all()).results;
    const seen = (await DB.prepare('SELECT a.email, (SELECT name FROM panel_audit x WHERE x.email = a.email ORDER BY x.id DESC LIMIT 1) AS name FROM panel_audit a GROUP BY a.email').all()).results;
    const map = new Map();
    const gn = await googleNames(DB);
    for (const e of owners(env)) map.set(e, { email: e, name: gn[e] || seen.find(x => x.email === e)?.name || '', owner: true });
    for (const m of members) map.set(m.email, { email: m.email, name: m.name || '' });
    for (const x of seen) if (!map.has(x.email) && x.email !== 'sync@github') map.set(x.email, { email: x.email, name: x.name || '' });
    if (seen.some(x => x.email === 'sync@github')) map.set('sync@github', { email: 'sync@github', name: 'Sync SoundCloud' });
    const people = [...map.values()];
    return json({ items: rows.slice(0, 100), more: rows.length > 100, people });
  }
  if (p === '/api/team/members' && m === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 120) throw new HttpError(400, 'That email is not valid.');
    if (owners(env).includes(email)) throw new HttpError(400, 'That account is already an owner.');
    const exists = await DB.prepare('SELECT email FROM panel_members WHERE email = ?').bind(email).first();
    const label = 'label' in body ? clean(body.label, 40) : undefined;
    const color = /^#[0-9a-f]{6}$/i.test(body.color || '') ? body.color.toLowerCase() : null;
    if ('soundcloud' in body) {
      const cur = await DB.prepare('SELECT soundcloud FROM panel_profiles WHERE email = ?').bind(email).first();
      if ((normSc(body.soundcloud) || null) !== (cur?.soundcloud || null)) await setSoundcloud(env, email, body.soundcloud);
    }
    // acceso a Mail: solo una persona a la vez (además de los owners)
    if ('mail' in body && exists) {
      const on = body.mail ? 1 : 0, cur = await DB.prepare('SELECT mail FROM panel_members WHERE email = ?').bind(email).first();
      if (on !== (cur?.mail || 0)) {
        if (on) { const other = await DB.prepare('SELECT email, COALESCE(label, name, email) AS n FROM panel_members WHERE mail = 1 AND email != ?').bind(email).first(); if (other) throw new HttpError(409, `${other.n} already has Mail. Turn it off for them first.`); }
        await DB.prepare('UPDATE panel_members SET mail = ? WHERE email = ?').bind(on, email).run();
        await audit(env, s, `${on ? 'Gave' : 'Removed'} Mail access ${on ? 'to' : 'from'} ${email}`);
      }
    }
    // avisos al móvil (la app de HORIZON): el owner decide quién; al quitarlo, sus móviles dejan de recibirlos
    if ('push' in body && exists) {
      const on = body.push ? 1 : 0, cur = await DB.prepare('SELECT push FROM panel_members WHERE email = ?').bind(email).first();
      if (on !== (cur?.push || 0)) {
        await DB.prepare('UPDATE panel_members SET push = ? WHERE email = ?').bind(on, email).run();
        if (!on) await DB.prepare('DELETE FROM push_subs WHERE email = ?').bind(email).run();
        await audit(env, s, `${on ? 'Gave' : 'Removed'} phone notifications ${on ? 'to' : 'from'} ${email}`);
      }
    }
    const acc = body.access && typeof body.access === 'object' ? accessFrom(body.access) : null;
    if (!exists) {
      await DB.prepare('INSERT INTO panel_members (email, label, color, perms, forms, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(email, label || null, color, acc?.perms || '{}', acc?.forms || '{}', s.email, now()).run();
      await audit(env, s, `Added ${email}${label ? ' (' + label + ')' : ''} to the team`);
      return json({ ok: true });
    }
    if (label !== undefined) await DB.prepare('UPDATE panel_members SET label = ? WHERE email = ?').bind(label || null, email).run();
    // el color que pone el owner es el que se ve (también por encima del que eligiera la persona)
    if (color) await DB.batch([DB.prepare('UPDATE panel_members SET color = ? WHERE email = ?').bind(color, email), DB.prepare('UPDATE panel_profiles SET color = ? WHERE email = ?').bind(color, email)]);
    if (acc) {
      const cur = await DB.prepare('SELECT perms, forms FROM panel_members WHERE email = ?').bind(email).first();
      if (JSON.stringify(normPerms(parse(cur?.perms))) !== acc.perms || (cur?.forms || '{}') !== acc.forms) {
        await DB.prepare('UPDATE panel_members SET perms = ?, forms = ? WHERE email = ?').bind(acc.perms, acc.forms, email).run();
        await audit(env, s, `Changed the permissions of ${email}`);
      }
    }
    return json({ ok: true });
  }
  if (p === '/api/team/members' && m === 'DELETE') {
    const email = String(url.searchParams.get('email') || '').toLowerCase();
    const r = await DB.prepare('DELETE FROM panel_members WHERE email = ?').bind(email).run();
    if (!r.meta.changes) throw new HttpError(404, 'That person was no longer on the team.');
    await DB.prepare('DELETE FROM panel_sessions WHERE email = ?').bind(email).run();
    await DB.prepare('DELETE FROM push_subs WHERE email = ?').bind(email).run();
    await audit(env, s, `Removed ${email} from the team`);
    return json({ ok: true });
  }
  if (p === '/api/team/sections' && m === 'POST') {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(id => SECTIONS.some(x => x.id === id));
    await DB.prepare("INSERT INTO panel_settings (key, value) VALUES ('section_order', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(ids)).run();
    return json({ ok: true, sections: await sections(env) });
  }
  throw new HttpError(404, 'Not found.');
}

/* ---------------- Correo (aviso al Gmail de Horizon) ----------------
   Usa el correo de Cloudflare (Email Routing) con el binding MAIL. Si no está configurado, no se envía nada. */
function mailer(env) {
  if (!env.MAIL || !env.MAIL_TO) return null;
  return async (subject, html) => {
    const from = env.MAIL_FROM || 'contracts@horizonrcrds.com';
    const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
    const raw = [
      `From: HORIZON RCRDS <${from}>`, `To: ${env.MAIL_TO}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
      `Message-ID: <${crypto.randomUUID()}@horizonrcrds.com>`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
      b64(`<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html}</div>`).replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n');
    await env.MAIL.send(new EmailMessage(from, env.MAIL_TO, raw));
  };
}

/* ---------------- API ---------------- */
async function api(req, env, p, ctx) {
  const url = new URL(req.url);
  // Mismo origen siempre (la web y el panel están en el mismo dominio): se rechazan peticiones de otras webs
  const origin = req.headers.get('Origin');
  if (origin && origin !== new URL(req.url).origin && !(env.DEV_LOGIN === '1' && isDevOrigin(origin))) throw new HttpError(403, 'Origin not allowed.');
  if (p === '/api/auth/config' && req.method === 'GET') return json({ clientId: env.GOOGLE_CLIENT_ID || '', dev: env.DEV_LOGIN === '1' });
  await ensureSchema(env);
  const area = a => (a === 'admin' ? 'admin' : 'team');
  if (p === '/api/auth/login' && req.method === 'POST') {
    const b = parse(await req.text()) || {};
    return json(await startSession(env, await verifyGoogle(b.credential, env), area(b.area)));
  }
  // Entrar con un código por email (para quien no usa Google: Outlook, iCloud…). Solo emails del equipo.
  if (p === '/api/auth/email/start' && req.method === 'POST') {
    const b = parse(await req.text()) || {};
    const email = String(b.email || '').trim().toLowerCase(), ar = area(b.area);
    if (!EMAIL.test(email)) throw new HttpError(400, 'Write a valid email.');
    const who = await resolve(env, email);
    // misma respuesta tenga acceso o no (no se revela quién está en el equipo)
    if (who && !(ar === 'admin' && !who.owner)) {
      const old = await env.DB.prepare('SELECT sent_at, lock_until, day_at, day_n FROM panel_email_codes WHERE email = ?').bind(email).first();
      // como mucho un código por minuto, 8 al día, y nada mientras está bloqueado (5 fallos = 30 min)
      const newDay = !old || now() - (old.day_at || 0) > 864e5, dayN = newDay ? 0 : old.day_n || 0;
      if ((!old || now() - old.sent_at > 60e3) && !(old?.lock_until > now()) && dayN < 8) {
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
        await env.DB.prepare('INSERT INTO panel_email_codes (email, hash, area, expires_at, tries, sent_at, lock_until, day_at, day_n) VALUES (?, ?, ?, ?, 0, ?, 0, ?, ?) ON CONFLICT(email) DO UPDATE SET hash = excluded.hash, area = excluded.area, expires_at = excluded.expires_at, tries = 0, sent_at = excluded.sent_at, day_at = excluded.day_at, day_n = excluded.day_n')
          .bind(email, await sha256(email + ':' + code), ar, now() + 10 * 60e3, now(), newDay ? now() : old.day_at, dayN + 1).run();
        try { await loginCodeMail(env, email, code, ar); }
        catch (e) { console.error('login code', e); throw new HttpError(502, 'The code could not be sent. Try again in a minute.'); }
      }
    }
    return json({ ok: true });
  }
  if (p === '/api/auth/email/verify' && req.method === 'POST') {
    const b = parse(await req.text()) || {};
    const email = String(b.email || '').trim().toLowerCase(), code = String(b.code || '').replace(/\D/g, ''), ar = area(b.area);
    const row = await env.DB.prepare('SELECT * FROM panel_email_codes WHERE email = ?').bind(email).first();
    if (!row || !row.hash || row.expires_at < now() || row.tries >= 5 || row.lock_until > now()) {
      // (la fila se queda: guarda el bloqueo y el contador del día)
      if (row) await env.DB.prepare("UPDATE panel_email_codes SET hash = '', expires_at = 0 WHERE email = ?").bind(email).run();
      throw new HttpError(400, row?.lock_until > now() ? 'Too many wrong codes. Try again in 30 minutes.' : 'That code has expired. Ask for a new one.');
    }
    if (code.length !== 6 || await sha256(email + ':' + code) !== row.hash) {
      const lock = row.tries + 1 >= 5 ? now() + 30 * 60e3 : 0;
      await env.DB.prepare('UPDATE panel_email_codes SET tries = tries + 1, lock_until = MAX(lock_until, ?) WHERE email = ?').bind(lock, email).run();
      throw new HttpError(400, lock ? 'Too many wrong codes. Try again in 30 minutes.' : 'That code is not correct.');
    }
    await env.DB.prepare("UPDATE panel_email_codes SET hash = '', expires_at = 0, tries = 0 WHERE email = ?").bind(email).run();
    const m = await env.DB.prepare('SELECT name, picture FROM panel_members WHERE email = ?').bind(email).first();
    return json(await startSession(env, { email, name: clean(m?.name || email.split('@')[0], 80), picture: m?.picture || '' }, ar));
  }
  // Solo para probar en el ordenador (wrangler dev con DEV_LOGIN=1): entrar sin Google
  if (p === '/api/auth/dev' && req.method === 'POST') {
    if (env.DEV_LOGIN !== '1') throw new HttpError(404, 'Not found.');   // DEV_LOGIN solo existe en .dev.vars (local)
    const b = parse(await req.text()) || {};
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL.test(email)) throw new HttpError(400, 'Invalid email.');
    return json(await startSession(env, { email, name: clean(b.name || email.split('@')[0], 80), picture: '' }, area(b.area)));
  }
  if (p.startsWith('/api/public/sign/')) { const r = await signApi(req, env, url, mailer(env), ctx); return r instanceof Response ? r : json(r); }   // firma de contratos (enlace privado)
  const av = p.match(/^\/api\/public\/avatar\/([a-f0-9]{32})$/);
  if (av) {
    const f = await env.FILES.getWithMetadata('avatars/' + av[1], { type: 'arrayBuffer' });
    if (!f.value) throw new HttpError(404, 'Not found.');
    return new Response(f.value, { headers: { 'Content-Type': f.metadata?.type || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  }
  if (p === '/api/sc/login' || p === '/api/sc/callback') return await scOauth(req, env, url);   // cadena de SoundCloud (OAuth del artista)
  if (p.startsWith('/api/public/download/')) { const r = await chainPublic(req, env, url); return r instanceof Response ? r : json(r); }   // download gate (sin sesión)
  if (p.startsWith('/api/hooks/gform/') && req.method === 'POST') return json(await gformHook(req, env, url, ctx));   // Google Forms ↔ web
  if (p === '/api/hooks/discord-calendar' && req.method === 'POST') {   // #horizon-calendar (bot de Discord) → Calendar
    // se contesta al bot al momento y el calendario se pone al día por detrás: si el bot termina su turno antes,
    // Cloudflare cancelaba la petición a medias (salía «canceled») y la fecha podía no llegar
    if ((req.headers.get('cf-connecting-ip') && env.DEV_LOGIN !== '1') || req.headers.get('x-horizon-bot') !== '1') throw new HttpError(404, 'Not found.');
    const body = await req.text(), copy = new Request(req.url, { method: 'POST', headers: req.headers, body });
    const job = discordCalendarHook(copy, env).catch(e => console.error('discord calendar', e));
    if (ctx?.waitUntil) { ctx.waitUntil(job); return json({ ok: true, queued: true }); }
    return json(await job);
  }
  // portada de un pre-save (la misma que ya es pública en too.fm): sin sesión, porque el <img> del panel no lleva la sesión
  if (p.startsWith('/api/calendar/cover/') && req.method === 'GET') return calendarCover(env, p.slice(20));
  if (p === '/api/hooks/discord-presave' && req.method === 'POST') {   // pre-save publicado por el bot → portada en Calendar y correo «releases next week» a los artistas
    const r = await presaveHook(req, env);
    await runReleaseMails(env).catch(e => console.error('release mails', e));
    return json(r);
  }   // pre-save publicado por el bot → portada en Calendar
  if (p === '/api/visit' && req.method === 'POST') { const body = (await req.text()).slice(0, 300), job = countVisit(req, env, body).catch(e => console.error('visit', e)); ctx?.waitUntil ? ctx.waitUntil(job) : await job; return new Response(null, { status: 204 }); }   // contador de visitas (sin sesión)
  if (p === '/api/public/notice' && req.method === 'GET') return json(await siteNotice(env));   // aviso de arriba de la web (sin sesión)
  if (p === '/api/public/stream') return json(await streamPublic(req, env));   // página /stream: mandar un track a la cola del directo
  if (p.startsWith('/api/public/')) return json(await publicFormsApi(req, env, url, ctx));   // formularios públicos (sin sesión)
  const s = await session(req, env);
  // aviso de arriba de la web: solo los owners lo cambian
  if (p === '/api/notice' && req.method === 'POST') {
    if (!s.owner || s.sync) throw new HttpError(403, 'Only owners can change the site message.');
    const b = await req.json().catch(() => ({}));
    const one = (v, n) => String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
    const v = { on: !!b.on, title: one(b.title, 80), text: one(b.text, 220) };
    if (v.on && !v.title && !v.text) throw new HttpError(400, 'Write the message first.');
    v.v = Date.now();   // (cada cambio vuelve a salir aunque alguien hubiera cerrado el anterior)
    await env.DB.prepare("INSERT INTO panel_settings (key, value) VALUES ('site_notice', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(v)).run();
    await audit(env, s, v.on ? 'Site message on' : 'Site message off', [v.title, v.text].filter(Boolean).join(' — ').slice(0, 200));
    return json(v);
  }
  if (p === '/api/auth/me' && req.method === 'GET') { const [n, secs] = await Promise.all([formsCount(env, s), sections(env)]); return json({ user: { ...userOut(s), formsCount: n }, sections: secs }); }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    if (!s.sync) await env.DB.batch([env.DB.prepare('DELETE FROM panel_sessions WHERE hash = ?').bind(s.hash), env.DB.prepare('UPDATE panel_presence SET at = 0 WHERE email = ?').bind(s.email)]);
    return json({ ok: true });
  }
  // ¿ha cambiado algo? (el panel lo pregunta cada pocos segundos: versión de la web, historial y equipo)
  if (p === '/api/live' && req.method === 'GET') {
    const DB = env.DB;
    // una sola pregunta para todo: el panel solo pide lo demás (contratos…) cuando cambia su huella
    const [v, a, m, c, un, rp, on] = await Promise.all([
      DB.prepare("SELECT v FROM site_meta WHERE k = 'version'").first(),
      DB.prepare('SELECT MAX(id) id FROM panel_audit').first(),
      DB.prepare("SELECT COUNT(*) n, MAX(COALESCE(added_at, 0)) a, GROUP_CONCAT(COALESCE(perms, '') || COALESCE(forms, '') || COALESCE(color, '') || COALESCE(label, ''), ',') r FROM panel_members").first(),
      DB.prepare(`SELECT (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), 0) || '|' || COALESCE(MAX(signed_at), 0) || '|' || COALESCE(SUM(length(drive_url)), 0) || '|' || COALESCE(SUM(length(status)), 0) FROM contracts) || '|' ||
        (SELECT COUNT(*) || '|' || COALESCE(MAX(signed_at), 0) || '|' || COALESCE(MAX(emailed_at), 0) || '|' || COALESCE(SUM(fails), 0) || '|' || COALESCE(SUM(length(COALESCE(email, '')) + length(COALESCE(label, ''))), 0) FROM contract_signers) || '|' ||
        (SELECT COALESCE(SUM(json_extract(value, '$.at')), 0) FROM panel_settings WHERE key LIKE 'contracts_order_%') AS f`).first().catch(() => null),
      s.sync ? null : formsUnseen(env, s).catch(() => null),
      // huella de las contestaciones (accept/reject/feedback) y Release Forms enviados: cambia cuando alguien del equipo
      // contesta una demo, para que los demás lo vean sin recargar (las respuestas nuevas ya van por «unseen»)
      DB.prepare("SELECT (SELECT COUNT(*) || '|' || COALESCE(MAX(id), 0) || '|' || COALESCE(MAX(at), 0) FROM form_replies) || '|' || (SELECT COUNT(*) || '|' || COALESCE(MAX(at), 0) FROM demo_rf_sent) AS f").first().catch(() => null),
      s.sync ? null : !await botsOn(env) ? false : online(env, s, ['w', 'i', 'z'].includes(url.searchParams.get('st')) ? url.searchParams.get('st') : 'i').catch(() => null),   // quién está conectado
    ]);
    return json({ v: v?.v || 0, audit: a?.id || 0, team: `${m?.n}|${m?.a}|${m?.r || ''}`, ct: c?.f || '', unseen: un, rep: rp?.f || '', online: on || [], bots: on !== false });
  }
  // cierra el panel: su bicho se va ya (si lo tiene abierto en otro sitio, vuelve solo en unos segundos)
  if (p === '/api/live/bye' && req.method === 'POST') { if (!s.sync) await env.DB.prepare('UPDATE panel_presence SET at = 0 WHERE email = ?').bind(s.email).run(); return json({ ok: true }); }   // (la fila se queda: su número es el del bicho)
  // la sala en directo (WebSocket)
  if (p === '/api/live/ws') {
    if (s.sync || req.headers.get('Upgrade') !== 'websocket' || !origin) throw new HttpError(400, 'Not available.');
    if (!await botsOn(env)) throw new HttpError(403, 'The creatures are off.');
    const t = now();
    await env.DB.prepare("INSERT INTO panel_presence (email, at, st) VALUES (?, ?, 'w') ON CONFLICT(email) DO UPDATE SET at = excluded.at").bind(s.email, t).run();
    const row = await env.DB.prepare('SELECT rowid AS id FROM panel_presence WHERE email = ?').bind(s.email).first();
    const h = new Headers(req.headers); h.delete('Authorization'); h.delete('Sec-WebSocket-Protocol'); h.set('x-bot-id', String(row.id)); h.set('x-bot-email', s.email);
    return env.ROOM.get(env.ROOM.idFromName('team')).fetch(new Request(req.url, { headers: h }));
  }
  if (p === '/api/data' && req.method === 'GET') {
    if (!s.sync && !anyCan(s, 'view')) throw new HttpError(403, 'You have no sections yet.');
    // la sincronización con SoundCloud recibe también los números de release del Calendar (los de verdad)
    const cal = s.sync ? (await env.DB.prepare("SELECT cat, artist, title FROM calendar WHERE kind = 'release' AND cat IS NOT NULL AND cat <> ''").all().catch(() => ({ results: [] }))).results : undefined;
    const [data, files] = await Promise.all([readData(env), fileList(env)]);
    return json({ ...data, files, ...(cal ? { calendar: cal } : {}) });
  }
  if (p === '/api/publish' && req.method === 'POST') return publish(req, env, s);
  if (p === '/api/me/avatar') return json(await avatarApi(req, env, s));
  if (p === '/api/me/color') return json(await colorApi(req, env, s));
  if (p === '/api/me/bot') return json(await botApi(req, env, s));
  if (p === '/api/bots') return json(await botsSwitch(req, env, s));
  if (p === '/api/stats' && req.method === 'GET') return json(await statsApi(env, ctx));   // plays y seguidores públicos (Home)
  if (p === '/api/visits' && req.method === 'GET') return json(await visitStats(env, url.searchParams.get('tz')));   // visitas de la web (Home)   // plays y seguidores públicos (Home)
  if (p === '/api/me/soundcloud' && req.method === 'POST') {
    if (s.sync || !s.owner) throw new HttpError(403, 'Only owners can set SoundCloud profiles.');
    const sc = await setSoundcloud(env, s.email, (parse(await req.text()) || {}).url);
    const pf = await env.DB.prepare('SELECT avatar FROM panel_profiles WHERE email = ?').bind(s.email).first();
    return json({ ok: true, soundcloud: sc, picture: pf?.avatar ? avatarUrl(pf.avatar) : '' });
  }
  if (p === '/api/contracts' || p.startsWith('/api/contracts/')) {
    const r = await contractsApi(req, env, s, url, act => can(s, 'contracts', act), action => audit(env, s, action), ctx);
    return r instanceof Response ? r : json(r);
  }
  if (p.startsWith('/api/tracks/')) return json(await tracksApi(req, env, s, url, act => can(s, 'releases', act), ctx));   // estadísticas de cada release
  if (p === '/api/calendar/mails') return json(await releaseMailsApi(req, env, s, act => can(s, 'calendar', act), action => audit(env, s, action)));
  if (p === '/api/calendar' || p.startsWith('/api/calendar/')) return json(await calendarApi(req, env, s, url, act => can(s, 'calendar', act), action => audit(env, s, action), ctx));
  if (p === '/api/forms' || p.startsWith('/api/forms/')) {
    const r = await formsApi(req, env, s, url, action => audit(env, s, action));
    return r instanceof Response ? r : json(r);
  }
  if (p === '/api/chain' || p.startsWith('/api/chain/')) { const r = await chainApi(req, env, s, url, action => audit(env, s, action)); return r instanceof Response ? r : json(r); }
  if (p === '/api/stream' || p.startsWith('/api/stream/')) return json(await streamApi(req, env, s, url, act => can(s, 'stream', act), action => audit(env, s, action), ctx));
  if (p === '/api/team' || p.startsWith('/api/team/')) return team(req, env, s, p);
  if (p === '/api/previews' || p === '/api/previews/pdf') { const r = await previewsApi(req, env, s, url); return r instanceof Response ? r : json(r); }   // vistas previas de lo que ven los artistas (owners)
  if (p.startsWith('/api/push/')) { const r = await pushApi(req, env, s, p); return r.error ? fail(r.status, r.error) : json(r); }   // avisos al móvil (owners)
  if (p.startsWith('/api/mail/')) { const r = await mailApi(req, env, s, url, action => audit(env, s, action)); return r instanceof Response ? r : json(r); }
  throw new HttpError(404, 'Not found.');
}

export default {
  // correo a contact@ / demos@ / contracts@: se decide aquí si es una persona (bandeja, nunca spam) o basura, y se mete en el Gmail
  async email(message, env) { await inboundMail(message, env); },
  // cada 30 min: fotos de SoundCloud del equipo al día
  async scheduled(event, env, ctx) {
    // segundo cron (15 y 45): solo estadísticas de los releases (cada cron tiene su propio límite de peticiones)
    if (event.cron === '15,45 * * * *') { ctx.waitUntil(refreshTracks(env).catch(e => console.error('tracks', e))); return; }
    ctx.waitUntil(refreshScPhotos(env));
    ctx.waitUntil(refreshStats(env).catch(e => console.error('stats', e)));
    ctx.waitUntil(pruneVisitors(env).catch(() => {}));   // visitantes (hash) de hace más de 40 días   // plays y seguidores (Home del panel)
    // permiso de Google siempre listo (dura 50 min; se renueva si le quedan menos de 35): crear un contrato no espera por él
    ctx.waitUntil(horizonToken(env, 35 * 60e3).catch(e => console.error('google token', e.message)).then(() => checkDriveFiles(env)).catch(e => console.error('drive check', e)));
    ctx.waitUntil(fillSpotify(env).catch(e => console.error('spotify fill', e)));
    ctx.waitUntil(streamSweep(env, true).catch(e => console.error('stream sweep', e)));   // Stream: Auto-clean y papelera vieja
    ctx.waitUntil(ensureSchema(env).then(() => runReleaseMails(env)).catch(e => console.error('release mails', e)));   // correos a los artistas (Content / Pre-save / Release day)
    ctx.waitUntil(keepChainTokens(env).then(() => runChainActions(env, 12)).catch(e => console.error('chain actions', e)));   // antes, renovar las sesiones de SoundCloud que están por caducar   // reposts/likes de la cadena que ya toquen (pocos por vuelta: orgánico y dentro del límite)
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith('/api/')) return await api(req, env, p, ctx);
      // enlace personal corto: /r/<código> → su formulario (/forms/<form>?k=<código>)
      const sl = p.match(/^\/r\/([\w-]{10,64})\/?$/);
      if (sl) { await ensureSchema(env); const slug = await shortLinkForm(env, sl[1]); return Response.redirect(`${url.origin}/forms/${slug || 'release-form'}?k=${sl[1]}`, 302); }
      // página pública de cada formulario: /forms/<enlace>
      if (/^\/forms\/[a-z0-9-]+\/?$/.test(p)) return env.ASSETS.fetch(new Request(new URL('/form', url), req));
      // página de firma de cada contrato: /sign/<token>
      if (/^\/sign\/[\w-]{20,64}\/?$/.test(p)) return env.ASSETS.fetch(new Request(new URL('/sign', url), req));
      // vistas previas del panel (Previews): la página de verdad con respuestas de ejemplo
      if (p.startsWith('/preview/')) { const r = await previewPage(env, url); if (r) return r; }
      // página de descarga (download gate): /download/<release>
      if (/^\/download\/[\w-]+\/?$/.test(p) || p === '/download') return env.ASSETS.fetch(new Request(new URL('/download', url), req));
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = p.slice(1);
        if (BOOT_PAGES[p]) return await servePage(BOOT_PAGES[p], req, env, url);
        if (BY_FILE[file]) { await ensureSchema(env); return await serveData(BY_FILE[file], req, env); }
        const a = p.match(/^\/assets\/([\w-][\w.-]{0,80})$/);
        if (a) return await serveFile(decodeURIComponent(a[1]), req, env);
      }
      const res = await env.ASSETS.fetch(req);
      // dirección que no existe (enlace mal escrito, página quitada): la página 404 de la web en vez de una página en blanco
      if (res.status === 404 && (req.method === 'GET' || req.method === 'HEAD') && !p.startsWith('/assets/')) {
        // enlace corto de un formulario: /<enlace> (sin /forms/) → su página, si ese formulario existe
        const fm = p.match(/^\/([a-z0-9-]{1,60})\/?$/);
        if (fm) {
          await ensureSchema(env);
          const f = await env.DB.prepare('SELECT 1 FROM forms WHERE slug = ?').bind(fm[1]).first();
          if (f) return env.ASSETS.fetch(new Request(new URL('/form', url), req));
        }
        const page = await env.ASSETS.fetch(new Request(new URL('/404', url)));
        if (page.ok) return new Response(req.method === 'HEAD' ? null : page.body, { status: 404, headers: page.headers });
      }
      return res;
    } catch (e) {
      if (e instanceof HttpError || e instanceof FormError || e instanceof ContractError || e instanceof CalendarError || e instanceof ChainError || e instanceof MailError || e instanceof TracksError || e instanceof StreamError || e instanceof RelMailError || e instanceof PreviewError) return fail(e.status, e.message);
      console.error(e);
      return fail(500, 'Server error. Please try again.');
    }
  },
};
