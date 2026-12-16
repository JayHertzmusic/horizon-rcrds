/* Previews del panel (solo owners): ver tal cual lo que ven los artistas (formularios, firma, descargas, correos) sin hacer el proceso.
   - /preview/<página>: la página de verdad de la web con una línea al principio que la conecta al panel (admin/previews.js), que
     contesta por el servidor con datos de ejemplo. Fuera del panel esa dirección lleva a la portada.
   - /api/previews: los formularios, textos y correos de ahora mismo. Solo lee: nada se envía, se guarda ni se cuenta. */
import { FORM_MSG, multiOf, replyTemplates } from './forms.js';
import { SIGN_MSG, previewContract } from './contracts.js';
import { demoReplyMail, inviteMail, doneMail, loginCodeMail } from './contract-mail.js';
import { FROM as RELEASE_FROM, renderMail, renderReleaseFormMail } from './release-mails.js';
import { chainSettings } from './chain.js';

export class PreviewError extends Error { constructor(status, message) { super(message); this.status = status; } }
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const one = (v, d) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 120) || d;

export async function previewPage(env, url) {
  const page = (url.pathname.match(/^\/preview\/(form|sign|download|stream|404)$/) || [])[1];
  if (!page) return null;
  const r = await env.ASSETS.fetch(new Request(new URL('/' + page, url)));
  if (!r.ok) return null;
  return new HTMLRewriter().on('head', { element(e) { e.prepend("<script>try{parent.HZPreview.attach(window)}catch(e){location.replace('/')}</script>", { html: true }); } })
    .transform(new Response(r.body, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' } }));
}

export async function previewsApi(req, env, s, url) {
  if (!s.owner || s.sync) throw new PreviewError(403, 'Only owners can see the previews.');
  if (req.method !== 'GET') throw new PreviewError(405, 'Not allowed.');
  const DB = env.DB, q = url.searchParams;
  let n = Math.min(4, Math.max(0, parseInt(q.get('n'), 10) || 0));   // cuántos artistas (1-4); sin elegir: los de su último contrato
  if (url.pathname === '/api/previews/pdf') {
    const c = await previewContract(env, s, q.get('draft') === '1', n), f = c.pdf && await env.FILES.get(c.pdf, { type: 'arrayBuffer' });
    if (!f) throw new PreviewError(404, 'There is no contract to show yet.');
    return new Response(f, { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
  // cada owner, con su nombre y su email
  const artist = one(q.get('artist'), one(s.name, String(s.email).split('@')[0])), track = one(q.get('track'), 'Midnight Run');
  const mine = await previewContract(env, s, false, n); n = mine.n;
  const artists = [artist, 'Elio Marsh', 'Ravel', 'Juno West'].slice(0, n), mates = artists.slice(1), both = n > 1 ? `${artists.slice(0, -1).join(', ')} & ${artists[n - 1]}` : artist;
  const rows = (await DB.prepare("SELECT * FROM forms WHERE slug IN ('demo-submission', 'release-form') OR on_site = 1 ORDER BY slug = 'demo-submission' DESC, position").all()).results;
  const demo = rows.find(f => f.on_site) || rows.find(f => f.slug === 'demo-submission'), rf = rows.find(f => f.slug === 'release-form');
  const form = f => f && { slug: f.slug, title: f.title, description: f.description || '', fields: parse(f.fields) || [], invite: !!f.invite, note: f.invite ? artist : '', collab: f.invite && n > 1 ? { pos: 1, n, main: artist, with: mates } : null, multi: multiOf(f) };

  // los correos de verdad, hechos por el mismo código que los envía
  const grab = async fn => { let m = null; await fn({ CAPTURE: x => { m = x; } }); return { from: m.from || 'contracts@horizonrcrds.com', subject: m.subject, html: m.html }; };
  const email = s.email, link = 'https://horizonrcrds.com/sign/example', out = {};
  const c = { title: 'Release Contract', artist: both, release_name: track, vars: '{}' }, sg = { label: artist, email };
  const tpl = demo ? await replyTemplates(env, demo.id) : {}, fill = t => String(t || '').replaceAll('{artist}', both).replaceAll('{track}', track);
  for (const k of Object.keys(tpl)) out['demo-' + k] = await grab(e => demoReplyMail(e, email, fill(tpl[k].subject), fill(tpl[k].body)));
  const rel = m => ({ from: RELEASE_FROM, ...m });
  out['release-form'] = { from: 'demos@horizonrcrds.com', ...renderReleaseFormMail(artist, track, 'https://horizonrcrds.com/r/example', mates) };
  out.invite = await grab(e => inviteMail(e, c, sg, link));
  out.draft = await grab(e => inviteMail(e, { ...c, kind: 'draft' }, sg, link));
  out.done = await grab(e => doneMail(e, c, sg, link));
  out.code = await grab(e => loginCodeMail(e, email, '482915', 'team'));
  const it = { artist: both, title: track };
  out.content = rel(renderMail('content', it, '', 14));
  out.presave = rel(renderMail('presave', it, 'https://horizonrcrds.com', 7));
  out.out = rel(renderMail('release', it, 'https://horizonrcrds.com', 0));

  // gate: el último que está activo; si no hay, la última portada de la web
  const list = parse((await DB.prepare("SELECT json FROM site_data WHERE name = 'releases'").first())?.json) || [];
  const gates = (await DB.prepare('SELECT release_id, notice FROM sc_gates WHERE active = 1 AND file IS NOT NULL').all().catch(() => ({ results: [] }))).results;
  const r = list.find(x => gates.some(g => g.release_id === x.id)) || list[0] || {};
  const gate = { title: r.title || track, artist: r.artist || artist, image: r.image || '', color: r.color || '', notice: gates.find(g => g.release_id === r.id)?.notice || (await chainSettings(env)).notice || '', connected: true };
  const strip = ({ pdf, ink, ...x }) => pdf ? x : null;
  return { artist, artists, n, track, email, soundcloud: s.soundcloud || '', legal: mine.signers?.[mine.me]?.name || '', ink: q.get('artist') ? '' : mine.ink, demo: form(demo), rf: form(rf), contract: strip(mine), draft: strip(await previewContract(env, s, true, n)), gate, mails: out, formMsg: FORM_MSG, signMsg: SIGN_MSG };
}
