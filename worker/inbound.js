/* Correo que llega a contact@, demos@ y contracts@ (Cloudflare Email Routing → este Worker).
   Gmail mandaba a spam a gente real (artistas, 1001tracklists, alguien del team con un mensaje corto). Aquí se decide
   ANTES de que llegue a Gmail, y se mete en el Gmail de Horizon con la decisión tomada:
   - alguien conocido (team, artistas de forms/contratos, alguien a quien ya hemos escrito) → bandeja, nunca spam
   - si no, la IA de Cloudflare (gratis) lee el mensaje: persona escribiendo a Horizon → bandeja, nunca spam (ante la duda: persona);
     venta/promoción/phishing → entra como siempre y Gmail decide (sus filtros mandan esa basura a spam). Nunca empeora nada.
   Si algo falla (IA, Gmail, lo que sea) se reenvía al Gmail como siempre: nunca se pierde nada. */
import { horizonToken } from './gdocs.js';
import { notify } from './push.js';

// modelos vigentes en Workers AI (gratis hasta 10.000 «neurons»/día: de sobra); si el primero falla o lo retiran, el segundo
const AI_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
const MAX_IMPORT = 30 * 1024 * 1024;

// --- leer el mensaje (lo justo para decidir: remitente, asunto y el texto) ---
const latin = b => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };
function decodeWords(s) {   // =?UTF-8?B?...?= / =?UTF-8?Q?...?=
  return String(s || '').replace(/=\?([\w-]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      const bytes = /b/i.test(enc) ? Uint8Array.from(atob(txt), c => c.charCodeAt(0))
        : Uint8Array.from(txt.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), c => c.charCodeAt(0));
      return new TextDecoder(cs, { fatal: false }).decode(bytes);
    } catch { return txt; }
  }).replace(/\?=\s+=\?/g, '');
}
function splitHead(s) { const i = s.search(/\r?\n\r?\n/); return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i).replace(/^\r?\n\r?\n/, '')]; }
function header(head, name) { const m = head.replace(/\r?\n[ \t]+/g, ' ').match(new RegExp('^' + name + ':\\s*(.*)$', 'im')); return m ? m[1].trim() : ''; }
function decodeBody(body, enc, charset) {
  let bytes;
  if (/base64/i.test(enc)) { try { const b = body.replace(/[^A-Za-z0-9+/=]/g, '').slice(0, 40000); bytes = Uint8Array.from(atob(b.slice(0, b.length - (b.length % 4))), c => c.charCodeAt(0)); } catch { return ''; } }
  else if (/quoted-printable/i.test(enc)) bytes = Uint8Array.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), c => c.charCodeAt(0) & 255);
  else bytes = Uint8Array.from(body, c => c.charCodeAt(0) & 255);
  try { return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}
