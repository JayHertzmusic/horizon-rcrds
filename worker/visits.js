// Contador de visitas de la web pública (gratis, en D1).
// Cada página pública manda un aviso mínimo (/visit.js → POST /api/visit) con su dirección.
// Se guarda por día: visitas por página y visitantes distintos. Del visitante solo queda un hash
// de IP + navegador + día (no la IP), que cambia cada día y no sirve para seguir a nadie.
export const VISIT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS site_visits (day TEXT NOT NULL, path TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, path))`,
  `CREATE TABLE IF NOT EXISTS site_visitors (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h))`,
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
  ]);
}

// para la Home del panel: hoy, 7 días, 30 días y desde siempre (visitas y visitantes)
export async function visitStats(env) {
  const t = Date.now(), d = n => dayOf(t - n * 864e5);
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).first().then(r => r?.n || 0).catch(() => 0);
  const [today, d7, d30, all, uToday, u30] = await Promise.all([
    q('SELECT SUM(views) n FROM site_visits WHERE day = ?', d(0)),
    q('SELECT SUM(views) n FROM site_visits WHERE day > ?', d(7)),
    q('SELECT SUM(views) n FROM site_visits WHERE day > ?', d(30)),
    q('SELECT SUM(views) n FROM site_visits WHERE day <> ?', ''),
    q('SELECT COUNT(*) n FROM site_visitors WHERE day = ?', d(0)),
    q('SELECT COUNT(*) n FROM site_visitors WHERE day > ?', d(30)),
  ]);
  return { today, d7, d30, all, uToday, u30 };
}

// los hashes de visitantes solo hacen falta para contar distintos: se borran a los 40 días
export const pruneVisitors = env => env.DB.prepare('DELETE FROM site_visitors WHERE day < ?').bind(dayOf(Date.now() - 40 * 864e5)).run();
