// Contador de visitas de la web pública (gratis, en D1).
// Cada página pública manda un aviso mínimo (/visit.js → POST /api/visit) con su dirección.
// Se guarda por día: visitas por página y visitantes distintos. Del visitante solo queda un hash
// de IP + navegador + día (no la IP), que cambia cada día y no sirve para seguir a nadie.
export const VISIT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS site_visits (day TEXT NOT NULL, path TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, path))`,
  `CREATE TABLE IF NOT EXISTS site_visitors (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h))`,
  // visitas por hora (h = horas desde 1970, UTC): con esto el panel agrupa por días y meses en la hora local de quien mira
  `CREATE TABLE IF NOT EXISTS site_hits (h INTEGER PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0)`,
];
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|monitor/i;
const dayOf = t => new Date(t).toISOString().slice(0, 10);   // día en UTC

export async function countVisit(req, env, body) {
  const ua = req.headers.get('User-Agent') || '';
  if (!ua || BOT.test(ua)) return;
  let path = '/';
  try { path = String(JSON.parse(body)?.p || '/'); } catch { /* aviso sin cuerpo */ }
  path = path.replace(/[^\w/.-]/g, '').replace(/\.html$/, '').replace(/\/+$/, '') || '/';
  if (path.length > 80 || /^\/(admin|team|api)(\/|$)/.test(path)) return;
  // misma página con otro id (/download/hrz092) cuenta como esa página concreta; se agrupa en el panel
  const day = dayOf(Date.now()), ip = req.headers.get('CF-Connecting-IP') || '';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}|${ua}|${day}|${env.GFORM_SECRET || 'hz'}`));
  const h = [...new Uint8Array(buf).slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO site_visits (day, path, views) VALUES (?, ?, 1) ON CONFLICT(day, path) DO UPDATE SET views = views + 1').bind(day, path),
    env.DB.prepare('INSERT OR IGNORE INTO site_visitors (day, h) VALUES (?, ?)').bind(day, h),
    env.DB.prepare('INSERT INTO site_hits (h, views) VALUES (?, 1) ON CONFLICT(h) DO UPDATE SET views = views + 1').bind(Math.floor(Date.now() / 36e5)),
  ]);
}

// para la Home del panel: totales (hoy, 7 días, 30 días, 12 meses, siempre) y las barras de cada periodo,
// todo en la hora local del panel (off = minutos que hay que sumar a UTC, p. ej. 60 en España en invierno)
export async function visitStats(env, off = 0) {
  off = Math.max(-840, Math.min(840, Math.round(Number(off) || 0))) * 60e3;
  const nowL = Date.now() + off, D = 864e5;
  const todayL = Math.floor(nowL / D) * D;                         // 00:00 de hoy (hora local, contado como si fuera UTC)
  const L = new Date(nowL), mStart = (y, m) => Date.UTC(y, m, 1);  // meses locales
  const rows = (await env.DB.prepare('SELECT h, views FROM site_hits ORDER BY h').all().catch(() => ({ results: [] }))).results;
  const hits = rows.map(r => ({ t: r.h * 36e5 + off, v: r.views }));   // hora local de cada fila
  const sum = from => hits.reduce((a, x) => a + (x.t >= from ? x.v : 0), 0);
  // barras: hoy por horas, 7 y 30 días por días, 12 meses y siempre por meses
  const hours = Array.from({ length: 24 }, (_, i) => ({ t: todayL + i * 36e5, v: 0 }));
  const days = n => Array.from({ length: n }, (_, i) => ({ t: todayL - (n - 1 - i) * D, v: 0 }));
  const d7 = days(7), d30 = days(30);
  const first = hits.length ? new Date(hits[0].t) : L;
  const nMonths = (L.getUTCFullYear() - first.getUTCFullYear()) * 12 + L.getUTCMonth() - first.getUTCMonth() + 1;
  const months = n => Array.from({ length: n }, (_, i) => ({ t: mStart(L.getUTCFullYear(), L.getUTCMonth() - (n - 1 - i)), v: 0 }));
  const m12 = months(12), mAll = months(Math.max(1, nMonths));
  const put = (list, x, size) => { for (let i = list.length - 1; i >= 0; i--) if (x.t >= list[i].t) { if (!size || x.t < list[i].t + size) list[i].v += x.v; return; } };
  for (const x of hits) { put(hours, x, 36e5); put(d7, x, D); put(d30, x, D); put(m12, x); put(mAll, x); }
  const total = { today: sum(todayL), d7: sum(todayL - 6 * D), d30: sum(todayL - 29 * D), m12: sum(m12[0].t), all: sum(-Infinity) };
  // visitantes distintos (días UTC: el hash cambia cada día UTC)
  const uq = since => env.DB.prepare('SELECT COUNT(DISTINCT h) n FROM site_visitors WHERE day >= ?').bind(dayOf(since)).first().then(r => r?.n || 0).catch(() => 0);
  const [uToday, u7, u30] = await Promise.all([uq(Date.now()), uq(Date.now() - 6 * D), uq(Date.now() - 29 * D)]);
  return { total, visitors: { today: uToday, d7: u7, d30: u30 }, bars: { today: hours, d7, d30, m12, all: mAll }, since: hits.length ? hits[0].t - off : null };
}

// los hashes de visitantes solo hacen falta para contar distintos: se borran a los 40 días
export const pruneVisitors = env => env.DB.prepare('DELETE FROM site_visitors WHERE day < ?').bind(dayOf(Date.now() - 40 * 864e5)).run();