// el texto del mensaje (text/plain; si no hay, el HTML sin etiquetas)
function bodyText(raw, depth = 0) {
  const [head, body] = splitHead(raw);
  const ct = header(head, 'content-type') || 'text/plain', enc = header(head, 'content-transfer-encoding');
  const charset = (ct.match(/charset="?([\w-]+)/i) || [])[1];
  const bnd = (ct.match(/boundary="?([^";]+)"?/i) || [])[1];
  if (/^multipart\//i.test(ct) && bnd && depth < 5) {
    const parts = body.split('--' + bnd).slice(1).filter(p => !p.startsWith('--'));
    const texts = parts.map(p => ({ p, t: header(splitHead(p)[0], 'content-type') || 'text/plain' }));
    const pick = texts.find(x => /^text\/plain/i.test(x.t)) || texts.find(x => /^text\/html/i.test(x.t)) || texts.find(x => /^multipart\//i.test(x.t));
    return pick ? bodyText(pick.p.replace(/^\r?\n/, ''), depth + 1) : '';
  }
  const txt = decodeBody(body, enc, charset);
  return /html/i.test(ct) ? txt.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"') : txt;
}
// solo el principio (cabeceras + texto): con un adjunto grande (audio de una demo) leerlo entero pasaba el límite de CPU del plan gratis
const READ_MAX = 256 * 1024;
export function readMail(bytes) {
  const s = latin(bytes.length > READ_MAX ? bytes.subarray(0, READ_MAX) : bytes), [head] = splitHead(s);
  const from = decodeWords(header(head, 'from'));
  const addr = ((from.match(/<([^>]+)>/) || [])[1] || from).trim().toLowerCase();
  return { from, addr, subject: decodeWords(header(head, 'subject')), to: decodeWords(header(head, 'to')), text: bodyText(s).replace(/\s+/g, ' ').trim().slice(0, 3000) };
}

// --- ¿alguien conocido? ---
async function known(env, addr) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return '';
  const like = '%"' + addr.replace(/[\\%_"]/g, c => '\\' + c) + '"%';
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).first().catch(() => null);
  if (await q('SELECT 1 FROM panel_members WHERE lower(email) = ?', addr)) return 'team';
  if (await q('SELECT 1 FROM panel_sessions WHERE lower(email) = ? LIMIT 1', addr)) return 'team';
  if (await q('SELECT 1 FROM contract_signers WHERE lower(email) = ? OR lower(signer_email) = ? LIMIT 1', addr, addr)) return 'contract';
  if (await q('SELECT 1 FROM contracts WHERE lower(email) = ? OR lower(signer_email) = ? LIMIT 1', addr, addr)) return 'contract';
  if (await q("SELECT 1 FROM form_responses WHERE lower(data) LIKE ? ESCAPE '\\' LIMIT 1", like)) return 'form';
  // alguien a quien ya hemos escrito desde el Gmail de Horizon
  try {
    const tok = await horizonToken(env);
    const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=' + encodeURIComponent(`in:sent to:${addr}`), { headers: { Authorization: 'Bearer ' + tok } });
    if (r.ok && ((await r.json()).messages || []).length) return 'written';
  } catch { /* sin Gmail: lo decide la IA */ }
  return '';
}

// --- la IA: ¿persona escribiendo a Horizon o basura? Ante la duda, persona ---
const PROMPT = `You sort email that arrives at HORIZON RCRDS, an electronic music record label (demos, releases, contracts, DJ mixes).
Answer with ONE word: PERSON or JUNK.
JUNK only when it is CLEARLY one of these:
- someone selling a service: promotion, playlist placement, followers/streams/views, marketing, SEO, PR packages, web design, "partnership" pitches that offer paid services
- newsletters, ads, discounts, sales (Black Friday etc.), automated marketing
- phishing or scams: fake invoices, account/password warnings, prizes, crypto, suspicious links
PERSON for everything else: artists sending demos or music, labels, DJs, promoters, platforms (e.g. 1001tracklists, distributors), questions about releases or contracts, collaboration ideas that are not selling something, replies to our emails, and very short, empty or unclear messages.
If you are not sure, answer PERSON.`;
async function aiVerdict(env, m) {
  if (!env.AI) return { v: 'person', why: 'no AI' };
  const messages = [{ role: 'system', content: PROMPT }, { role: 'user', content: `From: ${m.from}\nSubject: ${m.subject}\n\n${m.text || '(empty)'}` }];
  let last;
  for (const model of AI_MODELS) {
    try {
      const r = await env.AI.run(model, { messages, max_tokens: 5, temperature: 0 });
      const out = String(r?.response ?? r?.choices?.[0]?.message?.content ?? '').trim().toUpperCase();
      if (/JUNK|PERSON/.test(out)) return { v: /^\W*JUNK/.test(out) ? 'junk' : 'person', why: 'AI: ' + out.slice(0, 12) };
      last = new Error('unclear AI answer: ' + out.slice(0, 20));
    } catch (e) { last = e; }
  }
  throw last || new Error('AI failed');
}
export async function sortMail(env, m) {
  const k = await known(env, m.addr);
  if (k) return { v: 'person', why: 'known (' + k + ')' };
  return aiVerdict(env, m);
}

// --- meterlo en el Gmail de Horizon con la decisión ya tomada ---
async function importToGmail(env, bytes, person) {
  const tok = await horizonToken(env);
  // persona: bandeja (Principal) y Gmail no puede mandarlo a spam. Lo demás: entra como siempre y Gmail decide (sus bots ya van a spam;
  // así nunca mandamos nosotros a spam algo legítimo, p. ej. una alerta de Google o Spotify for Artists)
  const meta = { labelIds: person ? ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'] : ['INBOX', 'UNREAD'] };
  const b = 'hz' + crypto.randomUUID().replace(/-/g, '');
  const enc = new TextEncoder();
  const head = enc.encode(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: message/rfc822\r\n\r\n`), tail = enc.encode(`\r\n--${b}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length); body.set(head); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  // neverMarkSpam: Gmail no puede volver a mandarlo a spam (personas)
  const r = await fetch(`https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/import?uploadType=multipart&internalDateSource=dateHeader&neverMarkSpam=${person}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': `multipart/related; boundary=${b}` }, body });
  if (!r.ok) throw new Error('Gmail import ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const id = (await r.json()).id;
  // Gmail ignora UNREAD al importar: se pone después (si fallara, el correo ya está dentro; solo saldría como leído)
  await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/modify`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ addLabelIds: ['UNREAD'] }) }).catch(() => {});
  return id;
}

async function logIt(env, m, v, why, rcpt) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS mail_inbound (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, rcpt TEXT, sender TEXT, subject TEXT, verdict TEXT, why TEXT)').run();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO mail_inbound (at, rcpt, sender, subject, verdict, why) VALUES (?, ?, ?, ?, ?, ?)').bind(Date.now(), rcpt || '', String(m?.from || '').slice(0, 200), String(m?.subject || '').slice(0, 200), v, String(why || '').slice(0, 300)),
      env.DB.prepare('DELETE FROM mail_inbound WHERE id <= (SELECT MAX(id) - 1000 FROM mail_inbound)'),
    ]);
  } catch (e) { console.error('inbound log', e); }
}

export async function inboundMail(message, env) {
  const to = env.MAIL_TO || 'contacthorizonids@gmail.com';
  let m = null;
  try {
    const bytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
    if (bytes.length > MAX_IMPORT) throw new Error('too big for import (' + bytes.length + ' bytes)');
    m = readMail(bytes);
    const d = await sortMail(env, m);
    await importToGmail(env, bytes, d.v === 'person');
    await logIt(env, m, d.v, d.why, message.to);
    // persona (no spam ni publicidad): aviso al móvil de los owners
    if (d.v === 'person') {
      const name = (m.from.replace(/<[^>]*>/, '').replace(/"/g, '').trim() || m.addr).slice(0, 60);
      await notify(env, { title: `✉️ ${name}`, body: (m.subject || '(no subject)').slice(0, 140), tag: 'mail-' + Date.now(), open: 'mail', need: 'mail' }).catch(e => console.error('push', e));
    }
  } catch (e) {
    // pase lo que pase, llega: reenvío normal como antes
    console.error('inbound → forward', e?.message || e);
    await message.forward(to);
    await logIt(env, m, 'forwarded', String(e?.message || e), message.to);
  }
}
