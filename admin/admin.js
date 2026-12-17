/* HORIZON RCRDS — panel (/admin para los owners, /team para el resto del equipo).
   Se entra con Google. El servidor de la web en Cloudflare (worker/index.js) revisa cada cambio contra el rol de
   quien lo hace y lo guarda: releases, mixtapes, playlists y los archivos subidos. Sale en la web al momento. */
'use strict';
(() => {
  const CFG = Object.assign({ api: '' }, window.HZ_CONFIG || {});
  const MODE = document.documentElement.dataset.panel === 'team' ? 'team' : 'admin';
  const SITE = '../';                 // el panel vive en <web>/admin/ o <web>/team/
  const AUTH_KEY = 'hz_panel_' + MODE;
  const COVER_PX = 1000;              // mismo tamaño que las portadas que ya tiene la web
  const MAX_AUDIO = 25 * 1024 * 1024;
  const MAX_IMAGE_IN = 30 * 1024 * 1024;

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const app = $('#app');

  let auth = null;        // { token (sesión del panel), user, sections, owner, repo, branch, root }
  let repo = null;        // { head, treeSha, files: Map(ruta → {sha,size}), truncated, releases: [], playlists: [] }
  let view = 'releases';
  let editing = null;     // editor abierto (lanzamiento o playlist)
  let filter = '';
  let busy = false;
  const previews = new Map();   // ruta del repositorio → URL local de lo recién subido (la web aún no lo tiene)

  /* ---------------- Sesión ---------------- */
  function readAuth() {
    for (const s of [localStorage, sessionStorage]) {
      try { const a = JSON.parse(s.getItem(AUTH_KEY) || 'null'); if (a?.token && a.user) return a; } catch { /* almacenamiento bloqueado */ }
    }
    return null;
  }
  function saveAuth(a, remember) {
    clearAuth();
    try { (remember ? localStorage : sessionStorage).setItem(AUTH_KEY, JSON.stringify(a)); } catch { /* sólo para esta pestaña */ }
  }
  function clearAuth() { for (const s of [localStorage, sessionStorage]) { try { s.removeItem(AUTH_KEY); } catch { /* nada */ } } }

  /* ---------------- Servidor (Cloudflare) ---------------- */
  class GhError extends Error { constructor(msg, status = 0) { super(msg); this.status = status; } }
  const P = p => p;   // rutas de la web (assets/…) tal cual
  /* Sus errores ya vienen explicados ({ message }). */
  async function api(method, path, body, keep) {   // keep: la petición sigue aunque se cierre la app / la pestaña (keepalive)
    // Test (ver como otra persona): se ve todo lo que ve ella, pero nada se guarda
    if (preview && method !== 'GET' && !path.startsWith('/api/auth/')) throw new GhError(`You are testing ${preview.name}: nothing is saved.`, 0);
    let res;
    const form = typeof FormData !== 'undefined' && body instanceof FormData;
    try {
      res = await fetch(CFG.api + path, {
        method, cache: 'no-store', ...(keep ? { keepalive: true } : {}),
        headers: { ...(auth?.token ? { Authorization: `Bearer ${auth.token}` } : {}), ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? (form ? body : JSON.stringify(body)) : undefined,
      });
    } catch { throw new GhError('No connection to the server. Check your connection and try again.'); }
    const j = await res.json().catch(() => ({}));
    if (res.ok) return j;
    throw new GhError(j.message || `Server error (${res.status}).`, res.status);
  }
  /* Permisos del rol (el servidor los vuelve a comprobar en cada cambio) */
  // «Probar rol» (owners en /admin): el panel se ve con los permisos de ese rol y no se puede guardar nada
  let preview = null;   // { id, name, perms }
  const can = (sec, act = 'view') => preview ? !!preview.perms?.[sec]?.[act] : !!(auth?.user?.owner || auth?.user?.perms?.[sec]?.[act]);

  async function loadRepo() {
    const d = await api('GET', '/api/data');
    if (!preview && auth?.user) try { if (localStorage.getItem(AUTH_KEY)) localStorage.setItem(SNAP_KEY, JSON.stringify({ email: auth.user.email, d })); } catch { /* (sin «recordarme» no se guarda) o sin sitio: se abrirá como antes */ }
    return repoOf(d);
  }
  /* El panel se abre al momento con lo último que tenía y se pone al día por detrás. En el navegador solo se guarda lo que ya
     es público (releases, mixtapes, playlists); lo demás (calendario, formularios, números), solo en esta pestaña (sessionStorage).
     Al salir de la cuenta se borra todo. */
  const SNAP_KEY = 'hz_snap_' + MODE;
  function saveSnap() {
    if (preview || !auth?.user || !repo) return;
    try { sessionStorage.setItem(SNAP_KEY, JSON.stringify({ email: auth.user.email, stats, visits, siteNote, calData, calMail, formsData, unseen })); } catch { /* nada */ }
  }
  function readSnap() {
    const get = s => { try { const v = JSON.parse(s.getItem(SNAP_KEY) || 'null'); return v && v.email === auth.user.email ? v : null; } catch { return null; } };
    const a = get(localStorage);
    return a?.d?.releases ? { repo: repoOf(a.d), tab: get(sessionStorage) } : null;
  }
  function dropSnap() { for (const s of [localStorage, sessionStorage]) try { s.removeItem(SNAP_KEY); } catch { /* nada */ } }
  function repoOf(d) {
    const files = new Map();
    for (const [name, f] of Object.entries(d.files || {})) files.set('assets/' + name, { sha: String(f.v), size: f.size });
    return { head: d.version, files, releases: d.releases || [], mixtapes: d.mixtapes || [], playlists: d.playlists || [], ignore: d.ignore || [] };
  }

  /* Un «Publicar» = un cambio en el servidor. Las listas se recalculan sobre la versión más reciente
     (si alguien publicó a la vez, se reintenta sin pisar su cambio). Sale en la web al momento. */
  async function publish(message, uploads, build) {
    if (preview) throw new Error(`You are testing ${preview.name}: changes are not saved. Leave the test to publish.`);
    for (let attempt = 0; ; attempt++) {
      const fresh = await loadRepo();
      const out = build ? build(fresh) : {};
      const lists = {};
      for (const k of ['releases', 'mixtapes', 'playlists', 'ignore']) if (out[k]) lists[k] = out[k];
      const remove = [...new Set(out.remove || [])].filter(p => fresh.files.has(p) && !uploads.some(u => u.path === p)).map(p => p.replace(/^assets\//, ''));
      const form = new FormData();
      form.append('meta', JSON.stringify({ base: fresh.head, message, lists, remove, ...(out.renames?.length ? { renames: out.renames } : {}) }));
      for (const u of uploads) form.append('file:' + u.path.replace(/^assets\//, ''), u.blob, u.path.split('/').pop());
      let res;
      try { res = await api('POST', '/api/publish', form); }
      catch (e) { if (e.status === 409 && attempt < 3) continue; throw e; }
      if (res.unchanged) { repo = fresh; return { out, unchanged: true }; }
      for (const m of uploads) { const old = previews.get(m.path); if (old) URL.revokeObjectURL(old); previews.set(m.path, URL.createObjectURL(m.blob)); }
      try { repo = await loadRepo(); } catch { repo = { ...fresh, releases: out.releases || fresh.releases, mixtapes: out.mixtapes || fresh.mixtapes, playlists: out.playlists || fresh.playlists }; }
      return { out, made: uploads };
    }
  }

  /* ---------------- ¿Ya está en la web? ---------------- */
  let watchTimer = 0, watchId = 0;
  function watchSite(probes) {
    clearTimeout(watchTimer);
    const id = ++watchId, start = Date.now();
    deploy('Publishing to the site…', 'busy');
    const tick = async () => {
      if (id !== watchId) return;
      let ok = true;
      for (const p of probes) {
        try {
          const res = await fetch(`${SITE}${p.url}?hz=${Date.now()}`, { cache: 'no-store' });
          ok = res.ok && await p.test(res);
        } catch { ok = false; }
        if (!ok) break;
      }
      if (id !== watchId) return;
      if (ok) { deploy('✓ Live on the site', 'ok'); watchTimer = setTimeout(() => id === watchId && deploy(), 5000); return; }
      if (Date.now() - start > 2 * 60e3) { deploy('The change isn’t visible yet. Reload the site in a moment.', 'warn'); watchTimer = setTimeout(() => id === watchId && deploy(), 15000); return; }
      watchTimer = setTimeout(tick, 2000);
    };
    watchTimer = setTimeout(tick, 400);
  }
  const jsonProbe = (name, data) => ({ url: name, test: async res => { try { return JSON.stringify(await res.json()) === JSON.stringify(data); } catch { return false; } } });
  const fileProbe = (file, blob) => ({ url: `assets/${encodeURIComponent(file)}`, test: async res => (await res.blob()).size === blob.size });
  function deploy(text, kind) {
    const el = $('#deploy');
    if (!text) { el.hidden = true; return; }
    el.hidden = false; el.className = `deploy is-${kind}`; el.textContent = text;
  }

  /* ---------------- Avisos ---------------- */
  let toastTimer = 0;
  function swAnim(el, on, yes = 'Open', no = 'Closed') {
    if (!el) return Promise.resolve();
    el.classList.toggle('on', on); el.setAttribute('aria-pressed', String(on));
    const tx = [...el.childNodes].reverse().find(n => n.nodeType === 3 && n.textContent.trim());
    if (tx) tx.textContent = on ? yes : no;
    return new Promise(r => setTimeout(r, 320));
  }
  const mailInvert = () => document.documentElement.classList.contains('light') ? '' : 'html{filter:invert(1) hue-rotate(180deg)}img,video,picture,svg,[background],[style*="background-image"],[style*="background:url"],[style*="background: url"]{filter:invert(1) hue-rotate(180deg)}';
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg; el.hidden = false; el.classList.remove('is-out');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.add('is-out'); toastTimer = setTimeout(() => { el.hidden = true; }, 250); }, 3200);
  }
  function confirmBox(msg, okLabel = 'Delete') {
    const d = $('#confirm');
    $('#confirm-msg').textContent = msg; $('#confirm-ok').textContent = okLabel;
    d.returnValue = '';
    d.showModal();
    // se responde al pulsar el botón (y con Esc, al cerrarse); una sola vez
    return new Promise(res => {
      let done = false; const end = v => { if (!done) { done = true; res(v); } };
      d.querySelector('form').addEventListener('submit', e => end(e.submitter?.value === 'ok'), { once: true });
      d.addEventListener('close', () => end(d.returnValue === 'ok'), { once: true });
    });
  }

  /* ---------------- Utilidades de datos ---------------- */
  const catOf = r => String(r?.catalog ?? r?.catalog_number ?? '');
  const keyOf = r => String(r?.id || catOf(r) || r?.title || '');
  const normCat = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
  function hex6(c) {
    c = String(c || '').trim();
    if (!HEX.test(c)) return null;
    if (c.length === 4) c = '#' + [...c.slice(1)].map(x => x + x).join('');
    return c.toLowerCase();
  }
  function nextCatalog(list) {
    let best = null;
    for (const r of list) {
      const m = catOf(r).match(/^(.*?)(\d+)\s*$/);
      if (m && (!best || Number(m[2]) > best.n)) best = { prefix: m[1], n: Number(m[2]), width: m[2].length };
    }
    if (!best) return 'HRZ#001';
    return best.prefix + String(best.n + 1).padStart(best.width, '0');
  }
  const safeFile = f => typeof f === 'string' && /^[\w.-]+$/.test(f) && !f.startsWith('.');
  function assetSrc(file) {
    if (!safeFile(file)) return '';
    const path = P('assets/' + file);
    if (previews.has(path)) return previews.get(path);
    const sha = repo?.files.get(path)?.sha;
    return `${SITE}assets/${encodeURIComponent(file)}${sha ? `?v=${sha.slice(0, 8)}` : ''}`;
  }
  // en las listas, la versión ligera de la portada (s- = 320 px, m- = 640 px); si aún no existe, la normal
  const lightSrc = (file, k) => { const l = `${k}-${file}.webp`; return !previews.has(P('assets/' + file)) && repo?.files.has(P('assets/' + l)) ? assetSrc(l) : assetSrc(file); };
  const imgTag = (file, cls, alt = '') => file && safeFile(file)
    ? `<img class="${cls}" src="${esc(lightSrc(file, cls === 'sp-img' ? 'm' : 's'))}" data-repo="${esc(P('assets/' + file))}" alt="${esc(alt)}" loading="lazy" decoding="async">`
    : `<span class="${cls} ph" aria-hidden="true"></span>`;
  function uniqueName(base, ext) {
    const taken = p => repo.files.has(P('assets/' + p)) || [...previews.keys()].includes(P('assets/' + p));
    let name = `${base}.${ext}`;
    if (taken(name)) name = `${base}-${Date.now().toString(36)}.${ext}`;
    return name;
  }
  function accent() {
    // el panel va en blanco y gris (legible); el color de cada release solo se ve en sus muestras de color
    const c = '#ffffff';
    const n = parseInt(c.slice(1), 16);
    document.documentElement.style.setProperty('--accent', c);
    document.documentElement.style.setProperty('--accent-rgb', `${n >> 16 & 255}, ${n >> 8 & 255}, ${n & 255}`);
    // el menú lleva el color del último release (como la web)
    // (en «Test», el color que eligió esa persona)
    const rc = String((preview ? preview.who?.color || '#ffffff' : '') || repo?.releases?.[0]?.color || '').trim(), m = /^#([0-9a-f]{6})$/i.exec(rc);
    if (m) { const k = parseInt(m[1], 16); document.documentElement.style.setProperty('--nav', rc); document.documentElement.style.setProperty('--nav-rgb', `${k >> 16 & 255}, ${k >> 8 & 255}, ${k & 255}`); }
  }

  /* Imagen que no carga: se marca (el panel sigue funcionando) */
  document.addEventListener('error', e => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.dataset.repo) img.classList.add('is-broken');
  }, true);

  /* ---------------- Imágenes ---------------- */
  async function decodeImage(blob) {
    if (window.createImageBitmap) { try { return await createImageBitmap(blob); } catch { /* probar con <img> */ } }
    const img = new Image(); img.src = URL.createObjectURL(blob);
    try { await img.decode(); return img; } finally { setTimeout(() => URL.revokeObjectURL(img.src), 0); }
  }
  /* Recorte cuadrado centrado a n px, reducido en pasos de mitad en mitad (sin dientes de sierra). */
  function square(src, w, h, n) {
    const side = Math.min(w, h);
    let from = src, sx = (w - side) / 2, sy = (h - side) / 2, size = side;
    while (size > n * 2) {
      const half = Math.round(size / 2), c = document.createElement('canvas');
      c.width = c.height = half;
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(from, sx, sy, size, size, 0, 0, half, half);
      from = c; sx = sy = 0; size = half;
    }
    const out = document.createElement('canvas');
    out.width = out.height = Math.min(n, side);
    const x = out.getContext('2d'); x.imageSmoothingQuality = 'high';
    x.fillStyle = '#000'; x.fillRect(0, 0, out.width, out.height);   // PNG con transparencia → fondo negro, no gris
    x.drawImage(from, sx, sy, size, size, 0, 0, out.width, out.height);
    return out;
  }
  /* Color de acento sugerido: el tono más presente entre los colores vivos de la portada. */
  function pickColor(canvas) {
    const s = 48, c = document.createElement('canvas'); c.width = c.height = s;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(canvas, 0, 0, s, s);
    const d = x.getImageData(0, 0, s, s).data, bins = Array.from({ length: 24 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let light = { w: 0, r: 0, g: 0, b: 0 };
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), v = mx, sat = mx ? (mx - mn) / mx : 0;
      if (v > .55) { const w = v * v; light.w += w; light.r += r * w; light.g += g * w; light.b += b * w; }
      if (v < .18 || sat < .25) continue;
      let hue = 0;
      if (mx !== mn) hue = mx === r ? ((g - b) / (mx - mn) + 6) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
      const bin = bins[Math.floor(hue * 4) % 24], w = sat * sat * v;
      bin.w += w; bin.r += r * w; bin.g += g * w; bin.b += b * w;
    }
    const scored = bins.map((b, i) => ({ i, w: b.w + bins[(i + 23) % 24].w * .5 + bins[(i + 1) % 24].w * .5 }));
    const top = scored.sort((a, b) => b.w - a.w)[0];
    let pick = top.w > s * s * .015 ? bins[top.i] : light.w ? light : { w: 1, r: 1, g: 1, b: 1 };
    if (!pick.w) pick = light.w ? light : { w: 1, r: 1, g: 1, b: 1 };
    let [r, g, b] = [pick.r / pick.w, pick.g / pick.w, pick.b / pick.w];
    // Que se lea sobre el negro de la web: subir el brillo si el tono es oscuro
    const mx = Math.max(r, g, b);
    if (mx > 0 && mx < .82) { const k = .82 / mx; r *= k; g *= k; b *= k; }
    return '#' + [r, g, b].map(v => Math.round(Math.min(1, v) * 255).toString(16).padStart(2, '0')).join('');
  }
  async function processCover(file, n) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Use a JPG, PNG or WebP image.');
    if (file.size > MAX_IMAGE_IN) throw new Error('The image is too big (max 30 MB).');
    const img = await decodeImage(file).catch(() => null);
    const w = img?.width || img?.naturalWidth, h = img?.height || img?.naturalHeight;
    if (!w || !h) throw new Error('Could not read the image. Try another file.');
    const canvas = square(img, w, h, n);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', .9));
    if (!blob) throw new Error('Could not prepare the image.');
    return { blob, url: URL.createObjectURL(blob), w, h, color: pickColor(canvas), small: Math.min(w, h) < n };
  }

  /* ---------------- Validación ---------------- */
  class FieldError extends Error { constructor(field, msg) { super(msg); this.field = field; } }
  function text(form, name, label, { max = 120, missing = '' } = {}) {
    const v = String(form.elements[name]?.value ?? '').replace(/\s+/g, ' ').trim();
    if (missing && !v) throw new FieldError(name, missing);
    if (/[<>]/.test(v)) throw new FieldError(name, `${label}: don’t use the characters < or > (the site reads them as code).`);
    if (v.length > max) throw new FieldError(name, `${label}: maximum ${max} characters.`);
    return v;
  }
  const HOSTS = {
    spotify: [/^open\.spotify\.com$/, /^spotify\.link$/],
    soundcloud: [/^(www\.|m\.)?soundcloud\.com$/, /^on\.soundcloud\.com$/, /^snd\.sc$/],
    youtube: [/^(www\.|m\.|music\.)?youtube\.com$/, /^youtu\.be$/],
  };
  function link(form, name, label, hosts, missing = '') {
    const v = String(form.elements[name]?.value ?? '').trim();
    if (!v) { if (missing) throw new FieldError(name, missing); return ''; }
    let u;
    try { u = new URL(v); } catch { throw new FieldError(name, `${label}: not a valid link.`); }
    if (u.protocol !== 'https:') throw new FieldError(name, `${label}: the link must start with https://`);
    if (/["'<>\s\\`]/.test(v)) throw new FieldError(name, `${label}: the link has invalid characters.`);
    if (hosts && !hosts.some(h => h.test(u.hostname))) throw new FieldError(name, `${label}: doesn’t look like a ${label} link.`);
    return v;
  }
  function position(form, max) {
    const n = Number(form.elements.position?.value);
    if (!Number.isInteger(n) || n < 1) throw new FieldError('position', 'Position: enter a number from 1.');
    return Math.min(n, max);
  }
  function showError(err) {
    const box = $('#ed-error');
    $$('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
    if (!box) { toast(err.message); return; }
    box.textContent = err.message; box.hidden = false;
    if (err.field) {
      const el = $(`[name="${err.field}"]`);
      if (el) { el.setAttribute('aria-invalid', 'true'); el.focus(); }
    } else box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (err.status === 401) logout(err.message);
  }

  /* ---------------- Pantallas ---------------- */
  /* Login con Google (botón oficial de Google Identity Services) */
  let gisLoad = null, serverCfg = null;
  function loadGis() {
    if (!gisLoad) gisLoad = new Promise((ok, ko) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = ok;
      s.onerror = () => { gisLoad = null; ko(new Error('Could not load the Google button. Check your connection or disable the ad blocker on this page.')); };
      document.head.appendChild(s);
    });
    return gisLoad;
  }
  function loginError(msg) {
    const el = $('.login-error');
    if (el) { el.textContent = msg || ''; el.hidden = !msg; }
  }
  async function loginView(message = '') {
    document.title = MODE === 'team' ? 'Team — HORIZON RCRDS' : 'Panel — HORIZON RCRDS';
    app.innerHTML = `
      <main class="login">
        <div class="login-card">
          <img class="login-logo" src="${SITE}assets/logo.png" alt="">
          <h1>HORIZON <span>RCRDS</span></h1>
          <p class="login-sub">${MODE === 'team' ? 'Team' : 'Panel · Owners'}</p>
          <p class="login-text">${MODE === 'team' ? 'Sign in with the Google account or the email you were added to the team with.' : 'Owners only. Sign in with your Google account or your email.'}</p>
          <div id="g-btn" class="g-btn"></div>
          <form id="mail-login" class="mail-login" novalidate>
            <p class="login-or"><span>or sign in with email</span></p>
            <div class="field"><label for="ml-email" class="sr-only">Email</label><input id="ml-email" name="email" type="email" autocomplete="email" spellcheck="false" placeholder="Your email (Outlook, iCloud…)"></div>
            <div class="field" id="ml-code-f" hidden><label for="ml-code">Code from the email</label><input id="ml-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 digits"></div>
            <p class="ml-info" id="ml-info" hidden></p>
            <button class="btn ghost wide" type="submit" id="ml-btn">Email me a code</button>
          </form>
          <form id="dev-login" class="dev-login" hidden novalidate>
            <div class="field"><label for="dev-email">Local test · email</label><input id="dev-email" name="email" type="email" autocomplete="off" spellcheck="false"></div>
            <button class="btn ghost wide" type="submit">Sign in (local test)</button>
          </form>
          <label class="check"><input type="checkbox" id="remember" checked><span>Remember on this browser</span></label>
          <p class="login-error" role="alert" ${message ? '' : 'hidden'}>${esc(message)}</p>
        </div>
      </main>`;
    try {
      serverCfg = serverCfg || await api('GET', '/api/auth/config');
      if (serverCfg.dev) $('#dev-login').hidden = false;
      if (serverCfg.clientId) {
        await loadGis();
        if (!$('#g-btn')) return;
        google.accounts.id.initialize({ client_id: serverCfg.clientId, callback: r => login({ credential: r.credential }), auto_select: false, cancel_on_tap_outside: true });
        google.accounts.id.renderButton($('#g-btn'), { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signin_with', locale: 'en', width: 280 });
      } else if (!serverCfg.dev) throw new Error('The panel is not set up yet: the Google client ID is missing on the server.');
    } catch (e) { serverCfg = null; loginError(e.message); }
  }

  const VIEWS = ['releases', 'radio', 'playlists', 'player'];
  // secciones en el orden que eligen los owners
  const ORDER = () => (auth?.sections || []).map(x => x.id).concat(['releases', 'radio', 'playlists', 'player', 'forms', 'contracts', 'calendar', 'chain', 'stream']).filter((v, i, a) => a.indexOf(v) === i);
  const canTab = v => v === 'forms' ? showForms() : can(v);
  // (alguien con solo Mail entra directo a Mail)
  const hasHome = () => VIEWS.some(v => can(v));
  const firstView = () => (hasHome() ? 'home' : '') || ORDER().find(canTab) || (showForms() ? 'forms' : MODE === 'admin' && auth?.user?.owner && !preview ? 'team' : canMail() ? 'mail' : 'none');
  const emptyRepo = () => ({ head: '', treeSha: '', files: new Map(), truncated: false, releases: [], mixtapes: [], playlists: [], ignore: [] });
  function useSession(res) {
    auth = { token: res.token || auth?.token, user: res.user, sections: res.sections };
    checkUnseen(); setTimeout(checkLive, 1200);   // (los bichos del equipo, sin esperar a la primera vuelta)
    if (auth.user?.mail) setTimeout(() => { if (!mail.list && !mail.loading) loadMail(); }, 0);   // Mail ya cargado al pulsarlo   // el aviso de respuestas nuevas se pide ya, a la vez que se carga el resto
  }
  async function login(cred) {
    const card = $('.login-card'), remember = $('#remember')?.checked !== false;
    loginError(''); card?.setAttribute('aria-busy', 'true');
    try {
      const res = cred.code ? await api('POST', '/api/auth/email/verify', { email: cred.mail, code: cred.code, area: MODE })
        : await api('POST', cred.email ? '/api/auth/dev' : '/api/auth/login', cred.email ? { email: cred.email, area: MODE } : { credential: cred.credential, area: MODE });
      useSession(res);
      repo = ['none', 'mail'].includes(firstView()) ? emptyRepo() : await loadRepo();
      saveAuth(auth, remember);
      // vienes de tocar un aviso sin sesión: tras entrar, se abre lo que había llegado
      const link = new URLSearchParams(location.search).get('open');
      if (link) history.replaceState(null, '', location.pathname);
      if (!(link && openFromLink(link))) go(firstView());
      pushInit();
    } catch (e) {
      if (auth?.token) api('POST', '/api/auth/logout').catch(() => {});
      auth = null; repo = null;
      loginError(e.message); card?.removeAttribute('aria-busy');
    }
  }
  function logout(message = '') {
    if (auth?.token) api('POST', '/api/auth/logout').catch(() => {});
    try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* nada */ }
    preview = null;
    $('#m-composer')?.remove();   // (la ventana de redactar de Mail no se queda abierta)
    dropSnap(); stats = visits = siteNote = calData = calMail = formsData = ctData = chainData = null; statsAt = 0; unseen = { total: 0, forms: {} };   // (nada de una cuenta queda para la siguiente)
    clearAuth(); auth = null; repo = null; online = []; roomClose(); showBots(); editing = null; setDirtyBase(null); teamData = null; teamErr = '';
    watchId++; deploy();
    loginView(message);
  }

  // menú: al pasar el ratón, los iconos cercanos crecen y se desplazan un poco (como el Dock del Mac)
  let magY = null;   // dónde está el ratón sobre el menú (para que al cambiar de sección el menú nuevo salga igual, sin salto)
  function magApply(y) {
    for (const t of $$('.top .tabs .tab')) {
      let k = 1;
      if (y != null) { const r = t.getBoundingClientRect(), d = Math.abs(y - (r.top + r.height / 2)); k = 1 + .5 * Math.max(0, 1 - d / 95); }
      t.style.setProperty('--k', k.toFixed(3)); t.classList.toggle('is-mag', k > 1);
    }
  }
  document.addEventListener('mousemove', e => {
    if (innerWidth < 901 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const nav = e.target.closest?.('.top .tabs');
    if (!nav && !document.querySelector('.top .tab.is-mag')) { magY = null; return; }
    magY = nav ? e.clientY : null;
    magApply(magY);
  });
  // después de redibujar: el menú nuevo ya sale con el mismo tamaño, sin animación (no da el salto)
  function magKeep() {
    if (magY == null) return;
    const top = $('.top'); if (!top) return;
    top.classList.add('no-mag-anim'); magApply(magY); void top.offsetWidth; top.classList.remove('no-mag-anim');
  }
  // tema claro / oscuro (prueba): se guarda en este navegador
  try { if (localStorage.getItem('hz_theme') === 'light') document.documentElement.classList.add('light'); } catch { /* nada */ }
  function toggleTheme(btn) {
    const root = document.documentElement, to = !root.classList.contains('light');
    const apply = () => { root.classList.toggle('light', to); $$('.theme-tg span').forEach(x => { x.textContent = to ? 'Dark mode' : 'Light mode'; }); try { localStorage.setItem('hz_theme', to ? 'light' : 'dark'); } catch { /* nada */ }
      if (view === 'mail' && mail.open && mail.thread) { $$('iframe[data-mframe]').forEach(f => { delete f.dataset.done; }); fillFrames(); } };
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { apply(); return; }
    const r = btn.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const end = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    // un círculo crece desde el botón y descubre el tema nuevo
    document.startViewTransition(apply).ready.then(() => {
      root.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${end}px at ${x}px ${y}px)`] }, { duration: 650, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' });
    });
  }

  /* Avisos en el móvil (push): campana arriba. Owners siempre; del team, quien elija un owner en Team (y solo de lo que ve).
     Llegan con demos y respuestas a formularios, contratos firmados y correos. En el iPhone solo con el panel en la pantalla de inicio. */
  let pushOn = false;
  const pushOk = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  // (los owners solo desde /admin: si la activaran también en /team, cada aviso les llegaría dos veces)
  const showPushBtn = () => !!auth?.user?.push && !preview && !(MODE === 'team' && auth.user.owner);
  const swReg = () => navigator.serviceWorker.register(`/${MODE}/sw.js`, { scope: `/${MODE}/` });
  function pushPaint() {
    $$('.push-tg').forEach(b => { b.style.color = pushOn ? '#4ade80' : ''; b.title = pushOn ? 'Notifications · on here' : 'Notifications · off here'; b.setAttribute('aria-pressed', String(pushOn)); });
  }
  async function pushInit() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await swReg();
      if (!showPushBtn() || !pushOk()) return;
      const sub = await reg.pushManager.getSubscription();
      pushOn = !!sub && Notification.permission === 'granted' && !!(await api('POST', '/api/push/status', { endpoint: sub.endpoint })).on;
      pushPaint();
    } catch { /* nada */ }
  }
  async function pushToggle(noAsk) {
    if (!pushOn && isIOS() && !standalone()) { toast('On iPhone: tap Share → “Add to Home Screen”, open HORIZON from the new icon and tap the bell there.'); return; }
    if (!pushOk()) { toast('This browser can’t receive notifications.'); return; }
    if (pushOn) {
      if (!noAsk && !await confirmBox('Turn off notifications on this device?', 'Turn off')) return;
      const cur = await (await swReg()).pushManager.getSubscription().catch(() => null);
      if (cur) { await api('POST', '/api/push/unsubscribe', { endpoint: cur.endpoint }).catch(() => {}); await cur.unsubscribe().catch(() => {}); }
      pushOn = false; pushPaint(); toast('Notifications off on this device.'); return;
    }
    // el permiso primero, aún dentro del toque (Safari solo lo pide si viene directo de un toque)
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications are blocked. Allow them in Settings → Notifications → HORIZON.'); return; }
    try {
      const reg = await swReg();
      await navigator.serviceWorker.ready;
      const { key } = await api('GET', '/api/push/key');
      const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(key) });
      const r = await api('POST', '/api/push/subscribe', sub.toJSON());
      pushOn = true; pushPaint();
      toast(r?.sent ? 'Notifications on. A test notification is on its way.' : 'Notifications on, but the test notification could not be delivered. Tap the bell to turn them off and on again.');
    } catch (e) { toast(e.message || 'Could not turn on notifications.'); }
  }
  // campana: este dispositivo sí/no y qué avisos quiere cada uno (demos, cada formulario, contratos, correos); vale para todos sus dispositivos
  const PN_SUB = { mail: 'New emails from people (no spam or ads)', contracts: 'When someone signs a contract' };
  async function pushSheet() {
    const d = sheet(`<div class="pn"><div class="sheet-head"><h2>Notifications</h2><button type="button" class="ic" data-act="sheet-close" aria-label="Close">✕</button></div>
      <label class="pn-row pn-dev"><span class="pn-t"><b>This device</b><small>${pushOn ? 'Notifications arrive on this phone / computer' : 'Off here: turn on to get them on this device'}</small></span><span class="switch"><input type="checkbox" data-pn-dev ${pushOn ? 'checked' : ''}><span></span></span></label>
      <div class="pn-h"><span>What you get</span><span class="pn-q"><button type="button" class="btn sm" data-pn-all="1">All</button><button type="button" class="btn sm" data-pn-all="0">None</button></span></div>
      <div class="pn-list"><p class="muted sm-txt">Loading…</p></div>
      <p class="muted sm-txt pn-foot">The same on all your devices. Only what you can see in the panel.</p></div>`);
    const box = d.querySelector('.pn'), list = box.querySelector('.pn-list');
    let items = [];
    try {
      const r = await api('GET', '/api/push/prefs'); items = r.items || [];
      const off = new Set(r.off || []);
      list.innerHTML = items.length ? items.map(x => `<label class="pn-row"><span class="pn-t"><b>${esc(x.label)}</b><small>${esc(x.kind === 'form' ? (x.demo ? 'New demos' : 'New responses') : PN_SUB[x.kind] || x.sub || '')}</small></span><span class="switch"><input type="checkbox" data-pn="${esc(x.key)}" ${off.has(x.key) ? '' : 'checked'}><span></span></span></label>`).join('')
        : '<p class="muted sm-txt">Nothing to get notifications about yet.</p>';
    } catch (e) { list.innerHTML = `<p class="ed-error">${esc(e.message)}</p>`; }
    const save = async () => {
      const off = [...list.querySelectorAll('[data-pn]')].filter(i => !i.checked).map(i => i.dataset.pn);
      try { await api('POST', '/api/push/prefs', { off }); } catch (e) { toast(e.message); }
    };
    box.addEventListener('change', async e => {
      const t = e.target;
      if (t.matches('[data-pn-dev]')) {
        t.disabled = true;
        if (t.checked !== pushOn) await pushToggle(true);
        t.checked = pushOn; t.disabled = false;
        box.querySelector('.pn-dev small').textContent = pushOn ? 'Notifications arrive on this phone / computer' : 'Off here: turn on to get them on this device';
      } else if (t.matches('[data-pn]')) save();
    });
    box.addEventListener('click', e => {
      const b = e.target.closest('[data-pn-all]'); if (!b) return;
      list.querySelectorAll('[data-pn]').forEach(i => { i.checked = b.dataset.pnAll === '1'; });
      save();
    });
  }
  // al cerrar sesión a mano: este dispositivo deja de recibir avisos (si no, seguirían llegando sin sesión)
  async function pushOffHere() {
    if (!pushOn || !pushOk()) return;
    try {
      const cur = await (await navigator.serviceWorker.getRegistration(`/${MODE}/`))?.pushManager.getSubscription();
      if (cur) await Promise.race([api('POST', '/api/push/unsubscribe', { endpoint: cur.endpoint }), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
      await cur?.unsubscribe().catch(() => {});
    } catch { /* nada */ }
    pushOn = false;
  }
  // al tocar un aviso: abre lo que ha llegado (form:<id> → sus respuestas, contracts → Contracts)
  function openFromLink(spec) {
    const [k, id] = String(spec || '').split(':');
    if (k === 'form' && showForms()) { go('forms'); if (id) openResponses(id); return true; }
    if ((k === 'contract' || k === 'contracts') && can('contracts')) { go('contracts'); if (id) openContract(id); return true; }
    if (k === 'mail' && canMail()) { go('mail'); return true; }
    return false;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type !== 'open') return;
    if (auth && repo) openFromLink(e.data.open);
    // (en la pantalla de entrar: se guarda, y al iniciar sesión se abre lo que había llegado)
    else if (e.data.open) history.replaceState(null, '', location.pathname + '?open=' + encodeURIComponent(e.data.open));
  });
  // menú: grupos e iconos
  const NAV_GROUPS = [['Music', ['releases', 'radio', 'playlists', 'player']], ['Artists', ['mail', 'forms', 'links', 'contracts']], ['Label', ['calendar', 'chain']], ['Live', ['stream']], ['Admin', ['team', 'previews', 'log']]];
  const NAV_ICONS = {
    home: '<path d="M4 11 12 4l8 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5h4v5"/>',
    releases: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
    radio: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
    playlists: '<path d="M4 6h11M4 11h11M4 16h7"/><circle cx="17.5" cy="17" r="2.5"/><path d="M20 17V7l-3 .8"/>',
    player: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
    forms: '<rect x="5" y="3.5" width="14" height="17" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>',
    contracts: '<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><path d="M14 3.5v5h5"/><path d="M8.5 16.5c1.2-1.6 2.2-1.6 2.6 0 .4 1.4 1.4 1.4 2.4 0"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    chain: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/><path d="M12 14.5v2.5"/>',
    team: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><circle cx="16.8" cy="9.3" r="2.5"/><path d="M15.8 14.6c2.3.1 4 1.7 4.6 4.6"/>',
    stream: '<circle cx="12" cy="12" r="2.2"/><path d="M8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.2 18.8a9.6 9.6 0 0 1 0-13.6M18.8 5.2a9.6 9.6 0 0 1 0 13.6"/>',
    links: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>',
    previews: '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    log: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5v4h4"/><path d="M12 7.5V12l3 2"/>',
  };
  const navIcon = id => `<svg class="tab-i" viewBox="0 0 24 24" aria-hidden="true">${NAV_ICONS[id] || '<circle cx="12" cy="12" r="3"/>'}</svg>`;
  function shell(inner) {
    const onLinks = view === 'forms' && formOpen?.mode === 'links';
    const tab = (id, label) => `<button type="button" class="tab${(id === 'links' ? onLinks : id === 'forms' ? view === id && !onLinks : view === id) || (editing && editing.view === id) ? ' is-on' : ''}" data-view="${id}">${navIcon(id)}<span class="tab-l">${label}</span>${id === 'forms' ? (() => { const n = badgeCount(); return `<span class="nbadge" id="forms-badge" ${n ? '' : 'hidden'}><span class="nb-n${n === 1 ? ' one' : ''}">${n > 99 ? '99+' : n}</span></span>`; })() : ''}${id === 'contracts' ? (() => { if (!ctPolled) { ctPolled = true; setTimeout(checkContracts, 0); } const n = ctBadgeCount(); return `<span class="nbadge" id="ct-badge" ${n ? '' : 'hidden'}><span class="nb-n${n === 1 ? ' one' : ''}">${n > 99 ? '99+' : n}</span></span>`; })() : ''}</button>`;
    const u = preview?.who ? { ...auth.user, ...preview.who } : auth.user, names = { releases: 'Releases', radio: 'Mixtapes', playlists: 'Playlists', player: 'Player', forms: 'Forms', contracts: 'Contracts', calendar: 'Calendar', chain: 'Gates', stream: 'Stream' };
    const initials = (u.name || u.email).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(x => x[0].toUpperCase()).join('');
    return `
      <header class="top">
        <a class="brand" href="${SITE}" target="_blank" rel="noopener" aria-label="Open the site">
          <img src="${SITE}assets/logo.png" alt="">
          <span class="word">HORIZON<small>RCRDS</small></span>
        </a>
        <nav class="tabs" aria-label="Sections">
          ${(() => {
            const vs = ORDER().filter(canTab); if (canMail()) { const i = vs.indexOf('forms'); vs.splice(i < 0 ? vs.length : i, 0, 'mail'); }
            if (vs.includes('forms')) { if (linksId()) vs.splice(vs.indexOf('forms') + 1, 0, 'links'); if (!formsData && !formsErr) setTimeout(loadForms, 0); }
            if (vs.includes('player')) vs.splice(vs.indexOf('player'), 1);   // Player: desde Home (solo owners)
            if (MODE === 'admin' && u.owner && !preview) vs.push('team', 'previews', 'log');
            const label = v => v === 'links' ? 'Links' : v === 'mail' ? 'Mail' : v === 'team' ? 'Team' : v === 'log' ? 'History' : v === 'previews' ? 'Previews' : names[v];
            const left = [...vs];
            const out = NAV_GROUPS.map(([g, ids]) => { const mine = left.filter(v => ids.includes(v)); mine.forEach(v => left.splice(left.indexOf(v), 1)); return mine.length ? `<p class="tab-g">${g}</p>${mine.map(v => tab(v, label(v))).join('')}` : ''; }).join('');
            return (hasHome() ? tab('home', 'Home') : '') + out + left.map(v => tab(v, label(v))).join('');
          })()}
        </nav>
        <div class="top-end">
          <span class="who" title="${esc(u.email)}">
            <button type="button" class="who-pic" data-act="me" title="Your profile" aria-label="Your profile" style="--c:${esc(u.color || '#ffffff')}">${u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">` : `<span class="who-ini">${esc(initials)}</span>`}<span class="who-cam" aria-hidden="true">✎</span></button>
            <span class="who-txt"><b>${esc(u.name || u.email.split('@')[0])}</b><small>${esc(preview ? 'Testing: ' + preview.name : u.owner ? 'Owner' : 'Team')}</small></span>
            <span class="who-acts">${showPushBtn() ? `<button type="button" class="who-act push-tg" data-act="push" title="${pushOn ? 'Notifications · on here' : 'Notifications · off here'}" aria-label="Notifications" aria-pressed="${pushOn}"${pushOn ? ' style="color:#4ade80"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg></button>` : ''}<button type="button" class="theme-tg who-act" data-act="theme" title="Light / dark mode (test)" aria-label="Light / dark mode"><svg viewBox="0 0 24 24" aria-hidden="true"><g class="tg-sun"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></g><path class="tg-moon" d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg></button><button type="button" class="who-act" data-act="logout" title="Sign out" aria-label="Sign out"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l-4-4 4-4M6 12h10"/></svg></button></span>
          </span>
        </div>
      </header>
      <main id="main" class="main" tabindex="-1">${preview ? `<div class="preview-bar" role="status"><span>You are viewing the panel as <b>${esc(preview.name)}</b>. Changes are not saved.</span><button type="button" class="btn primary sm" data-act="preview-off">Leave test</button></div>` : ''}${inner}</main>`;
  }
  function noAccessView() {
    return `<div class="head"><div><p class="eyebrow">Team</p><h1>NO SECTIONS</h1></div></div>
      <p class="info">${esc(preview ? preview.name + ' has' : 'You have')} no sections yet. When an owner gives you access, sign out and back in.</p>`;
  }

  /* ---------------- Equipo y roles (solo owners, en /admin) ---------------- */
  let teamData = null, teamErr = '', teamLoading = false;
  // fechas: preparar el formato es lo lento (se hacía para cada fecha, decenas en cada dibujo); cada uno se prepara una vez
  const dtFmt = new Map();
  const fmtD = (d, o) => { const x = d instanceof Date ? d : new Date(d); if (isNaN(x)) return 'Invalid Date'; const k = JSON.stringify(o); let f = dtFmt.get(k); if (!f) dtFmt.set(k, f = new Intl.DateTimeFormat('en-GB', o)); return f.format(x); };
  const fmtDay = t => t ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
  const fmtDate = t => t ? new Date(t).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '';
  async function loadTeam() {
    if (teamLoading) return;
    teamLoading = true;
    try {
      teamData = await api('GET', '/api/team'); teamErr = '';
    } catch (e) {
      teamErr = e.message;
      if (e.status === 401) { teamLoading = false; logout(e.message); return; }
    }
    teamLoading = false;
    if (view === 'team' && !editing) render();
  }
  /* Ventana (para añadir/editar personas y roles): así la página del equipo queda limpia */
  function sheet(html) {
    let d = $('#sheet');
    if (!d) { d = document.createElement('dialog'); d.id = 'sheet'; d.className = 'confirm sheet'; document.body.appendChild(d); d.addEventListener('click', e => { if (e.target === d) d.close(); }); }
    d.innerHTML = html;
    if (!d.open) d.showModal();
    d.querySelector('input:not([type=hidden]):not([type=color]), select')?.focus();
    return d;
  }
  const closeSheet = () => { const d = $('#sheet'); if (d?.open) d.close(); };
  const LEVELS = [['', 'None'], ['view', 'View'], ['edit', 'Edit']];
  const levelOf = (r, sec) => r.perms?.[sec.id]?.edit || r.perms?.[sec.id]?.delete ? 'edit' : r.perms?.[sec.id]?.view ? 'view' : '';
  // Forms en un rol: cada formulario con su nivel (None / View / Edit)
  function roleFormLevel(r, f) {
    const m = r.forms, base = r.perms?.forms?.edit ? 'edit' : r.perms?.forms?.view ? 'view' : '';
    if (!r.id) return ''; // rol nuevo: todos en None
    if (Array.isArray(m)) return m.includes(f.id) ? base : '';
    if (m && typeof m === 'object') return m[f.id] || '';
    return base;
  }
  // Gates en un rol: cada pestaña con su nivel (Stats solo se puede ver)
  const CHAIN_TABS = [['gates', 'Downloads'], ['stats', 'Stats'], ['support', 'Support'], ['members', 'Members'], ['settings', 'Settings']];
  const roleChainLevel = (r, k) => r.perms?.chain?.tabs?.[k] || '';
  // Edit role: a la izquierda las secciones (con lo que tiene cada una); a la derecha la elegida, explicando qué permite cada nivel
  const ROLE_INFO = {
    releases: ['The release catalogue of the site.', 'Sees every release and its stats.', 'Adds, changes and deletes releases on the site.'],
    radio: ['The mixtapes of the site.', 'Sees every mixtape.', 'Adds, changes and deletes mixtapes on the site.'],
    playlists: ['The playlists of the site.', 'Sees every playlist.', 'Adds, changes and deletes playlists on the site.'],
    player: ['The track that plays on the home page.', 'Sees which track is playing.', 'Changes the track that plays on the home page.'],
    contracts: ['Artist contracts and signatures.', 'Sees the contracts and who has signed.', 'Creates contracts and sends them to sign.'],
    calendar: ['Dates of upcoming releases and mixtapes.', 'Sees the calendar.', 'Adds, moves and deletes dates.'],
    stream: ['The live stream page (/stream).', 'Sees the stream settings.', 'Runs the stream: files, data and going live.'],
  };
  const CHAIN_INFO = { gates: ['Releases with a download gate.', 'Turns gates on or off, uploads and deletes the MP3s.'], stats: ['Downloads per day and top tracks.', ''], support: ['Reposts and likes queued from the chain.', 'Queues reposts and likes, runs or clears the queue.'], members: ['SoundCloud accounts that joined the chain.', 'Removes, blocks and unblocks accounts.'], settings: ['Horizon profile, actions and consent notice.', 'Changes those settings.'] };
  const LV_NAME = { '': 'None', view: 'View', edit: 'Edit' };
  document.addEventListener('change', e => { const f = e.target.closest?.('.rp-form'); if (f) rpRefresh(f); });
  document.addEventListener('keydown', e => { const it = e.target.closest?.('.rp-item'); if (it && (e.key === 'Enter' || e.key === ' ') && e.target === it) { e.preventDefault(); it.click(); } });
  // subapartados (carpetas): cada formulario, cada pestaña de Gates y «Mixtapes only» de Calendar
  const CHEV = '<svg class="rp-chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3 7.5 6 4.5 9"/></svg>';
  function rpSubs(r, id) {
    if (id === 'forms') return formsData ? formsData.forms.map(f => ({ key: 'form:' + f.id, label: f.title, lv: roleFormLevel(r, f) })) : [];
    if (id === 'chain') return CHAIN_TABS.map(([k, l]) => ({ key: 'ctab:' + k, label: l, lv: roleChainLevel(r, k) }));
    if (id === 'calendar') return [{ key: 'cal_mix', label: 'Mixtapes only', lv: r.perms?.calendar?.mixtapes ? 'on' : '' }];
    return [];
  }
  // lo que tiene cada cosa (etiqueta a la derecha de cada fila)
  function rpBadge(form, key) {
    const val = n => form.querySelector(`input[name="${CSS.escape(n)}"]:checked`)?.value || '';
    if (key === 'forms' || key === 'chain') {
      const pre = key === 'forms' ? 'form:' : 'ctab:', names = [...form.querySelectorAll(`input[name^="${pre}"][value=""]`)].map(x => x.name), lvs = names.map(val), n = lvs.filter(Boolean).length;
      return [names.length ? `${n}/${names.length}` : '—', n ? (lvs.includes('edit') ? 'edit' : 'view') : ''];
    }
    if (key === 'cal_mix') { const v = val('cal_mix'); return [v ? 'Only' : 'All', v ? 'view' : '']; }
    const v = val(key);
    return [LV_NAME[v] ?? 'None', v];
  }
  function rpRefresh(form) {
    form.querySelectorAll('[data-badge]').forEach(b => { const [txt, lv] = rpBadge(form, b.dataset.badge); b.textContent = txt; b.dataset.lv = lv; });
    const cal = form.querySelector('input[name="calendar"]:checked')?.value, sub = form.querySelector('.rp-sub[data-pane="cal_mix"]');
    if (sub) sub.hidden = !cal;
  }
  const rpOpts = (name, lv, list) => `<div class="rp-opts" role="radiogroup">${list.map(([v, t, d]) => `
    <label class="rp-opt"><input type="radio" name="${esc(name)}" value="${v}" ${v === lv ? 'checked' : ''}><span class="rp-dot"></span><span><b>${esc(t)}</b><small>${esc(d)}</small></span></label>`).join('')}</div>`;
  const rpHead = (icon, title, d, crumb) => `${crumb ? `<button type="button" class="rp-back" data-act="rp-pick" data-sec="${esc(icon)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>Back to ${esc(crumb)}</button>` : ""}<div class="rp-h">${navIcon(icon)}<div>${crumb ? `<span class="rp-crumb">${esc(crumb)} /</span>` : ''}<h3>${esc(title)}</h3><p>${esc(d)}</p></div></div>`;
  function rpPanes(r, sec, first) {
    const pane = (key, html) => `<section class="rp-pane" data-pane="${esc(key)}"${key === first ? '' : ' hidden'}>${html}</section>`;
    const subs = rpSubs(r, sec.id);
    let main;
    if (sec.id === 'forms' || sec.id === 'chain') {
      main = rpHead(sec.id, sec.label, sec.id === 'forms' ? 'Each form has its own access. Open one to choose what this person can do in it.' : 'Each tab of Gates has its own access. Open one to choose what this person can do in it.')
        + `<div class="rp-list">${subs.map(x => `<button type="button" class="rp-link" data-act="rp-pick" data-pane="${esc(x.key)}"><span>${esc(x.label)}</span><span class="rp-lv" data-badge="${esc(x.key)}"></span>${CHEV}</button>`).join('') || '<p class="muted sm-txt">Loading forms…</p>'}</div>`;
    } else {
      const info = ROLE_INFO[sec.id] || ['', 'Can look.', 'Can create, change and delete.'];
      main = rpHead(sec.id, sec.label, info[0]) + rpOpts(sec.id, levelOf(r, sec), LEVELS.filter(([v]) => !v || sec.actions.includes(v)).map(([v, l]) => [v, l, v === '' ? `No access. ${sec.label} doesn’t show in their menu.` : v === 'view' ? info[1] + ' Can’t change anything.' : info[2]]));
    }
    return pane(sec.id, main) + subs.map(x => {
      if (sec.id === 'forms') return pane(x.key, rpHead('forms', x.label, 'A form in Forms.', 'Forms') + rpOpts(x.key, x.lv, [['', 'None', 'They don’t see this form or its responses.'], ['view', 'View', 'Reads its responses. Can’t change anything.'], ['edit', 'Edit', 'Reads the responses, edits the form, replies to demos and makes personal links.']]));
      if (sec.id === 'chain') { const k = x.key.slice(5), [d, e] = CHAIN_INFO[k]; return pane(x.key, rpHead('chain', x.label, d, 'Gates') + rpOpts(x.key, x.lv, [['', 'None', `${x.label} doesn’t show in their Gates.`], ['view', 'View', 'Sees it. Can’t change anything.'], ...(e ? [['edit', 'Edit', e]] : [])])); }
      return pane(x.key, rpHead('calendar', 'Mixtapes only', 'What they see in Calendar.', 'Calendar') + rpOpts('cal_mix', x.lv, [['', 'All of the calendar', 'Release, mixtape and contract dates.'], ['on', 'Mixtapes only', 'Only mixtape dates. No releases or contracts.']]));
    }).join('');
  }
  // permisos (lista de secciones con carpetas a la izquierda; la elegida, explicada, a la derecha)
  function rpPanel(r) {
    const secs = teamData.sections, first = secs[0]?.id;
    const grpOf = id => (NAV_GROUPS.find(([, ids]) => ids.includes(id)) || ['Other'])[0];
    const nav = [...NAV_GROUPS.map(([g]) => g), 'Other'].map(g => { const mine = secs.filter(sec => grpOf(sec.id) === g); return mine.length ? `<div class="rp-grp"><p class="rp-g">${esc(g)}</p>${mine.map(sec => { const subs = rpSubs(r, sec.id); return `
      <div class="perm-row rp-item${sec.id === first ? ' on' : ''}${subs.length ? ' rp-folder' : ''}" data-sec="${esc(sec.id)}" data-act="rp-pick" role="tab" tabindex="0"><button type="button" class="grip" aria-label="Drag to reorder ${esc(sec.label)}" title="Drag to change the menu order">${GRIP_SVG}</button>${navIcon(sec.id)}<span class="rp-n">${esc(sec.label)}</span>${subs.length ? CHEV : ''}<span class="rp-lv" data-badge="${esc(sec.id)}"></span></div>${subs.length ? `<div class="rp-subs" data-parent="${esc(sec.id)}" hidden>${subs.map(x => `<div class="rp-item rp-sub" data-pane="${esc(x.key)}" data-act="rp-pick" role="tab" tabindex="0"><span class="rp-n">${esc(x.label)}</span><span class="rp-lv" data-badge="${esc(x.key)}"></span></div>`).join('')}</div>` : ''}`; }).join('')}</div>` : ''; }).join('');
    return `<div class="rp"><div class="perm-list rp-nav" role="tablist">${nav}</div><div class="rp-body">${secs.map(sec => rpPanes(r, sec, first)).join('')}</div></div>`;
  }
  // una persona: sus datos y lo que puede hacer en el panel (ya no hay roles)
  function memberSheet(m) {
    const isNew = !m;
    if (!formsData) loadForms().then(() => { const f = $('#sheet .member-form'); if (f && f.dataset.email === (m?.email || '')) memberSheet(m); });
    const p = m || { email: '', label: '', color: '#4fc3f7', perms: {}, forms: {} }, nm = p.label || p.name || p.email.split('@')[0];
    const d = sheet(`
      <form class="member-form rp-form" data-email="${esc(p.email)}" novalidate>
        <div class="sheet-head"><div class="ps-head">${isNew ? '' : avatar(p.picture, nm, p.color)}<div><h2>${isNew ? 'Add person' : esc(nm)}</h2>${isNew ? '' : `<span class="muted sm-txt">${esc(p.email)}${p.last_login ? ' · signed in ' + esc(fmtDate(p.last_login)) : ' · never signed in'}</span>`}</div></div><button type="button" class="ic" data-act="sheet-close" aria-label="Close">✕</button></div>
        <div class="ps-fields${isNew ? ' new' : ''}">
          ${isNew ? '<label class="ps-f"><span>Google email</span><input name="email" type="email" autocomplete="off" spellcheck="false" placeholder="name@gmail.com"></label>' : ''}
          <label class="ps-f"><span>Name</span><input name="label" value="${esc(p.label || '')}" maxlength="40" placeholder="${esc(p.name || 'e.g. Kris m')}" autocomplete="off"></label>
          <label class="ps-f ps-c"><span>Colour</span><span class="color-dot big" style="--c:${esc(p.color || '#ffffff')}"><input type="color" name="color" value="${esc(p.color || '#ffffff')}"></span></label>
          <label class="ps-f"><span>SoundCloud <small>(their photo comes from here)</small></span><input name="soundcloud" value="${esc(p.soundcloud || '')}" placeholder="https://soundcloud.com/name" autocomplete="off" spellcheck="false"></label>
          ${isNew ? '' : `<div class="ps-tgs">
            <label class="ps-tg" title="Mail: Horizon’s Gmail in the panel (read, reply and write)"><svg class="ps-ti" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg><span class="switch"><input type="checkbox" name="mail" aria-label="Mail" ${p.mail ? 'checked' : ''}><span></span></span></label>
            <label class="ps-tg" title="Phone notifications: the HORIZON app on their phone, only for what they can see here"><svg class="ps-ti" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 8 2.5 8h-17S6 15 6 9"/><path d="M10.3 20.5a2 2 0 0 0 3.4 0"/></svg><span class="switch"><input type="checkbox" name="push" aria-label="Phone notifications" ${p.push ? 'checked' : ''}><span></span></span></label>
          </div>`}
        </div>
        ${rpPanel({ id: p.email, perms: p.perms || {}, forms: p.forms || {} })}
        <p class="ed-error" role="alert" hidden></p>
        <div class="confirm-actions"><span class="rp-foot muted sm-txt">Owners always have everything.</span>${isNew ? '' : '<button type="button" class="btn danger" data-act="remove-member">Remove from team</button>'}<button type="submit" class="btn primary">${isNew ? 'Add person' : 'Save'}</button></div>
      </form>`);
    rpRefresh(d.querySelector('.rp-form'));
    return d;
  }
  // tu perfil: foto y color (cada uno el suyo)
  const SWATCHES = ['#ffffff', '#ff5a5f', '#ff9f1c', '#ffd23f', '#3ddc84', '#2ec4b6', '#4fc3f7', '#5b7cfa', '#b388ff', '#ff6ec7'];
  function meSheet() {
    const u = auth.user, col = u.color || '#ffffff', nm = u.name || u.email.split('@')[0];
    const d = sheet(`
      <div class="me-form">
        <div class="sheet-head"><h2>Your profile</h2><button type="button" class="ic" data-act="sheet-close" aria-label="Close">✕</button></div>
        <div class="me-top">${avatar(u.picture, nm, col).replace('class="av"', 'class="av xl"')}
          <div><b class="me-name nm" style="--c:${esc(col)}">${esc(nm)}</b><span class="muted sm-txt">${esc(u.email)}</span>
            ${!u.owner ? '' : `<div class="me-btns"><label class="btn ghost sm" for="me-photo">${u.picture ? 'Change photo' : 'Upload photo'}</label><input type="file" id="me-photo" accept="image/*" class="sr-only">${u.picture ? '<button type="button" class="btn ghost sm" data-act="me-nophoto">Remove</button>' : ''}</div>`}</div></div>
        ${u.owner ? `<p class="mini">SoundCloud</p>
        <form class="me-sc" id="me-sc" novalidate><input name="url" value="${esc(u.soundcloud || '')}" placeholder="https://soundcloud.com/your-name" aria-label="Your SoundCloud profile" autocomplete="off" spellcheck="false"><button type="submit" class="btn ghost sm">Save</button></form>
        <p class="info sm-txt">Your photo is taken from your SoundCloud profile and updates by itself when you change it there.</p>` : u.soundcloud ? '<p class="info sm-txt">Your photo comes from your SoundCloud profile and updates by itself.</p>' : ''}
        <p class="mini">Your colour</p>
        <div class="swatches">${SWATCHES.map(c => `<button type="button" class="sw${c === col ? ' on' : ''}" data-act="me-color" data-c="${c}" style="--c:${c}" aria-label="${c}"></button>`).join('')}
          <label class="sw custom${SWATCHES.includes(col) ? '' : ' on'}" style="--c:${esc(col)}" title="Custom colour"><input type="color" id="me-color" value="${esc(col)}"><span>+</span></label></div>
        <p class="info sm-txt">Your name and your creature show in this colour.</p>
        ${botsAll || u.owner ? `<div class="bot-h"><p class="mini">Your creature</p>${u.owner ? `<label class="bot-all" title="Show the creatures in everyone’s panel"><span>On for everyone</span><span class="switch"><input type="checkbox" id="bots-all" ${botsAll ? 'checked' : ''}><span></span></span></label>` : ''}</div>
        <div class="bot-pick${botsAll ? '' : ' off'}">${(window.HZBots?.kinds || []).map(([k, n]) => `<button type="button" class="bp${k === myBot() ? ' on' : ''}" data-act="me-bot" data-b="${k}" title="${n}" aria-label="${n}" aria-pressed="${k === myBot()}"><canvas></canvas></button>`).join('')}</div>
        <p class="info sm-txt">${PHONE ? 'The team sees it on their computers while you’re online.' : 'The team sees it walking below while you’re online.'}</p>` : ''}
      </div>`);
    d.querySelector('#bots-all')?.addEventListener('change', e => switchBots(e.target.checked));
    d.querySelectorAll('.bp').forEach(b => HZBots.icon(b.firstChild, b.dataset.b, u.color));
    return d;
  }
  const myBot = () => online.find(o => o.me)?.bot || auth.user.bot || '';
  async function setMyBot(b) {
    $$('#sheet .bp').forEach(x => { const on = x.dataset.b === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    const me = online.find(o => o.me), was = myBot(); auth.user.bot = b; if (me) me.bot = b; showBots();
    try { await api('POST', '/api/me/bot', { bot: b }); saveMe({ bot: b }); roomSend({ t: 'r' }); toast('Creature saved'); }
    catch (e) { auth.user.bot = was; if (me) me.bot = was; showBots(); toast(e.message); }
  }
  async function setMyColor(c) {
    try {
      const r = await api('POST', '/api/me/color', { color: c });
      auth.user.color = r.color; saveMe({ color: r.color }); const mine = online.find(o => o.me); if (mine) mine.color = r.color; showBots(); roomSend({ t: 'r' });
      teamData = null; render(); meSheet(); toast('Colour saved');
    } catch (e) { toast(e.message); }
  }
  function saveMe(patch) {
    for (const st of [localStorage, sessionStorage]) { try { const saved = JSON.parse(st.getItem(AUTH_KEY) || 'null'); if (saved?.user) { Object.assign(saved.user, patch); st.setItem(AUTH_KEY, JSON.stringify(saved)); } } catch { /* nada */ } }
  }
  const avatar = (pic, name, color) => pic
    ? `<img class="av" src="${esc(pic)}" alt="" referrerpolicy="no-referrer">`
    : `<span class="av" style="--c:${esc(color || '#ffffff')}">${esc((name || '?')[0].toUpperCase())}</span>`;
  function teamView() {
    const head = `<div class="head"><div><p class="eyebrow">Access</p><h1>TEAM${teamData ? ` <span class="count">${teamData.owners.length + teamData.members.length}</span>` : ''}</h1></div>
      ${teamData ? '<div class="head-btns"><button type="button" class="btn ghost" data-act="add-member">+ Add person</button></div>' : ''}</div>`;
    if (!teamData) {
      if (!teamErr) setTimeout(loadTeam, 0);
      return head + (teamErr ? `<p class="login-error" role="alert">${esc(teamErr)}</p><button type="button" class="btn ghost" data-act="team-retry">Retry</button>` : '<p class="info">Loading…</p>');
    }
    const { owners, members } = teamData, pics = teamData.ownerPics || {}, secs = teamData.sections;
    // última conexión real (el panel abierto pregunta al servidor cada 15 s); si nunca se guardó, la última vez que entró
    const seen = m => { const t = m.last_seen || m.last_login; if (!t) return 'Never connected'; const min = Math.floor((Date.now() - t) / 60e3);
      if (min < 3) return '<i class="tp-on"></i>Online now'; const h = Math.floor(min / 60), d = Math.floor(h / 24);
      return 'Last seen ' + (min < 60 ? min + ' min ago' : h < 24 ? h + ' h ago' : d === 1 ? 'yesterday' : d < 30 ? d + ' days ago' : new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })); };
    const MAIL_I = '<svg class="tab-i" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>';
    // lo que tiene cada uno: un icono por sección (relleno = Edit, contorno = View)
    const BELL_I = '<svg class="tab-i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 8 2.5 8h-17S6 15 6 9"/><path d="M10.3 20.5a2 2 0 0 0 3.4 0"/></svg>';
    // lo que tiene cada uno: una pastilla por sección (blanca = Edit, gris = View) y, al final, Mail y avisos del móvil (igual, en blanco: los tiene puestos)
    const extras = m => (m.mail ? `<span class="tp-ch edit" title="Horizon’s Gmail in the panel">${MAIL_I}Mail</span>` : '') + (m.push ? `<span class="tp-ch edit" title="Phone notifications (the HORIZON app)">${BELL_I}Notifications</span>` : '');
    const access = m => { const has = secs.filter(sec => levelOf(m, sec)); return (has.length
      ? has.map(sec => { const lv = levelOf(m, sec); return `<span class="tp-ch ${lv}" title="${esc(sec.label)}: ${lv === 'edit' ? 'can change things' : 'can only look'}">${navIcon(sec.id)}${esc(sec.label)}</span>`; }).join('')
      : m.mail || m.push ? '' : '<span class="tp-none">No access yet</span>') + extras(m); };
    const row = (e, nm, pic, col, sub, acc, btns) => `<li class="tp-row tm${btns.includes('edit-member') ? ' click" data-act="edit-member' : ''}" data-email="${esc(e)}" style="--c:${esc(col)}">
        ${avatar(pic, nm, col)}
        <span class="tp-who"><span class="tp-nm"><b class="nm" style="--c:${esc(col)}">${esc(nm)}</b></span><span class="tp-em">${esc(e)}</span><span class="tp-seen">${sub}</span></span>
        <span class="tp-acc">${acc}</span>
        <span class="tp-btns">${btns}</span></li>`;
    const testB = '<button type="button" class="btn ghost sm" data-act="preview-person" title="View the panel as this person">Test</button>';
    return `${head}
      <div class="tp">
        <p class="tp-g">Owners <span>${owners.length}</span><em>Everything, always</em></p>
        <ol class="tp-list">${owners.map(e => { const me = e === auth.user.email, nm = (teamData.ownerNames || {})[e] || (me ? auth.user.name : '') || e.split('@')[0], oc = (teamData.ownerColors || {})[e] || '#ffffff';
          return row(e, nm, me ? auth.user.picture : pics[e], oc, `${me ? 'You' : 'Owner'}<span class="tp-allm"> · All sections</span>`, '<span class="tp-all">All sections</span>', me ? '' : testB); }).join('')}</ol>
        <p class="tp-g">Team <span>${members.length}</span><em><i class="tp-key edit"></i>Edit <i class="tp-key view"></i>View</em></p>
        <ol class="tp-list">${members.length ? members.map(m => { const nm = m.label || m.name || m.email.split('@')[0];
          return row(m.email, nm, m.picture, m.color || '#ffffff', seen(m), access(m), testB + '<button type="button" class="btn ghost sm" data-act="edit-member">Edit</button>'); }).join('')
          : '<li class="tp-empty">Nobody yet. Use <b>+ Add person</b> and choose what they can do.</li>'}</ol>
      </div>`;
  }
  /* ---------------- Historial (solo owners) ---------------- */
  const logState = { who: '', items: [], more: false, people: [], loading: false, err: '', loaded: false };
  async function loadLog(more) {
    if (logState.loading) return;
    logState.loading = true;
    try {
      const last = more && logState.items.length ? logState.items[logState.items.length - 1].id : '';
      const r = await api('GET', `/api/team/audit?email=${encodeURIComponent(logState.who)}${last ? '&before=' + last : ''}`);
      logState.items = more ? logState.items.concat(r.items) : r.items;
      logState.more = r.more; logState.people = r.people; logState.err = ''; logState.loaded = true;
    } catch (e) {
      if (e.status === 401) { logState.loading = false; logout(e.message); return; }
      logState.err = e.message;
    }
    logState.loading = false;
    if (view === 'log') render();
  }
  function logView() {
    if (!logState.loaded && !logState.err && !logState.loading) setTimeout(() => loadLog(false), 0);
    const opts = logState.people.filter(p => p.email).sort((a, b) => (b.owner ? 1 : 0) - (a.owner ? 1 : 0) || (a.name || a.email).localeCompare(b.name || b.email))
      .map(p => `<option value="${esc(p.email)}" ${p.email === logState.who ? 'selected' : ''}>${esc((p.name || p.email.split('@')[0]) + (p.owner ? ' (owner)' : '') + ' · ' + p.email)}</option>`).join('');
    let day = '';
    const rows = logState.items.map(x => {
      const d = new Date(x.at), k = d.toDateString();
      const head = k !== day ? `<li class="log-day">${esc(fmtD(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}</li>` : '';
      day = k;
      const kind = /^(Entró|Signed in)/.test(x.action) ? 'in' : /(Añadió|Quitó|rol|Added|Removed|role)/.test(x.action) ? 'team' : 'web';
      return `${head}<li class="row lg ${kind}"><span class="muted">${esc(fmtD(d, { hour: '2-digit', minute: '2-digit' }))}</span><b class="nm" style="${x.color ? `--c:${esc(x.color)}` : ''}" title="${esc(x.email)}">${esc(x.name || x.email)}</b><span>${esc(x.action)}</span></li>`;
    }).join('');
    return `<div class="head"><div><p class="eyebrow">Who did what</p><h1>HISTORY</h1></div>
        <select class="log-who" aria-label="View history of"><option value="">Whole team</option>${opts}</select></div>
      <p class="info lead">Everything that happens in the panel: who signs in, what they publish, what they delete and team changes. Only owners can see it.</p>
      ${logState.err ? `<p class="login-error" role="alert">${esc(logState.err)}</p>` : ''}
      <ol class="list log">${rows || `<li class="empty">${logState.loading || !logState.loaded ? 'Loading…' : 'Nothing yet.'}</li>`}</ol>
      ${logState.more ? `<button type="button" class="btn ghost log-more" data-act="log-more"${logState.loading ? ' disabled' : ''}>Show more</button>` : ''}`;
  }

  function rolePerms(form) {
    const perms = {}, rank = { '': 0, view: 1, edit: 2, delete: 2 }; // «Edit» incluye borrar
    for (const sec of teamData.sections) {
      const lv = rank[form.querySelector(`input[name="${sec.id}"]:checked`)?.value || ''];
      perms[sec.id] = {};
      for (const a of sec.actions) perms[sec.id][a] = lv >= rank[a];
    }
    if (perms.calendar?.view && (form.querySelector('input[name="cal_mix"]:checked')?.value === 'on' || form.querySelector('input[type=checkbox][name="cal_mix"]')?.checked)) perms.calendar.mixtapes = true;
    const tabs = {};
    form.querySelectorAll('input[name^="ctab:"]:checked').forEach(i => { if (i.value) tabs[i.name.slice(5)] = i.value; });
    perms.chain = { ...(perms.chain || {}), tabs };
    return perms;
  }
  // tu foto de perfil: se recorta cuadrada (256 px) en el navegador y se sube
  async function setMyPhoto(file) {
    try {
      if (!/^image\//.test(file.type)) throw new GhError('Choose an image.');
      const img = await createImageBitmap(file);
      const side = Math.min(img.width, img.height), c = document.createElement('canvas');
      c.width = c.height = 256;
      c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
      const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.88));
      const r = await (await authFetch('/api/me/avatar', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob })).json();
      auth.user.picture = r.picture; saveMe({ picture: r.picture });
      toast('Photo updated'); teamData = null; render(); if ($('#sheet')?.open) meSheet();
    } catch (e) { toast(e.message); }
  }
  async function teamAction(fn, okMsg, errBox) {
    busy = true;
    try { await fn(); if (okMsg) toast(okMsg); closeSheet(); teamData = null; await loadTeam(); }
    catch (e) {
      if (e.status === 401) { logout(e.message); return; }
      if (errBox) { errBox.textContent = e.message; errBox.hidden = false; } else toast(e.message);
    } finally { busy = false; }
  }

  /* Qué enlaces tiene cada uno (encendido = puesto) */
  const CHIP = { spotify_link: 'Spotify', soundcloud_link: 'SoundCloud', youtube_link: 'YouTube', stream_link: 'Smart link' };
  const ICON = {
    spotify_link: '<circle cx="12" cy="12" r="9.5"/><path d="M7.2 9.6c3.3-.9 7-.5 9.8 1.1M7.7 12.8c2.7-.7 5.6-.4 7.9.9M8.2 15.8c2.1-.5 4.2-.3 6 .7"/>',
    soundcloud_link: '<path d="M3.5 15.5v-2M6.5 16.5v-5M9.5 16.5v-7"/><path d="M12.5 16.5V8.6a5 5 0 0 1 5.6 4 2.9 2.9 0 0 1 .4 5.9h-6"/>',
    youtube_link: '<rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="M10.2 9.4v5.2l4.4-2.6z" fill="currentColor" stroke="none"/>',
    stream_link: '<path d="M10 13.5a4.5 4.5 0 0 0 6.8.5l2.7-2.7a4.5 4.5 0 0 0-6.4-6.4l-1.5 1.5"/><path d="M14 10.5a4.5 4.5 0 0 0-6.8-.5l-2.7 2.7a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5"/>',
  };
  const ico = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;
  const linkChips = (x, keys) => `<span class="links">${keys.map(k => x[k]
    ? `<a class="lk on" href="${esc(x[k])}" target="_blank" rel="noopener" title="${CHIP[k]}" aria-label="${CHIP[k]}">${ico(k)}</a>`
    : `<span class="lk" title="No ${CHIP[k]}" aria-label="No ${CHIP[k]}">${ico(k)}</span>`).join('')}</span>`;

  /* Releases */
  function releaseRows() {
    const q = filter.trim().toLowerCase();
    const rows = repo.releases.map((r, i) => ({ r, i })).filter(({ r }) => !q || [r.title, r.artist, catOf(r)].join(' ').toLowerCase().includes(q));
    if (!rows.length) return `<li class="empty">Nothing matches “${esc(filter)}”.</li>`;
    return rows.map(({ r, i }) => `
      <li class="row item"${can('releases', 'edit') ? ` data-rel-open="${esc(keyOf(r))}" title="See stats"` : ''}>
        <span class="pos">${i + 1}</span>
        ${imgTag(r.image, 'thumb')}
        <span class="meta"><b>${esc(r.title || 'Untitled')}</b><span>${esc(r.artist || '')}</span></span>
        <span class="cat">${esc(catOf(r))}</span>
        ${linkChips(r, ['spotify_link', 'soundcloud_link', 'youtube_link', 'stream_link'])}
        <span class="swatch" style="--c:${esc(hex6(r.color) || '#ffffff')}" title="${esc(r.color || '')}"></span>
        ${i === 0 ? '<span class="feat">Cover</span>' : '<span></span>'}
        ${can('releases', 'edit') ? `<button type="button" class="btn ghost sm" data-act="edit-release" data-key="${esc(keyOf(r))}">Edit</button>` : '<span></span>'}
      </li>`).join('');
  }
  /* ---------------- Home: lo importante de un vistazo ---------------- */
  // plays y seguidores públicos (YouTube, SoundCloud): el servidor los pone al día cada 30 min; aquí se piden cada 5 min mientras miras Home
  let stats = null, statsAt = 0;
  // Visitas de la web (abajo en Home): 5 totales; el que se pulsa enseña su gráfica
  let visits = null, visitsPer = 'd30', visitsMenu = false;
  const VISIT_PER = [['today', 'Today'], ['d7', 'Last 7 days'], ['d30', 'Last 30 days'], ['m12', 'Last 12 months'], ['all', 'All time']];
  function visitsBox() {
    if (!visits) return `<section class="hm-box hm-visits"><div class="hm-vt"><p class="hm-vh">Website visits</p><p class="hm-vs"><b class="hm-ghost">0</b><small>Loading…</small></p><div class="hm-vdd hm-ghost"><button type="button" class="hm-vbtn" disabled>${VISIT_PER.find(x => x[0] === visitsPer)[1]}<svg viewBox="0 0 24 24" aria-hidden="true"></svg></button></div></div><div class="ch-plot hm-vplot"></div></section>`;
    const per = visitsPer, list = visits.bars[per] || [], top = Math.max(0, ...list.map(x => x.v));
    const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000].find(v => v * 3 >= top) || Math.ceil(top / 3e4) * 1e4, yMax = step * Math.max(1, Math.ceil(top / step));
    const grid = []; for (let v = 0; v <= yMax; v += step) grid.push(v);
    const loc = (t, o) => fmtD(t, { timeZone: 'UTC', ...o });   // las horas ya vienen en hora local
    const lab = x => per === 'today' ? loc(x.t, { hour: '2-digit', minute: '2-digit' }) : per === 'm12' || per === 'all' ? loc(x.t, { month: 'short', year: 'numeric' }) : loc(x.t, { weekday: 'short', day: 'numeric', month: 'short' });
    const tick = x => per === 'today' ? loc(x.t, { hour: '2-digit' }) + 'h' : per === 'm12' || per === 'all' ? loc(x.t, { month: 'short' }) : loc(x.t, { day: 'numeric', month: 'short' });
    const N = list.length, every = per === 'today' ? 3 : per === 'd7' ? 1 : per === 'd30' ? 5 : per === 'm12' ? 1 : Math.max(1, Math.ceil(N / 12));
    const nowH = Date.now() - new Date().getTimezoneOffset() * 60e3;
    const bars = list.map((x, i) => `<span class="ch-bar${per === 'today' && x.t > nowH ? ' fut' : ''}" tabindex="0" data-tip="${esc(lab(x))}|${x.v}|v" aria-label="${esc(lab(x))}: ${x.v} visits"><i style="height:${(x.v / yMax * 100).toFixed(2)}%"></i>${(N - 1 - i) % every === 0 ? `<em${i === N - 1 && N > 12 ? ' class="end"' : ''}>${esc(tick(x))}</em>` : ''}</span>`).join('');
    const u = visits.visitors || {}, tot = visits.total[per] || 0, vis = u[per];
    const pl = (n, w) => `<b>${fmtN(n)}</b><small>${w}${n === 1 ? '' : 's'}</small>`;
    return `<section class="hm-box hm-visits" aria-label="Website visits">
      <div class="hm-vt"><p class="hm-vh">Website visits</p>
        <p class="hm-vs">${pl(tot, 'visit')}${vis != null ? `<i></i>${pl(vis, 'visitor')}` : ''}</p>
        <div class="hm-vdd${visitsMenu ? ' open' : ''}"><button type="button" class="hm-vbtn" data-vmenu aria-haspopup="listbox" aria-expanded="${visitsMenu}">${VISIT_PER.find(x => x[0] === per)[1]}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
          <ul class="hm-vlist" role="listbox" aria-label="Period">${VISIT_PER.map(([k, l]) => `<li><button type="button" role="option" class="${per === k ? 'on' : ''}" data-vper="${k}" aria-selected="${per === k}">${l}</button></li>`).join('')}</ul></div></div>
      <div class="ch-plot hm-vplot">
        <div class="ch-grid">${grid.map(v => `<span style="bottom:${(v / yMax * 100).toFixed(2)}%"><em>${fmtN(v)}</em></span>`).join('')}</div>
        <div class="ch-bars${N > 40 ? ' dense' : ''}">${bars}</div>
        <div class="ch-tip" hidden></div>
      </div>
    </section>`;
  }
  function homeFit() {
    const hm = document.querySelector('.hm'); if (!hm) return;
    hm.style.zoom = '';
    const over = document.documentElement.scrollHeight - innerHeight;
    if (over > 0) { const r = hm.getBoundingClientRect(), z = Math.max(.7, (r.height - over - 4) / r.height); hm.style.zoom = z.toFixed(3); }
  }
  addEventListener('resize', () => { if (view === 'home') homeFit(); });
  document.fonts?.ready.then(() => { if (view === 'home') homeFit(); });
  document.addEventListener('click', e => {
    const m = e.target.closest?.('[data-vmenu]'), b = e.target.closest?.('[data-vper]');
    if (!m && !b) { if (visitsMenu) { visitsMenu = false; document.querySelector('.hm-vdd')?.classList.remove('open'); } return; }
    if (m) { visitsMenu = !visitsMenu; const dd = document.querySelector('.hm-vdd'); dd?.classList.toggle('open', visitsMenu); dd?.querySelector('[data-vmenu]')?.setAttribute('aria-expanded', visitsMenu); return; }
    visitsPer = b.dataset.vper; visitsMenu = false;
    const box = document.querySelector('.hm-visits'); if (box) { const t = document.createElement('div'); t.innerHTML = visitsBox(); box.replaceWith(t.firstElementChild); }
  });
  async function loadStats() {
    if (!auth) return;
    statsAt = Date.now();
    const home = () => { if (auth && view === 'home' && !editing) render(); };
    await Promise.all([
      api('GET', '/api/stats').then(r => { stats = r; home(); }).catch(() => { /* se queda lo último */ }),
      api('GET', `/api/visits?tz=${-new Date().getTimezoneOffset()}`).then(r => { visits = r; home(); }).catch(() => { /* se queda lo último */ }),
    ]);
  }
  setInterval(() => { if (auth && view === 'home' && !document.hidden) loadStats(); }, 5 * 60e3);
  const fmtN = n => n == null ? '—' : Number(n).toLocaleString('en-US');
  const SOCIAL_ICO = {
    sc: '<path d="M2 15.5v-3M5 16.5v-6M8 16.5v-8M11 16.5V7.5c4.5-1.8 8 .6 8.6 4.4A2.6 2.6 0 0 1 19.5 17H11"/>',
    yt: '<rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="m10 9 5 3-5 3z"/>',
    sp: '<circle cx="12" cy="12" r="9.5"/><path d="M7 9.5c3.5-1 7.3-.6 10 1M7.6 12.6c2.9-.8 5.9-.4 8.2.9M8.3 15.5c2.2-.5 4.4-.2 6.2.8"/>',
    all: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    web: '<circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19M12 2.5c2.6 2.6 3.9 5.8 3.9 9.5s-1.3 6.9-3.9 9.5c-2.6-2.6-3.9-5.8-3.9-9.5s1.3-6.9 3.9-9.5z"/>',
    dj: '<circle cx="12" cy="12" r="9.5"/><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3"/>',
    dz: '<path d="M3 18h3M8 18h3M13 18h3M18 18h3M8 14h3M13 14h3M18 14h3M13 10h3M18 10h3M18 6h3"/>',
  };
  // «New responses» y los últimos demos: owners y quien tenga el formulario de demos o el release form
  const DEMO_FORMS = ['f_demosubmissi', 'f_releaseform'];
  const demoAccess = () => isOwnerNow() || (preview ? DEMO_FORMS.some(id => roleFormLevel(preview, { id })) : DEMO_FORMS.some(id => (unseen.access || []).includes(id)));
  const agoTxt = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60e3)); return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };
  function homeGrid(left, right) {
    const L = left.filter(Boolean), R = right.filter(Boolean), n = Math.max(L.length, R.length, 1);
    const cells = (list, col) => list.map((h, i) => `<div class="hm-cell" style="grid-column:${col};grid-row:${i + 1}${i === list.length - 1 && list.length < n ? ' / ' + (n + 1) : ''}">${h}</div>`).join('');
    return cells(L, 1) + cells(R, 2);
  }
  /* ---------------- Aviso de arriba de la web (solo owners) ---------------- */
  let siteNote = null, siteNoteLoading = false;
  function siteNoteBtn() {
    if (!siteNote && !siteNoteLoading) {
      siteNoteLoading = true;
      fetch('/api/public/notice', { cache: 'no-store' }).then(r => r.json()).then(v => { siteNote = v; if (view === 'home') render(); }).catch(() => {}).finally(() => { siteNoteLoading = false; });
    }
    const on = !!siteNote?.on;
    return `<button type="button" class="sn-btn${on ? ' on' : ''}" data-act="site-note" title="The message shown at the top of horizonrcrds.com"><i aria-hidden="true"></i>Site message<b>${on ? 'On' : 'Off'}</b></button>`;
  }
  function siteNoteSheet() {
    const v = siteNote || { on: false, title: '', text: '' };
    sheet(`<form id="sn-form">
      <div class="sheet-head"><h2>Site message</h2><button type="button" class="btn ghost sm" data-sn-x>Close</button></div>
      <p class="info sm-txt">A thin bar at the top of horizonrcrds.com. Visitors can close it; if you change it, it shows again.</p>
      <label class="sn-on"><input type="checkbox" name="on"${v.on ? ' checked' : ''}> Show it on the site</label>
      <div class="field"><label for="sn-t">Title</label><input id="sn-t" name="title" maxlength="80" value="${esc(v.title || '')}" placeholder="HORIZON RCRDS is taking a break"></div>
      <div class="field"><label for="sn-x">Message</label><input id="sn-x" name="text" maxlength="220" value="${esc(v.text || '')}" placeholder="Happy holidays! Demos are still open — see you in 2027."></div>
      <p class="ed-error" role="alert" hidden></p>
      <div class="confirm-actions"><button type="submit" class="btn primary">Save</button></div>
    </form>`);
  }
  document.addEventListener('click', e => {
    if (e.target.closest('[data-act="site-note"]')) { if (isOwnerNow()) siteNoteSheet(); return; }
    if (e.target.closest('[data-sn-x]')) closeSheet();
  });
  document.addEventListener('submit', async e => {
    const f = e.target.closest('#sn-form'); if (!f) return;
    e.preventDefault();
    const box = f.querySelector('.ed-error'), btn = f.querySelector('[type=submit]');
    btn.disabled = true; box.hidden = true;
    try {
      siteNote = await api('POST', '/api/notice', { on: f.elements.on.checked, title: f.elements.title.value, text: f.elements.text.value });
      closeSheet(); toast(siteNote.on ? 'The message is now on the site' : 'The message is off'); if (view === 'home') render();
    } catch (err) { box.textContent = err.message; box.hidden = false; btn.disabled = false; }
  });
  // mientras llegan los datos, cada tarjeta ocupa ya lo mismo que con ellos (si no, al llegar crecía y la Home entera se encogía):
  // se reservan tantas filas como hubo la última vez
  const homeRows = (k, n) => { const key = 'hz_home_' + k; try { if (n == null) return Math.min(3, +(localStorage.getItem(key) ?? 3)); if (!preview) localStorage.setItem(key, n); } catch { /* nada */ } return n ?? 3; };
  const homeWait = (k, row) => { const n = homeRows(k); return n ? `<ul aria-label="Loading">${`<li class="hm-ghost" aria-hidden="true">${row}</li>`.repeat(n)}</ul>` : '<p class="hm-empty">Loading…</p>'; };
  function homeView() {
    const u = preview?.who ? { ...auth.user, ...preview.who } : auth.user, h = new Date().getHours();
    const hi = h < 6 ? 'Good night' : h < 13 ? 'Good morning' : h < 20 ? 'Good afternoon' : 'Good evening';
    const who = (u.name || u.email.split('@')[0]).split(/\s+/)[0];
    const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
    if (Date.now() - statsAt > 5 * 60e3) setTimeout(loadStats, 0);
    if (can('calendar') && !calData && !calLoading && !calErr) setTimeout(loadCalendar, 0);
    if (can('contracts') && !preview && !ctData && !ctLoading && !ctErr) setTimeout(loadContracts, 0);
    const card = (v, html, cls = '') => `<button type="button" class="hm-card ${cls}" data-view="${v}">${html}</button>`;
    const ico = k => `<svg class="tab-i" viewBox="0 0 24 24" aria-hidden="true">${SOCIAL_ICO[k]}</svg>`;
    const line = (n, l) => `<span class="hm-sn"><b>${fmtN(n)}</b><small>${l}</small></span>`;
    const col = (k, name, url, rows) => `<${url ? `a href="${esc(url)}" target="_blank" rel="noopener"` : 'div'} class="hm-sc ${k}"><span class="hm-sh">${ico(k)}${name}</span>${rows.join('')}</${url ? 'a' : 'div'}>`;
    const social = (() => {
      const { sc, yt, sp } = stats || { sc: {}, yt: {}, sp: {} }, sum = (...x) => x.some(v => v != null) ? x.reduce((t, v) => t + (v || 0), 0) : null;
      const ago = stats ? Math.max(0, Math.round((Date.now() - stats.at) / 60e3)) : 0;
      return `<div class="hm-h"><p>HORIZON RCRDS in numbers</p><span class="hm-upd">${!stats ? 'Loading…' : 'Updated ' + (ago < 1 ? 'just now' : ago < 60 ? ago + ' min ago' : ago < 1440 ? Math.round(ago / 60) + ' h ago' : Math.round(ago / 1440) + ' d ago')}</span></div>
        <div class="hm-sg">
          ${col('all', 'Total', '', [line(sum(sc?.plays, yt?.views), 'Plays & views'), line(sum(sc?.followers, yt?.subs, sp?.saves), 'Followers')])}
          ${sc ? col('sc', 'SoundCloud', sc.url, [line(sc.plays, 'Plays'), line(sc.followers, 'Followers')]) : ''}
          ${yt ? col('yt', 'YouTube', yt.url, [line(yt.views, 'Views'), line(yt.subs, 'Subscribers')]) : ''}
          ${sp ? col('sp', 'Spotify', sp.url, [line(sp.saves, 'Playlist saves'), line(sp.playlists, 'Playlists')]) : ''}
        </div>`;
    })();
    // el último release, en grande y con su color
    const r = can('releases') ? repo.releases[0] : null;
    const rc = /^#[0-9a-f]{6}$/i.test(r?.color || '') ? r.color : '#ffffff', rk = parseInt(rc.slice(1), 16);
    const hero = r ? `
      <section class="hm-hero" style="--rc:${rc};--rc-rgb:${rk >> 16 & 255}, ${rk >> 8 & 255}, ${rk & 255}">
        <div class="hm-cover">${r.image ? `<img src="${esc(lightSrc(r.image, 'm'))}" alt="">` : ''}</div>
        <div class="hm-info">
          <p class="hm-k">Latest release · ${esc(r.catalog || '')}</p>
          <h2>${esc(r.title)}</h2>
          <p class="hm-a">${esc(r.artist)}</p>
          <div class="hm-links">
            ${r.spotify_link ? `<a href="${esc(r.spotify_link)}" target="_blank" rel="noopener">Spotify</a>` : ''}
            ${r.youtube_link ? `<a href="${esc(r.youtube_link)}" target="_blank" rel="noopener">YouTube</a>` : ''}
            ${r.soundcloud_link ? `<a href="${esc(r.soundcloud_link)}" target="_blank" rel="noopener">SoundCloud</a>` : ''}
            <button type="button" class="hm-go" data-view="releases">All releases →</button>
          </div>
        </div>
      </section>` : '';
    // lo que pide atención
    const att = [];
    if (demoAccess()) { const n = badgeCount(); att.push(card('forms', `${navIcon('forms')}<span class="hm-n">${n}</span><span class="hm-l">${n === 1 ? 'New response' : 'New responses'}</span>`, n ? 'hot' : '')); }
    if (can('contracts') && !preview) {
      const fresh = ctBadgeCount(), wait = ctData ? ctData.contracts.filter(c => !isTpl(c) && c.status === 'sent').length : null;
      att.push(card('contracts', `${navIcon('contracts')}<span class="hm-n">${fresh || (wait ?? '·')}</span><span class="hm-l">${fresh ? (fresh === 1 ? 'New signature' : 'New signatures') : 'Awaiting signature'}</span>`, fresh ? 'hot' : ''));
    }
    if (canMail() && !mail.info && !mail.loading && !mail.err) setTimeout(() => loadMail(), 0);
    if (canMail()) { const n = mail.info?.counts?.primary ?? mail.info?.unread; att.push(card('mail', `${navIcon('mail')}<span class="hm-n">${n == null ? (mail.err ? '—' : '<i class="hm-spin" aria-label="Loading"></i>') : n > 99 ? '99+' : n}</span><span class="hm-l">Unread emails</span>`, n ? 'hot' : '')); }
    // próximas fechas
    let next = '';
    if (can('calendar')) {
      const t = todayIso(), items = calData ? (calMixOnly() ? calData.items.filter(x => x.kind === 'mixtape') : calData.items).filter(x => x.date >= t).slice(0, 3) : null;
      if (items) homeRows('next', items.length);
      next = `
        <section class="hm-box hm-next">
          <div class="hm-h"><p>Coming up</p><button type="button" class="hm-go" data-view="calendar">Calendar →</button></div>
          ${!items ? (calErr ? `<p class="hm-empty">${esc(calErr)}</p>` : homeWait('next', '<span class="hm-d"><b>0</b><small>-</small></span><span class="hm-t"><small>-</small><b>-</b></span><span class="hm-left">-</span>')) : !items.length ? '<p class="hm-empty">Nothing scheduled.</p>' : `<ul>${items.map(x => { const b = calBits(x.date), n = calDaysLeft(x.date); return `
            <li class="${n <= 7 ? 'soon' : ''}"><span class="hm-d"><b>${b.day}</b><small>${b.mon}</small></span>
              <span class="hm-t"><small>${CAL_KIND[x.kind] || esc(x.kind)}</small><b>${x.artist ? esc(x.artist) + ' - ' : ''}${esc(x.title)}</b></span>
              <span class="hm-left">${calLeftTxt(n)}</span></li>`; }).join('')}</ul>`}
        </section>`;
    }
    // el catálogo
    const cat = [['releases', 'Releases', Math.max(repo.releases.length, ...repo.releases.map(r => +(String(r.catalog || '').match(/(\d+)\s*$/) || [])[1] || 0))], ['radio', 'Mixtapes', repo.mixtapes.length], ['playlists', 'Playlists', repo.playlists.length]].filter(([v]) => can(v))
      .map(([v, l, n]) => `<button type="button" class="hm-cat" data-view="${v}">${navIcon(v)}<b>${n}</b><small>${l}</small></button>`).join('');
    let feed = '';
    if (demoAccess() && !preview) {
      const ls = unseen.latest;   // (sin definir = aún no ha llegado)
      if (ls) homeRows('demos', ls.length);
      feed = `<section class="hm-box hm-feed"><div class="hm-h"><p>Latest demos</p><button type="button" class="hm-go" data-view="forms">Forms →</button></div>
        ${!ls ? homeWait('demos', '<button type="button" tabindex="-1"><span class="hm-t"><b>-</b><small>-</small></span><span class="hm-left">-</span></button>') : ls.length ? `<ul>${ls.map(x => `<li class="${x.seen ? '' : 'new'}"><button type="button" data-view="forms"><span class="hm-t"><b>${esc(x.track || '(no title)')}</b><small>${esc(x.artist || '—')}</small></span><span class="hm-left">${agoTxt(x.at)}</span></button></li>`).join('')}</ul>` : '<p class="hm-empty">No demos yet.</p>'}</section>`;
    } else if (can('releases')) {
      feed = `<section class="hm-box hm-feed"><div class="hm-h"><p>Recent releases</p><button type="button" class="hm-go" data-view="releases">All →</button></div>
        <ul>${repo.releases.slice(1, 4).map(x => `<li><button type="button" data-view="releases">${x.image ? `<img src="${esc(lightSrc(x.image, 's'))}" alt="">` : ''}<span class="hm-t"><b>${esc(x.title)}</b><small>${esc(x.artist)}</small></span><span class="hm-left">${esc(x.catalog || '')}</span></button></li>`).join('')}</ul></section>`;
    }
    return `
      <div class="head hm-head" style="--c:${esc(u.color || '#ffffff')}">
        <span class="hm-av">${u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">` : `<b>${esc(who.slice(0, 1).toUpperCase())}</b>`}</span>
        <div><p class="eyebrow">${esc(today)}</p><h1 class="hm-hi">${hi}, <span class="hm-me">${esc(who)}</span></h1></div>
        ${isOwnerNow() ? siteNoteBtn() : ''}
      </div>
      <div class="hm">${homeGrid(
        [hero, `<section class="hm-box hm-social" aria-label="HORIZON RCRDS in numbers">${social}</section>`, next,
          isOwnerNow() ? `<button type="button" class="hm-box hm-player" data-view="player">${navIcon('player')}<b>Player</b><small>30-second previews of each release</small><span>Open →</span></button>` : ''],
        [att.length ? `<section class="hm-att n${att.length}">${att.join('')}</section>` : '', cat ? `<section class="hm-box hm-cats">${cat}</section>` : '', feed])}
        <div class="hm-cell hm-vcell">${visitsBox()}</div></div>`;
  }
  function releasesView() {
    return `
      <div class="head">
        <div><p class="eyebrow">Discography</p><h1>RELEASES <span class="count">${repo.releases.length}</span></h1></div>
        ${can('releases', 'edit') ? '<button type="button" class="btn primary" data-act="new-release">+ New release</button>' : ''}
      </div>
      <input class="search" type="search" id="rel-filter" placeholder="Search" aria-label="Search releases" value="${esc(filter)}">
      <ol class="list" id="rel-list">${releaseRows()}</ol>
      ${excludedHtml('release')}`;
  }

  /* ---------------- Stats de cada release (pestaña «Stats» del editor) ---------------- */
  const trackStats = {}, trackLoading = {}, trackErr = {};
  async function loadTrack(id, fresh, tries = 0) {
    trackLoading[id] = true; trackErr[id] = '';
    try {
      const d = await api('GET', `/api/tracks/${encodeURIComponent(id)}${fresh ? '?fresh=1' : tries ? '?wait=1' : ''}`);
      trackStats[id] = d;
      // se estaba poniendo al día por detrás: se pregunta en un momento si ya acabó (sin pedir otra puesta al día), hasta 4 veces
      if (d.refreshing && tries < 4) setTimeout(() => { if (editing?.orig?.id === id) loadTrack(id, false, tries + 1); }, 9000);
    } catch (e) { trackErr[id] = e.message; }
    finally { trackLoading[id] = false; }
    const b = $('#ts-body'), r = editing?.orig;
    if (b && r?.id === id) b.innerHTML = tsBody(r);
  }
  function tsChart(h, released) {
    let pts = (h || []).filter(x => x.sc_plays != null || x.yt_views != null);
    // el día que salió tenía 0: así la gráfica arranca desde el lanzamiento y no hay que esperar días
    if (/^\d{4}-\d{2}-\d{2}$/.test(released || '') && pts.length && released < pts[0].day) pts = [{ day: released, sc_plays: 0, yt_views: 0, start: true }, ...pts];
    if (pts.length < 2) return '<p class="ts-empty">The graph fills in day by day: it shows how plays grow from the first day the numbers were read.</p>';
    const W = 600, H = 150, P = 6, t = x => Date.parse(x.day + 'T12:00:00Z'), t0 = t(pts[0]), tn = t(pts[pts.length - 1]) - t0 || 1;
    const line = (k, cls) => {
      const v = pts.filter(x => x[k] != null && (!x.start || pts.some(y => !y.start && y[k] != null)));
      if (v.length < 2) return '';
      const hi = Math.max(...v.map(x => x[k])) || 1;
      return `<polyline class="${cls}" points="${v.map(x => `${(P + (t(x) - t0) / tn * (W - 2 * P)).toFixed(1)},${(H - P - x[k] / hi * (H - 2 * P)).toFixed(1)}`).join(' ')}"/>`;
    };
    const f = d => new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.slice(0, 4) !== String(new Date().getFullYear()) ? { year: 'numeric' } : {}) });
    return `<svg class="ts-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${line('sc_plays', 'l-sc')}${line('yt_views', 'l-yt')}</svg>
      <div class="ts-axis"><span>${pts[0].start ? 'Release · ' : ''}${f(pts[0].day)}</span><span class="ts-leg"><i class="l-sc"></i>SoundCloud plays <i class="l-yt"></i>YouTube views</span><span>${f(pts[pts.length - 1].day)}</span></div>`;
  }
  function tsBody(r) {
    const d = trackStats[r.id];
    if (!d) return trackErr[r.id] ? `<p class="login-error" role="alert">${esc(trackErr[r.id])}</p>` : '<p class="info">Reading the numbers from SoundCloud, YouTube, Spotify, Deezer and 1001Tracklists… (the first time takes a few seconds)</p>';
    const s = d.stats || {}, sc = s.sc, yt = s.yt, dj = s.dj, dz = s.dz;
    const ico = k => SOCIAL_ICO[k] ? `<svg class="tab-i" viewBox="0 0 24 24" aria-hidden="true">${SOCIAL_ICO[k]}</svg>` : '';
    const tile = (k, n, l, url) => `<${url ? `a href="${esc(url)}" target="_blank" rel="noopener"` : 'div'} class="ts-tile ${k}">${ico(k)}<b>${fmtN(n)}</b><small>${l}</small></${url ? 'a' : 'div'}>`;
    const ext = (url, html) => url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${html}</a>` : html;
    const ago = Math.max(0, Math.round((Date.now() - (s.at || 0)) / 60e3));
    const pl = d.playlists || [];
    const owner = isOwnerNow();
    return `
      <div class="ts-kpis">
        ${tile('sc', sc?.plays, 'Plays', sc?.url)}${tile('sc', sc?.likes, 'Likes', sc?.url)}${tile('sc', sc?.reposts, 'Reposts', sc?.url)}${tile('sc', sc?.comments, 'Comments', sc?.url)}
        ${tile('yt', yt?.views, 'Views', yt?.url)}${tile('yt', yt?.likes, 'Likes', yt?.url)}
        ${tile('dj', dj?.plays, 'DJ sets', dj?.url)}${tile('dz', dz?.rank, 'Deezer rank', dz?.url)}
      </div>
      <div class="ts-grid">
        <div class="ts-card ts-chart"><p class="ts-h">Growth</p>${tsChart(d.history, sc?.released)}</div>
        <div class="ts-card"><p class="ts-h">Spotify playlists <span>${pl.length}</span></p>
          <ul class="ts-list">${pl.length ? pl.map(p => `<li>${ext(p.url, `<b>${esc(p.name)}</b><small>${esc(p.owner)}${p.followers != null ? ' · ' + fmtN(p.followers) + ' saves' : ''}</small>`)}<span class="ts-pos">#${p.position}</span></li>`).join('') : `<li class="ts-none">Not in any of the ${d.watched} playlists we watch${d.watchedChecked < d.watched ? ` (${d.watchedChecked} checked so far)` : ''}.</li>`}</ul>
          ${owner ? '<form class="ts-watch" novalidate><input name="link" type="url" placeholder="Watch another playlist: open.spotify.com/playlist/…" autocomplete="off" spellcheck="false" aria-label="Spotify playlist link"><button type="submit" class="btn ghost sm">Watch</button></form>' : ''}
        </div>
        <div class="ts-card"><p class="ts-h">Reposted on SoundCloud by <span>${(sc?.reposters || []).length}</span></p>
          <ul class="ts-list">${(sc?.reposters || []).length ? sc.reposters.map(u => `<li>${ext(u.url, `${u.avatar ? `<img src="${esc(u.avatar)}" alt="" loading="lazy">` : ''}<b>${esc(u.name)}</b>`)}<span class="ts-pos">${fmtN(u.followers)} followers</span></li>`).join('') : '<li class="ts-none">No reposts yet.</li>'}</ul>
        </div>
        <div class="ts-card"><p class="ts-h">DJ support &amp; other uploads</p>
          <ul class="ts-list">
            <li>${ext(dj?.url, `<b>${dj?.plays ? `Played in ${fmtN(dj.plays)} DJ set${dj.plays === 1 ? '' : 's'}` : 'No DJ sets found yet'}</b><small>1001Tracklists${dj?.url ? ' · open to see which DJs' : ''}</small>`)}</li>
            ${(dj?.others || []).map(o => `<li>${ext(o.url, `<b>${esc(o.name)}</b><small>1001Tracklists${o.label ? ' · ' + esc(o.label) : ''}</small>`)}<span class="ts-pos">${fmtN(o.plays)} sets</span></li>`).join('')}
            ${(s.ytOthers || []).map(v => `<li>${ext(v.url, `<b>${esc(v.title)}</b><small>YouTube · ${esc(v.channel)}</small>`)}<span class="ts-pos">${fmtN(v.views)} views</span></li>`).join('')}
          </ul>
        </div>
      </div>
      <p class="ts-foot">Updated ${ago < 1 ? 'just now' : ago < 60 ? ago + ' min ago' : ago < 1440 ? Math.round(ago / 60) + ' h ago' : Math.round(ago / 1440) + ' d ago'}${d.refreshing ? ' · updating…' : ''}${(s.failed || []).length ? ` · couldn’t read now: ${esc(s.failed.join(', '))} (showing the last numbers)` : ''} · <button type="button" class="ts-re" data-ts-re>Update now</button></p>`;
  }
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-ts]'), re = e.target.closest('[data-ts-re]');
    if ((!b && !re) || !editing || editing.view !== 'releases' || !editing.orig?.id) return;
    const id = editing.orig.id;
    if (re) { if (!trackLoading[id]) { re.disabled = true; re.textContent = 'Updating…'; loadTrack(id, true); } return; }
    editing.tab = b.dataset.ts;
    const stats = editing.tab === 'stats', ts = $('#ts'), ed = $('#ed');
    if (ts) ts.hidden = !stats;
    if (ed) ed.hidden = stats;
    $$('[data-ts]').forEach(x => x.classList.toggle('is-on', x.dataset.ts === editing.tab));
    if (stats && !trackStats[id] && !trackLoading[id]) loadTrack(id);
  });
  // pulsar en un release de la lista lo abre directamente en Stats (los enlaces y el botón Edit siguen igual)
  document.addEventListener('click', e => {
    const li = e.target.closest('[data-rel-open]');
    if (!li || e.target.closest('a, button')) return;
    const index = repo.releases.findIndex(r => keyOf(r) === li.dataset.relOpen);
    if (index < 0) return;
    go('releases', { view: 'releases', key: li.dataset.relOpen, orig: repo.releases[index], index, cover: null, px: COVER_PX, tab: 'stats' });
  });
  document.addEventListener('submit', async e => {
    const f = e.target.closest('.ts-watch');
    if (!f) return;
    e.preventDefault();
    const btn = f.querySelector('button'), link = f.elements.link.value.trim();
    if (!link) return;
    btn.disabled = true; btn.textContent = 'Adding…';
    try { await api('POST', '/api/tracks/watch', { link }); toast('Playlist added: it is checked for every release now'); if (editing?.orig?.id) await loadTrack(editing.orig.id); }
    catch (err) { toast(err.message); btn.disabled = false; btn.textContent = 'Watch'; }
  });
  function releaseEditor() {
    const r = editing.orig || {}, isNew = !editing.key, n = repo.releases.length;
    const cover = editing.cover?.url || (r.image ? assetSrc(r.image) : '');
    const color = hex6(editing.color ?? r.color) || '#ffffff';
    const stats = !isNew && editing.tab === 'stats';
    const tabs = isNew ? '' : `<div class="ts-tabs" role="tablist"><button type="button" role="tab" data-ts="edit"${stats ? '' : ' class="is-on"'}>Edit</button><button type="button" role="tab" data-ts="stats"${stats ? ' class="is-on"' : ''}>Stats</button></div>`;
    if (stats && !trackStats[r.id] && !trackLoading[r.id]) setTimeout(() => loadTrack(r.id), 0);
    return `${isNew ? '' : `
      <section class="editor ts" id="ts"${stats ? '' : ' hidden'}>
        <button type="button" class="back" data-act="back">← Releases</button>
        <div class="ts-head"><h1>${esc(r.title || 'Untitled')}</h1>${tabs}</div>
        <div id="ts-body">${tsBody(r)}</div>
      </section>`}
      <form id="ed" class="editor" novalidate${stats ? ' hidden' : ''}>
        <button type="button" class="back" data-act="back">← Releases</button>
        <div class="ts-head"><h1>${isNew ? 'NEW RELEASE' : esc(r.title || 'Untitled')}</h1>${tabs}</div>
        <div class="ed-grid">
          <div class="ed-side">
            ${coverDrop(cover, r.image && !editing.cover ? P('assets/' + r.image) : '', 'Cover')}
            <p class="info" id="ed-cover-info">${coverInfo()}</p>
            <div class="field">
              <label for="f-color">Colour</label>
              <div class="color-row">
                <input type="color" id="f-color-pick" value="${esc(color)}" aria-label="Pick colour">
                <input id="f-color" name="color" value="${esc(color)}" maxlength="7" spellcheck="false" autocomplete="off">
                <span class="badge-prev" id="color-prev" style="--c:${esc(color)}">${esc(catOf(r) || nextCatalog(repo.releases))}</span>
              </div>
            </div>
          </div>
          <div class="ed-main">
            <div class="field"><label for="f-title">Title</label><input id="f-title" name="title" value="${esc(r.title || '')}" maxlength="120" autocomplete="off"></div>
            <div class="field"><label for="f-artist">Artists</label><input id="f-artist" name="artist" value="${esc(r.artist || '')}" maxlength="160" autocomplete="off"></div>
            <div class="row2">
              <div class="field"><label for="f-catalog">Catalogue no.</label><input id="f-catalog" name="catalog" value="${esc(catOf(r) || nextCatalog(repo.releases))}" maxlength="20" autocomplete="off" spellcheck="false"></div>
              <div class="field"><label for="f-position">Position</label><input id="f-position" name="position" type="number" min="1" max="${isNew ? n + 1 : n}" value="${isNew ? 1 : editing.index + 1}" inputmode="numeric"></div>
            </div>
            <p class="group">Links</p>
            <div class="field"><label for="f-stream">Stream (smart link)</label><input id="f-stream" name="stream_link" type="url" value="${esc(r.stream_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://"></div>
            <div class="field"><label for="f-spotify">Spotify</label><input id="f-spotify" name="spotify_link" type="url" value="${esc(r.spotify_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://open.spotify.com/…"></div>
            <div class="field"><label for="f-soundcloud">SoundCloud</label><input id="f-soundcloud" name="soundcloud_link" type="url" value="${esc(r.soundcloud_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://soundcloud.com/…"></div>
            <div class="field"><label for="f-youtube">YouTube</label><input id="f-youtube" name="youtube_link" type="url" value="${esc(r.youtube_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://www.youtube.com/watch?v=…"></div>
            <div class="field"><label for="f-desc">Description</label><textarea id="f-desc" name="description" rows="3" maxlength="400">${esc(r.description || '')}</textarea></div>
          </div>
        </div>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions">
          <button type="submit" class="btn primary">${isNew ? 'Publish' : 'Save changes'}</button>
          <button type="button" class="btn ghost" data-act="back">Cancel</button>
          ${isNew || !can('releases', 'delete') ? '' : `${r.soundcloud_link ? '<button type="button" class="btn ghost push" data-act="exclude-release">Exclude</button>' : ''}<button type="button" class="btn danger${r.soundcloud_link ? '' : ' push'}" data-act="delete-release">Delete</button>`}
        </div>
      </form>`;
  }
  function coverDrop(src, repoPath, label) {
    return `
      <div class="drop" data-drop>
        <input type="file" id="ed-file" class="sr-only" accept="image/jpeg,image/png,image/webp">
        <label for="ed-file" class="drop-in">
          ${src ? `<img src="${esc(src)}" ${repoPath ? `data-repo="${esc(repoPath)}"` : ''} alt="">` : ''}
          <span class="drop-hint">${src ? 'Change ' + label.toLowerCase() : `${label}<small>Drag or click · JPG, PNG or WebP</small>`}</span>
        </label>
      </div>`;
  }
  function coverInfo() {
    const c = editing?.cover;
    if (!c) return '';
    const parts = [`${c.w}×${c.h} → ${Math.min(c.w, c.h, editing.px)}×${Math.min(c.w, c.h, editing.px)}`];
    if (c.w !== c.h) parts.push('cropped to centre');
    if (c.small) parts.push(`<span class="warn">small: ${editing.px} px or more is better</span>`);
    return parts.join(' · ');
  }

  async function saveRelease(form) {
    const isNew = !editing.key, orig = editing.orig || {};
    const v = {
      title: text(form, 'title', 'Title', { missing: 'Title missing.' }),
      artist: text(form, 'artist', 'Artists', { max: 160, missing: 'Artists missing.' }),
      catalog: text(form, 'catalog', 'Catalogue no.', { max: 20, missing: 'Catalogue number missing.' }),
      stream_link: link(form, 'stream_link', 'Stream', null),
      spotify_link: link(form, 'spotify_link', 'Spotify', HOSTS.spotify),
      soundcloud_link: link(form, 'soundcloud_link', 'SoundCloud', HOSTS.soundcloud),
      youtube_link: link(form, 'youtube_link', 'YouTube', HOSTS.youtube),
      description: text(form, 'description', 'Description', { max: 400 }),
    };
    const color = hex6(form.elements.color.value);
    if (!color) throw new FieldError('color', 'Colour: enter a colour like #ff68b2.');
    if (!v.stream_link && !v.spotify_link && !v.soundcloud_link) throw new FieldError('stream_link', 'Add at least one link.');
    if (isNew && !editing.cover) throw new Error('Cover missing.');
    const pos = position(form, isNew ? repo.releases.length + 1 : repo.releases.length);

    const baseId = isNew ? (normCat(v.catalog) || v.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'release') : null;
    let image = orig.image;
    const uploads = [];
    if (editing.cover) {
      image = uniqueName(isNew ? baseId : (orig.id || normCat(catOf(orig)) || baseId || 'release'), 'jpg');
      uploads.push({ path: P('assets/' + image), blob: editing.cover.blob });
    }
    const build = fresh => {
      const list = fresh.releases.slice();
      const idx = isNew ? -1 : list.findIndex(r => keyOf(r) === editing.key);
      if (!isNew && idx < 0) throw new Error('This release is no longer on the site (deleted elsewhere). Go back to the list.');
      if (list.some((r, i) => i !== idx && normCat(catOf(r)) === normCat(v.catalog))) throw new FieldError('catalog', `There is already a release with no. ${v.catalog}.`);
      let entry;
      if (isNew) {
        let id = baseId, k = 2;
        while (list.some(r => r.id === id)) id = `${baseId}-${k++}`;
        entry = { id, catalog: v.catalog, artist: v.artist, title: v.title, image, color };
      } else {
        entry = { ...list[idx], artist: v.artist, title: v.title, image, color };
        if ('catalog_number' in entry && !('catalog' in entry)) entry.catalog_number = v.catalog; else entry.catalog = v.catalog;
      }
      for (const k of ['stream_link', 'spotify_link', 'soundcloud_link', 'youtube_link', 'description']) {
        if (v[k]) entry[k] = v[k]; else delete entry[k];
      }
      if (!isNew) list.splice(idx, 1);
      list.splice(Math.min(pos - 1, list.length), 0, entry);
      const old = idx >= 0 ? fresh.releases[idx].image : null;
      const remove = old && old !== image && safeFile(old) && !list.some(r => r.image === old) ? [P('assets/' + old)] : [];
      return { releases: list, remove };
    };
    const res = await publish(`${isNew ? 'Add' : 'Update'} release ${v.catalog} — ${v.title}`, uploads, build);
    afterPublish(res, isNew ? 'Release published' : 'Changes saved', [jsonProbe('releases.json', res.out.releases), ...uploads.map(u => fileProbe(image, u.blob))]);
    go('releases');
  }
  /* «Eliminar» only takes it off the site: if it is still on SoundCloud, the sync adds it again.
     «Excluir» also writes it to sync-ignore.json, so the SoundCloud sync (scripts/sync-soundcloud.mjs)
     never adds it again; «Allow again» in the Excluidos list undoes that. */
  const ignoreEntry = (fresh, item, name, kind) => item?.soundcloud_link
    ? [...fresh.ignore.filter(x => x.soundcloud_link !== item.soundcloud_link), { soundcloud_link: item.soundcloud_link, title: name, kind, removed: new Date().toISOString().slice(0, 10) }]
    : undefined;
  const ignoreKind = x => x.kind || (/mixtape/i.test(x.title || '') ? 'mixtape' : 'release');
  function excludedHtml(kind) {
    const list = (repo.ignore || []).filter(x => ignoreKind(x) === kind);
    if (!list.length) return '';
    return `
      <section class="excluded">
        <h2>Excluded <span class="count">${list.length}</span></h2>
        <ol class="list">${list.map(x => `
          <li class="row ex">
            <span class="meta"><b>${esc(x.title || x.soundcloud_link)}</b><span>${esc(x.removed ? 'Excluded on ' + x.removed : '')}</span></span>
            <a class="link" href="${esc(x.soundcloud_link)}" target="_blank" rel="noopener">SoundCloud ↗</a>
            ${can(kind === 'mixtape' ? 'radio' : 'releases', 'delete') ? `<button type="button" class="btn ghost sm" data-act="unexclude" data-link="${esc(x.soundcloud_link)}">Allow again</button>` : '<span></span>'}
          </li>`).join('')}
        </ol>
      </section>`;
  }
  async function unexclude(link) {
    const x = (repo.ignore || []).find(i => i.soundcloud_link === link);
    if (!x) return;
    if (!await confirmBox(`Allow “${x.title || link}” again? If it is still on SoundCloud, the sync will add it back to the site.`, 'Allow')) return;
    const res = await publish(`Allow again from SoundCloud — ${x.title || link}`, [], fresh => {
      const ignore = fresh.ignore.filter(i => i.soundcloud_link !== link);
      if (ignore.length === fresh.ignore.length) throw new Error('It was no longer excluded.');
      return { ignore };
    });
    if (res.unchanged) toast('Nothing to change'); else toast('Allowed again');
    render();
  }
  async function deleteRelease(exclude) {
    const r = editing.orig;
    if (repo.releases.length <= 1) throw new Error('The site needs at least one release.');
    const ask = exclude
      ? `Exclude “${r.title || catOf(r)}”? It is removed from the site and the SoundCloud sync won’t add it again (undo it in “Excluded”).`
      : `Delete “${r.title || catOf(r)}” from the site? Its cover is deleted too.${r.soundcloud_link ? ' If it is still on SoundCloud it will come back on the next sync (use “Exclude” to stop that).' : ''}`;
    if (!await confirmBox(ask, exclude ? 'Exclude' : 'Delete')) return false;
    const res = await publish(`${exclude ? 'Exclude' : 'Remove'} release ${catOf(r)} — ${r.title || ''}`, [], fresh => {
      const list = fresh.releases.filter(x => keyOf(x) !== editing.key);
      if (list.length === fresh.releases.length) throw new Error('This release was no longer on the site.');
      if (!list.length) throw new Error('The site needs at least one release.');
      const item = fresh.releases.find(x => keyOf(x) === editing.key), gone = item?.image;
      return {
        releases: list,
        remove: gone && safeFile(gone) && !list.some(x => x.image === gone) ? [P('assets/' + gone)] : [],
        ignore: exclude ? ignoreEntry(fresh, item, `${item?.artist || ''} - ${item?.title || ''}`, 'release') : undefined,
      };
    });
    afterPublish(res, exclude ? 'Release excluded' : 'Release deleted', [jsonProbe('releases.json', res.out.releases)]);
    go('releases');
    return true;
  }

  /* Radio (mixtapes.json): el enlace de SoundCloud rellena número, título, invitado, portada y color */
  function radioView() {
    const list = repo.mixtapes;
    return `
      <div class="head">
        <div><p class="eyebrow">Horizon Mixtapes</p><h1>MIXTAPES <span class="count">${list.length}</span></h1></div>
        ${can('radio', 'edit') ? '<button type="button" class="btn primary" data-act="new-mixtape">+ New mixtape</button>' : ''}
      </div>
      <ol class="list">${list.length ? list.map((m, i) => `
        <li class="row item">
          <span class="pos">${i + 1}</span>
          ${imgTag(m.image, 'thumb')}
          <span class="meta"><b>${esc(m.number ? 'Horizon Mixtape ' + m.number : m.title || 'Untitled')}</b><span>${esc(m.artist || '')}</span></span>
          <span class="cat">${m.preview ? '♪ Audio' : '<span class="muted">No audio</span>'}</span>
          ${linkChips(m, ['soundcloud_link', 'youtube_link'])}
          <span class="swatch" style="--c:${esc(hex6(m.color) || '#ffffff')}"></span>
          ${i === 0 ? '<span class="feat">Cover</span>' : '<span></span>'}
          ${can('radio', 'edit') ? `<button type="button" class="btn ghost sm" data-act="edit-mixtape" data-key="${esc(keyOf(m))}">Edit</button>` : '<span></span>'}
        </li>`).join('') : '<li class="empty">No mixtapes yet.</li>'}
      </ol>
      ${excludedHtml('mixtape')}`;
  }
  function nextMixNumber() {
    let n = 0;
    for (const m of repo.mixtapes) { const d = String(m.number || m.title || '').match(/(\d+)/); if (d) n = Math.max(n, Number(d[1])); }
    return '#' + String(n + 1).padStart(3, '0');
  }
  const normNumber = v => { const d = String(v).match(/^\s*#?\s*(\d+)\s*$/); return d ? '#' + d[1].padStart(3, '0') : String(v).trim(); };
  function mixtapeEditor() {
    const m = editing.orig || {}, isNew = !editing.key, n = repo.mixtapes.length;
    const cover = editing.cover?.url || (m.image ? assetSrc(m.image) : '');
    const color = hex6(editing.color ?? m.color) || '#ffffff';
    const number = m.number || nextMixNumber();
    return `
      <form id="ed" class="editor" novalidate>
        <button type="button" class="back" data-act="back">← Mixtapes</button>
        <h1>${isNew ? 'NEW MIXTAPE' : esc('Horizon Mixtape ' + (m.number || ''))}</h1>
        <div class="ed-grid">
          <div class="ed-side">
            ${coverDrop(cover, m.image && !editing.cover ? P('assets/' + m.image) : '', 'Cover')}
            <p class="info" id="ed-cover-info">${coverInfo()}</p>
            <div class="field">
              <label for="f-color">Colour</label>
              <div class="color-row">
                <input type="color" id="f-color-pick" value="${esc(color)}" aria-label="Pick colour">
                <input id="f-color" name="color" value="${esc(color)}" maxlength="7" spellcheck="false" autocomplete="off">
                <span class="badge-prev" id="color-prev" style="--c:${esc(color)}">RADIO</span>
              </div>
            </div>
          </div>
          <div class="ed-main">
            <div class="field">
              <label for="f-sc">SoundCloud link</label>
              <div class="sc-row">
                <input id="f-sc" name="soundcloud_link" type="url" value="${esc(m.soundcloud_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://soundcloud.com/horizonirecords/…">
                <button type="button" class="btn ghost" data-act="sc-fill">Fill in</button>
              </div>
              <p class="info sc-info" id="sc-info"></p>
            </div>
            <div class="field"><label for="f-yt">YouTube link</label><input id="f-yt" name="youtube_link" type="url" value="${esc(m.youtube_link || '')}" autocomplete="off" spellcheck="false" placeholder="https://www.youtube.com/watch?v=…"></div>
            <div class="row2">
              <div class="field"><label for="f-title">Title</label><input id="f-title" name="title" value="${esc(m.title || 'HORIZON RCRDS Mixtape ' + number)}" maxlength="120" autocomplete="off"></div>
              <div class="field"><label for="f-number">Nº</label><input id="f-number" name="number" value="${esc(number)}" maxlength="12" autocomplete="off" spellcheck="false"></div>
            </div>
            <div class="row2">
              <div class="field"><label for="f-artist">Guest artist</label><input id="f-artist" name="artist" value="${esc(m.artist || '')}" maxlength="120" autocomplete="off"></div>
              <div class="field"><label for="f-position">Position</label><input id="f-position" name="position" type="number" min="1" max="${isNew ? n + 1 : n}" value="${isNew ? 1 : editing.index + 1}" inputmode="numeric"></div>
            </div>
            <p class="group">Audio snippet</p>
            <div class="mx-audio" id="mx-audio">${mixAudioHtml()}</div>
          </div>
        </div>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions">
          <button type="submit" class="btn primary">${isNew ? 'Publish' : 'Save changes'}</button>
          <button type="button" class="btn ghost" data-act="back">Cancel</button>
          ${isNew || !can('radio', 'delete') ? '' : `${m.soundcloud_link ? '<button type="button" class="btn ghost push" data-act="exclude-mixtape">Exclude</button>' : ''}<button type="button" class="btn danger${m.soundcloud_link ? '' : ' push'}" data-act="delete-mixtape">Delete</button>`}
        </div>
      </form>`;
  }
  function mixAudioHtml() {
    const a = editing.audio, cur = !editing.removeAudio && editing.orig?.preview;
    const src = a?.url || (cur ? assetSrc(cur) : '');
    return `
      ${src ? `<audio controls preload="metadata" src="${esc(src)}"></audio>` : ''}
      ${a ? `<p class="info">${esc(a.name)} · ${(a.blob.size / 1048576).toFixed(1)} MB</p>` : src ? '' : '<p class="info">No snippet: on the site the button opens the mix on SoundCloud.</p>'}
      <div class="card-actions">
        <input type="file" id="mx-file" class="sr-only" accept="audio/mpeg,.mp3">
        <label for="mx-file" class="btn ghost sm">${src ? 'Change MP3' : 'Choose MP3'}</label>
        ${src ? '<button type="button" class="btn ghost sm" data-act="mx-remove-audio">Remove</button>' : ''}
      </div>`;
  }
  async function setMixAudio(file) {
    try {
      await checkMp3(file);
      if (!editing) return;
      if (editing.audio) URL.revokeObjectURL(editing.audio.url);
      editing.audio = { blob: file, url: URL.createObjectURL(file), name: file.name };
      editing.removeAudio = false;
      $('#mx-audio').innerHTML = mixAudioHtml();
      $('#ed-error').hidden = true;
    } catch (e) { showError(e); }
  }
  let scSeq = 0;
  async function scFill(force) {
    const input = $('#f-sc'), info = $('#sc-info');
    if (!input || !editing) return;
    let u;
    try { u = new URL(input.value.trim()); } catch { if (force) showError(new FieldError('soundcloud_link', 'Paste the mixtape’s SoundCloud link first.')); return; }
    if (!HOSTS.soundcloud.some(h => h.test(u.hostname))) { if (force) showError(new FieldError('soundcloud_link', 'That is not a SoundCloud link.')); return; }
    const id = ++scSeq;
    info.textContent = 'Reading SoundCloud…';
    try {
      const res = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(u.href)}`).catch(() => null);
      if (!res?.ok) throw new Error('SoundCloud can’t find that link (is it public?).');
      const o = await res.json();
      if (id !== scSeq || !editing) return;
      let title = String(o.title || '').trim();
      const by = ` by ${o.author_name || ''}`;
      if (o.author_name && title.endsWith(by)) title = title.slice(0, -by.length).trim();
      const [main, guest = ''] = title.split('|').map(x => x.trim());
      const num = (main.match(/#\s*(\d+)/) || [])[1];
      const put = (name, v) => {
        const el = $(`[name="${name}"]`);
        if (el && v && (force || !el.value.trim())) el.value = v;
      };
      put('title', main.replace(/[<>]/g, ''));
      if (num) put('number', '#' + num.padStart(3, '0'));
      put('artist', guest.replace(/[<>]/g, ''));
      let gotCover = false;
      if (o.thumbnail_url && (force || (!editing.cover && !editing.orig?.image))) {
        const t = o.thumbnail_url;
        for (const url of [t.replace('-t500x500', '-original'), t.replace('-t500x500.jpg', '-original.png'), t]) {
          const r = await fetch(url).catch(() => null);
          const type = r?.headers.get('content-type') || '';
          if (r?.ok && /^image\/(jpeg|png|webp)/.test(type)) {
            const b = await r.blob();
            if (id !== scSeq || !editing) return;
            await setCover(new File([b], 'cover', { type: b.type || type.split(';')[0] }));
            gotCover = true;
            break;
          }
        }
      }
      info.textContent = gotCover || !force ? '✓ SoundCloud details' : '✓ SoundCloud details (no cover: upload it manually)';
    } catch (e) {
      if (id === scSeq) info.textContent = e.message;
    }
  }
  async function saveMixtape(form) {
    const isNew = !editing.key, orig = editing.orig || {};
    const v = {
      soundcloud_link: link(form, 'soundcloud_link', 'SoundCloud', HOSTS.soundcloud, 'SoundCloud link missing.'),
      title: text(form, 'title', 'Title', { missing: 'Title missing.' }),
      number: normNumber(text(form, 'number', 'Number', { max: 12, missing: 'Number missing.' })),
      artist: text(form, 'artist', 'Guest artist', { max: 120 }),
      youtube_link: link(form, 'youtube_link', 'YouTube', HOSTS.youtube),
    };
    const color = hex6(form.elements.color.value);
    if (!color) throw new FieldError('color', 'Colour: enter a colour like #ff68b2.');
    if (isNew && !editing.cover) throw new Error('Cover missing (paste the SoundCloud link or upload it).');
    const pos = position(form, isNew ? repo.mixtapes.length + 1 : repo.mixtapes.length);
    const base = 'mix' + (normCat(v.number) || 'tape');
    let image = orig.image, preview = editing.removeAudio ? undefined : orig.preview;
    const uploads = [];
    if (editing.cover) { image = uniqueName(base, 'jpg'); uploads.push({ path: P('assets/' + image), blob: editing.cover.blob }); }
    if (editing.audio) { preview = uniqueName(base, 'mp3'); uploads.push({ path: P('assets/' + preview), blob: editing.audio.blob }); }
    const res = await publish(`${isNew ? 'Add' : 'Update'} mixtape ${v.number}${v.artist ? ' — ' + v.artist : ''}`, uploads, fresh => {
      const list = fresh.mixtapes.slice();
      const idx = isNew ? -1 : list.findIndex(m => keyOf(m) === editing.key);
      if (!isNew && idx < 0) throw new Error('This mixtape is no longer on the site (deleted elsewhere). Go back to the list.');
      if (list.some((m, i) => i !== idx && m.number && normCat(m.number) === normCat(v.number))) throw new FieldError('number', `There is already a mixtape ${v.number}.`);
      let entry;
      if (isNew) {
        let id = base, k = 2;
        while (list.some(m => m.id === id)) id = `${base}-${k++}`;
        entry = { id, number: v.number, title: v.title, artist: v.artist, image, color, preview, soundcloud_link: v.soundcloud_link };
      } else {
        entry = { ...list[idx], number: v.number, title: v.title, artist: v.artist, image, color, preview, soundcloud_link: v.soundcloud_link };
      }
      if (!entry.artist) delete entry.artist;
      if (!entry.preview) delete entry.preview;
      if (v.youtube_link) entry.youtube_link = v.youtube_link; else delete entry.youtube_link;
      if (!isNew) list.splice(idx, 1);
      list.splice(Math.min(pos - 1, list.length), 0, entry);
      const old = idx >= 0 ? fresh.mixtapes[idx] : {};
      const used = f => list.some(m => m.image === f || m.preview === f) || fresh.releases.some(r => r.image === f);
      const remove = [old.image !== image && old.image, old.preview !== preview && old.preview]
        .filter(f => f && safeFile(f) && !used(f)).map(f => P('assets/' + f));
      return { mixtapes: list, remove };
    });
    afterPublish(res, isNew ? 'Mixtape published' : 'Changes saved', [jsonProbe('mixtapes.json', res.out.mixtapes), ...uploads.map(u => fileProbe(u.path.split('/').pop(), u.blob))]);
    go('radio');
  }
  async function deleteMixtape(exclude) {
    const m = editing.orig;
    const ask = exclude
      ? `Exclude “Horizon Mixtape ${m.number || ''}”? It is removed from the site and the SoundCloud sync won’t add it again (undo it in “Excluded”).`
      : `Delete “Horizon Mixtape ${m.number || ''}” from the site? Its cover and audio are deleted too.${m.soundcloud_link ? ' If it is still on SoundCloud it will come back on the next sync (use “Exclude” to stop that).' : ''}`;
    if (!await confirmBox(ask, exclude ? 'Exclude' : 'Delete')) return false;
    const res = await publish(`${exclude ? 'Exclude' : 'Remove'} mixtape ${m.number || ''}`, [], fresh => {
      const list = fresh.mixtapes.filter(x => keyOf(x) !== editing.key);
      if (list.length === fresh.mixtapes.length) throw new Error('This mixtape was no longer on the site.');
      const gone = fresh.mixtapes.find(x => keyOf(x) === editing.key);
      const used = f => list.some(x => x.image === f || x.preview === f) || fresh.releases.some(r => r.image === f);
      return {
        mixtapes: list,
        remove: [gone.image, gone.preview].filter(f => f && safeFile(f) && !used(f)).map(f => P('assets/' + f)),
        ignore: exclude ? ignoreEntry(fresh, gone, gone.title || `Mixtape ${gone.number || ''}`, 'mixtape') : undefined,
      };
    });
    afterPublish(res, exclude ? 'Mixtape excluded' : 'Mixtape deleted', [jsonProbe('mixtapes.json', res.out.mixtapes)]);
    go('radio');
    return true;
  }

  /* Playlists */
  function playlistsView() {
    const list = repo.playlists;
    return `
      <div class="head">
        <div><p class="eyebrow">Curated</p><h1>PLAYLISTS <span class="count">${list.length}</span></h1></div>
        ${can('playlists', 'edit') ? '<button type="button" class="btn primary" data-act="new-playlist">+ New playlist</button>' : ''}
      </div>
      <ol class="list">${list.length ? list.map((p, i) => `
        <li class="row pl">
          <span class="pos">${i + 1}</span>
          ${imgTag(p.image, 'thumb')}
          <span class="meta"><b>${esc(p.title || 'Untitled')}</b><span>${esc(p.description || '')}</span></span>
          ${can('playlists', 'edit') ? `<button type="button" class="btn ghost sm" data-act="edit-playlist" data-index="${i}">Edit</button>` : '<span></span>'}
        </li>`).join('') : '<li class="empty">No playlists yet.</li>'}
      </ol>`;
  }
  function playlistEditor() {
    const p = editing.orig || {}, isNew = editing.index < 0, n = repo.playlists.length;
    const cover = editing.cover?.url || (p.image ? assetSrc(p.image) : '');
    return `
      <form id="ed" class="editor" novalidate>
        <button type="button" class="back" data-act="back">← Playlists</button>
        <h1>${isNew ? 'NEW PLAYLIST' : esc(p.title || 'Untitled')}</h1>
        <div class="ed-grid">
          <div class="ed-side">
            ${coverDrop(cover, p.image && !editing.cover ? P('assets/' + p.image) : '', 'Cover')}
            <p class="info" id="ed-cover-info">${coverInfo()}</p>
          </div>
          <div class="ed-main">
            <div class="field"><label for="f-title">Title</label><input id="f-title" name="title" value="${esc(p.title || '')}" maxlength="80" autocomplete="off"></div>
            <div class="field"><label for="f-desc">Description</label><textarea id="f-desc" name="description" rows="3" maxlength="300">${esc(p.description || '')}</textarea></div>
            <div class="field"><label for="f-link">Link</label><input id="f-link" name="link" type="url" value="${esc(p.link || '')}" autocomplete="off" spellcheck="false" placeholder="https://open.spotify.com/playlist/…"></div>
            <div class="field narrow"><label for="f-position">Position</label><input id="f-position" name="position" type="number" min="1" max="${isNew ? n + 1 : n}" value="${isNew ? n + 1 : editing.index + 1}" inputmode="numeric"></div>
          </div>
        </div>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions">
          <button type="submit" class="btn primary">${isNew ? 'Publish' : 'Save changes'}</button>
          <button type="button" class="btn ghost" data-act="back">Cancel</button>
          ${isNew || !can('playlists', 'delete') ? '' : '<button type="button" class="btn danger push" data-act="delete-playlist">Delete</button>'}
        </div>
      </form>`;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function findPlaylist(list) {
    if (same(list[editing.index], editing.orig)) return editing.index;
    const i = list.findIndex(p => same(p, editing.orig));
    if (i < 0) throw new Error('This playlist changed somewhere else. Go back to the list and open it again.');
    return i;
  }
  function nextPlaylistImage() {
    let n = 0;
    for (const path of [...repo.files.keys(), ...previews.keys()]) {
      const m = path.match(/(?:^|\/)assets\/playlist(\d+)\.jpg$/);
      if (m && path.startsWith(P('assets/'))) n = Math.max(n, Number(m[1]));
    }
    return `playlist${n + 1}.jpg`;
  }
  async function savePlaylist(form) {
    const isNew = editing.index < 0, orig = editing.orig || {};
    const v = {
      title: text(form, 'title', 'Title', { max: 80, missing: 'Title missing.' }),
      description: text(form, 'description', 'Description', { max: 300 }),
      link: link(form, 'link', 'Link', null, 'Link missing.'),
    };
    if (isNew && !editing.cover) throw new Error('Cover missing.');
    const pos = position(form, isNew ? repo.playlists.length + 1 : repo.playlists.length);
    let image = orig.image;
    const uploads = [];
    if (editing.cover) { image = nextPlaylistImage(); uploads.push({ path: P('assets/' + image), blob: editing.cover.blob }); }
    const res = await publish(`${isNew ? 'Add' : 'Update'} playlist — ${v.title}`, uploads, fresh => {
      const list = fresh.playlists.slice();
      const idx = isNew ? -1 : findPlaylist(list);
      const entry = isNew ? { title: v.title, description: v.description, link: v.link, image } : { ...list[idx], ...v, image };
      if (!entry.description) delete entry.description;
      if (!isNew) list.splice(idx, 1);
      list.splice(Math.min(pos - 1, list.length), 0, entry);
      const old = idx >= 0 ? fresh.playlists[idx].image : null;
      return { playlists: list, remove: old && old !== image && safeFile(old) && !list.some(p => p.image === old) && !fresh.releases.some(r => r.image === old) ? [P('assets/' + old)] : [] };
    });
    afterPublish(res, isNew ? 'Playlist published' : 'Changes saved', [jsonProbe('playlists.json', res.out.playlists), ...uploads.map(u => fileProbe(image, u.blob))]);
    go('playlists');
  }
  async function deletePlaylist() {
    const p = editing.orig;
    if (!await confirmBox(`Delete the playlist “${p.title || ''}” from the site?`)) return false;
    const res = await publish(`Remove playlist — ${p.title || ''}`, [], fresh => {
      const list = fresh.playlists.slice(), idx = findPlaylist(list);
      const [gone] = list.splice(idx, 1);
      return { playlists: list, remove: gone.image && safeFile(gone.image) && !list.some(x => x.image === gone.image) && !fresh.releases.some(r => r.image === gone.image) ? [P('assets/' + gone.image)] : [] };
    });
    afterPublish(res, 'Playlist deleted', [jsonProbe('playlists.json', res.out.playlists)]);
    go('playlists');
    return true;
  }

  /* Reproductor y logo: archivos que se sustituyen tal cual */
  const FILES = {
    player: [{ file: 'release_preview.mp3', title: 'Player audio', kind: 'audio', accept: 'audio/mpeg,.mp3' }],
  };
  const pending = new Map();   // archivo → { blob, url }
  function fileCard(f, editable) {
    const path = P('assets/' + f.file), has = repo.files.has(path) || previews.has(path), nw = pending.get(f.file);
    const src = nw?.url || (has ? assetSrc(f.file) : '');
    const media = f.kind === 'audio'
      ? (src ? `<audio controls preload="metadata" src="${esc(src)}"></audio>` : '<p class="info">No audio yet.</p>')
      : `<div class="logo-prev">${src ? `<img src="${esc(src)}" ${nw ? '' : `data-repo="${esc(path)}"`} alt="">` : '<span class="info">No image</span>'}</div>`;
    return `
      <section class="card" data-file="${esc(f.file)}">
        <h2>${esc(f.title)}${nw ? ' <span class="tag">New, not published</span>' : ''}</h2>
        ${media}
        ${nw ? `<p class="info">${esc(nw.name)} · ${(nw.blob.size / 1048576).toFixed(1)} MB</p>` : ''}
        ${editable ? `<div class="card-actions">
          <input type="file" id="file-${esc(f.file)}" class="sr-only" accept="${esc(f.accept)}" data-pick="${esc(f.file)}">
          <label for="file-${esc(f.file)}" class="btn ghost">${nw ? 'Choose another' : f.kind === 'audio' ? 'Change audio' : 'Change image'}</label>
          ${nw ? `<button type="button" class="btn primary" data-act="publish-file" data-file="${esc(f.file)}">Publish</button>
                  <button type="button" class="btn ghost" data-act="discard-file" data-file="${esc(f.file)}">Discard</button>` : ''}
        </div>` : ''}
        <p class="ed-error" role="alert" hidden></p>
      </section>`;
  }
  function filesView(which) {
    const title = which === 'player' ? 'PLAYER' : 'LOGO';
    return `<div class="head"><div><p class="eyebrow">${which === 'player' ? 'Latest Release' : 'Brand'}</p><h1>${title}</h1></div></div>
      <div class="cards">${FILES[which].map(f => fileCard(f, can(which, 'edit'))).join('')}</div>`;
  }
  async function pickFile(name, file) {
    const f = Object.values(FILES).flat().find(x => x.file === name);
    const card = $(`.card[data-file="${CSS.escape(name)}"]`), err = card?.querySelector('.ed-error');
    try {
      if (f.kind === 'audio') {
        await checkMp3(file);
      } else {
        if (file.type !== 'image/png') throw new Error('Use a PNG image (with a transparent background if the current one has one).');
        if (file.size > 3 * 1048576) throw new Error('The image is too big (max 3 MB).');
        if (!await decodeImage(file).catch(() => null)) throw new Error('Could not read the image.');
      }
      const old = pending.get(name); if (old) URL.revokeObjectURL(old.url);
      pending.set(name, { blob: file, url: URL.createObjectURL(file), name: file.name });
      render();
      $(`[data-act="publish-file"][data-file="${CSS.escape(name)}"]`)?.focus();
    } catch (e) {
      if (err) { err.textContent = e.message; err.hidden = false; } else toast(e.message);
    }
  }
  async function checkMp3(file) {
    if (!(file.type === 'audio/mpeg' || /\.mp3$/i.test(file.name))) throw new Error('Use an MP3 file.');
    if (file.size > MAX_AUDIO) throw new Error('The audio is too big (max 25 MB).');
    await new Promise((ok, ko) => {
      const a = new Audio(), u = URL.createObjectURL(file), t = setTimeout(() => done(ko), 10000);
      const done = fn => { clearTimeout(t); a.removeAttribute('src'); a.load(); URL.revokeObjectURL(u); fn(new Error('This file can’t be played. Try another MP3.')); };
      a.onloadedmetadata = () => { clearTimeout(t); URL.revokeObjectURL(u); ok(); };
      a.onerror = () => done(ko);
      a.preload = 'metadata'; a.src = u;
    });
  }
  async function publishFile(name, btn) {
    const nw = pending.get(name);
    if (!nw) return;
    const card = btn.closest('.card'), err = card.querySelector('.ed-error');
    busyOn(card, btn, 'Publishing…');
    try {
      const res = await publish(`Update ${name}`, [{ path: P('assets/' + name), blob: nw.blob }]);
      URL.revokeObjectURL(nw.url); pending.delete(name);
      afterPublish(res, 'Published', [fileProbe(name, nw.blob)]);
      render();
    } catch (e) {
      busyOff(card);
      err.textContent = e.message; err.hidden = false;
      if (e.status === 401) logout(e.message);
    } finally { busy = false; }
  }

  function afterPublish(res, msg, probes) {
    if (res.unchanged) { toast('Nothing to change'); return; }
    toast(msg); accent(); watchSite(probes);
  }

  /* ---------------- Navegación ---------------- */
  let dirtyBase = null;
  function formState() {
    const f = $('#ed');
    if (!f) return null;
    return JSON.stringify([[...new FormData(f)].filter(([k]) => k !== 'ed-file').map(([k, v]) => [k, typeof v === 'string' ? v : '']), !!editing?.cover, !!editing?.audio, !!editing?.removeAudio]);
  }
  function setDirtyBase(v) { dirtyBase = v; }
  const isDirty = () => !!(editing && dirtyBase !== null && formState() !== dirtyBase) || pending.size > 0;
  async function leaveOk() {
    if (!isDirty()) return true;
    const ok = await confirmBox('There are unpublished changes. Leave without publishing?', 'Leave without publishing');
    if (ok) { for (const p of pending.values()) URL.revokeObjectURL(p.url); pending.clear(); }
    return ok;
  }
  // la sección en la que estás se recuerda en esta pestaña (al refrescar no vuelve a Releases)
  const VIEW_KEY = 'hz_view_' + MODE;
  const lastView = () => { let v = ''; try { v = sessionStorage.getItem(VIEW_KEY) || ''; } catch { /* nada */ } return v && v !== 'none' ? v : firstView(); };
  /* Dentro de cada sección también se recuerda dónde estabas (al refrescar sigues ahí): el formulario abierto
     (respuestas, enlaces o editor), el contrato o la pestaña de Contracts, el release/mixtape/playlist que editabas,
     la fecha del calendario… y hasta dónde habías bajado en la página. Solo en esta pestaña. */
  const PLACE_KEY = 'hz_place_' + MODE;
  const readPlace = () => { try { return JSON.parse(sessionStorage.getItem(PLACE_KEY) || 'null'); } catch { return null; } };
  let placeReady = false, placeY = 0, placeTimer = 0;
  function savePlace() {
    if (preview || !placeReady) return;
    const p = { view, y: Math.round(window.scrollY) };
    if (view === 'forms' && formOpen?.id && ['responses', 'edit', 'links'].includes(formOpen.mode)) p.form = { mode: formOpen.mode, id: formOpen.id };
    if (view === 'contracts') {
      p.ctTab = ctTab;
      if (ctOpen?.mode === 'contract' && ctOpen.id) p.ct = ctOpen.id;
      else if (ctOpen?.mode === 'use' && ctOpen.tpl?.id) p.ctUse = ctOpen.tpl.id;
      else if (ctOpen?.mode === 'new' || ctOpen?.mode === 'new-tpl') p.ctNew = ctOpen.mode;
    }
    if (view === 'calendar' && calOpen) p.cal = calOpen.item?.id || 'new';
    if (view === 'chain') p.chainTab = chainTab;   // Gates: recordar la sub-pestaña (Downloads/Support/Members/Settings)
    if (editing) p.edit = { view: editing.view, key: editing.key ?? null, index: editing.index ?? -1 };
    try { sessionStorage.setItem(PLACE_KEY, JSON.stringify(p)); } catch { /* nada */ }
  }
  addEventListener('scroll', () => { clearTimeout(placeTimer); placeTimer = setTimeout(savePlace, 250); }, { passive: true });
  addEventListener('pagehide', savePlace);   // (justo al refrescar o cerrar: la posición exacta)
  async function restorePlace(p) {
    try {
      if (!p || p.view !== view) return;
      const e = p.edit;
      if (e && e.view === view) {
        if (e.view === 'releases' || e.view === 'radio') {
          const list = e.view === 'releases' ? repo.releases : repo.mixtapes, index = e.key ? list.findIndex(r => keyOf(r) === e.key) : -1;
          if (!e.key || index >= 0) go(e.view, { view: e.view, key: e.key, orig: index >= 0 ? list[index] : null, index, cover: null, px: COVER_PX });
        } else if (e.view === 'playlists' && (e.index < 0 || repo.playlists[e.index])) go('playlists', { view: 'playlists', index: e.index, orig: e.index >= 0 ? repo.playlists[e.index] : null, cover: null, px: COVER_PX });
      }
      if (view === 'forms' && p.form) {
        if (!formsData) await loadForms();
        const f = formsData?.forms.find(x => x.id === p.form.id);
        if (f && view === 'forms' && !formOpen) {
          if (p.form.mode === 'responses') await openResponses(f.id);
          else if (p.form.mode === 'links' && f.invite) await openLinks(f.id);
          else if (p.form.mode === 'edit' && canEditForm(f)) openEditor(f);
        }
      }
      if (view === 'contracts') {
        if (p.ctTab) ctTab = p.ctTab;
        if (p.ct) await openContract(p.ct);
        else if (p.ctNew) { ctOpen = { mode: p.ctNew }; render(); }
        else if (p.ctUse) {
          if (!ctData) await loadContracts();
          const tpl = ctData?.contracts.find(x => x.id === p.ctUse);
          // (igual que pulsar «Use» en esa plantilla)
          if (tpl && view === 'contracts' && !ctOpen) { const b = document.createElement('button'); b.type = 'button'; b.dataset.ct = 'use'; b.hidden = true; const w = document.createElement('div'); w.dataset.ctid = tpl.id; w.appendChild(b); app.appendChild(w); b.click(); w.remove(); }
        } else render();
      }
      if (view === 'chain' && p.chainTab) { chainTab = p.chainTab; render(); }
      if (view === 'calendar' && p.cal) {
        if (!calData) await loadCalendar();
        const item = p.cal === 'new' ? null : calData?.items.find(x => x.id === p.cal);
        if (view === 'calendar' && calData && (p.cal === 'new' || item)) { calOpen = { item }; render(); }
      }
      placeY = p.y || 0;
    } catch { /* se queda en la sección */ }
    finally {
      placeReady = true;
      // bajar a donde estabas cuando ya haya contenido (lo de las secciones llega un poco después)
      if (placeY > 0) { const t0 = Date.now(); const tryScroll = () => { if (document.documentElement.scrollHeight >= placeY + innerHeight - 4 || Date.now() - t0 > 4000) window.scrollTo(0, placeY); else setTimeout(tryScroll, 150); }; setTimeout(tryScroll, 150); }
      savePlace();
    }
  }
  /* ---------------- Stream (cola de los directos): pantalla completa, en admin/stream.js ---------------- */
  let streamBack = '', streamShown = true;   // (al volver a Panel desde el modo stream se queda cerrado hasta pulsar Open)
  function streamPage() {
    return `<div class="head"><div><p class="eyebrow">Live</p><h1>STREAM</h1></div>
      <div class="head-btns"><button type="button" class="btn primary" data-act="stream-open">Open stream mode</button></div></div>
      <p class="info lead">The queue for live streams: people send their track at <a href="${SITE}stream" target="_blank" rel="noopener">horizonrcrds.com/stream</a> while submissions are open.</p>`;
  }
  function streamSync() {
    if (!window.HZStream) return;
    if (view !== 'stream' || !streamShown) { HZStream.leave(); return; }
    HZStream.enter({
      api, confirm: confirmBox,
      canEdit: () => !preview && can('stream', 'edit'),
      exit: () => { streamShown = false; HZStream.leave(); const to = streamBack && streamBack !== 'stream' ? streamBack : firstView(); if (to !== 'stream') go(to); },
    });
  }
  function go(v, ed = null) {
    if (v !== 'stream' && view !== 'stream') streamBack = view;
    if (v === 'stream') streamShown = true;
    formOpen = null; ctOpen = null; calOpen = null;
    view = v; editing = ed; setDirtyBase(null);
    render();
    if (editing) setDirtyBase(formState());
    const main = $('#main');
    window.scrollTo(0, 0);
    if (editing) $('#f-title')?.focus({ preventScroll: true }); else main?.focus({ preventScroll: true });
  }
  // Transición suave (cross-fade) al entrar o salir de un formulario
  function viewSwap(fn) {
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { fn(); return; }
    const root = document.documentElement;
    root.classList.add('vt-nav');
    try { document.startViewTransition(fn).finished.finally(() => root.classList.remove('vt-nav')); }
    catch { root.classList.remove('vt-nav'); fn(); }
  }
  function render() {
    if (!auth || !repo) return;
    accent();
    if (view === 'forms' && !showForms()) view = firstView();
    if (view === 'mail' && !canMail()) view = firstView();
    if (view === 'home' && !hasHome()) view = firstView();
    if (view === 'player' && !isOwnerNow()) view = firstView();
    if (view !== 'home' && view !== 'mail' && view !== 'team' && view !== 'log' && view !== 'previews' && view !== 'none' && view !== 'forms' && view !== 'contracts' && !can(view)) { view = firstView(); editing = null; }
    if (view === 'contracts' && !can('contracts')) view = firstView();
    if (view === 'calendar' && !can('calendar')) view = firstView();
    if ((view === 'team' || view === 'log' || view === 'previews') && (preview || !(MODE === 'admin' && auth.user.owner))) view = firstView();
    if (!preview) try { sessionStorage.setItem(VIEW_KEY, view); } catch { /* nada */ }
    queueMicrotask(savePlace);   // (después de pintar: el estado ya está puesto)
    let inner;
    if (view === 'none') inner = noAccessView();
    else if (view === 'team') inner = teamView();
    else if (view === 'log') inner = logView();
    else if (view === 'previews') inner = '<div class="pvw"></div>';   // (la pinta admin/previews.js)
    else if (view === 'chain') inner = chainPage();
    else if (view === 'mail') inner = mailPage();
    else if (view === 'forms') inner = formsPage();
    else if (view === 'contracts') inner = contractsPage();
    else if (view === 'calendar') inner = calendarPage();
    else if (view === 'home') inner = homeView();
    else if (view === 'stream') inner = streamPage();
    else if (editing?.view === 'releases') inner = releaseEditor();
    else if (editing?.view === 'playlists') inner = playlistEditor();
    else if (editing?.view === 'radio') inner = mixtapeEditor();
    else if (view === 'radio') inner = radioView();
    else if (view === 'playlists') inner = playlistsView();
    else if (view === 'player') inner = filesView(view);
    else inner = releasesView();
    const navTop = $('.top .tabs')?.scrollTop || 0, navLeft = $('.top .tabs')?.scrollLeft || 0;
    const html = shell(inner);
    if (view === 'home' && homeSrc && app.contains(homeRoot)) { paintHome(html); return; }
    // Previews: si ya está abierta, solo cambia el menú (la pantalla que se está viendo no se reinicia)
    if (view === 'previews' && $('#main > .pvw')) $('.top', app).replaceWith(frag(html).querySelector('.top')); else app.innerHTML = html;
    if (view === 'home') { homeSrc = frag(html); homeRoot = app.firstElementChild; homeHtml = html; } else homeSrc = homeRoot = null;
    { const nv = $('.top .tabs'); if (nv && navTop) nv.scrollTop = navTop; if (nv) { nv.scrollLeft = navLeft; tabsInView(nv); } }
    magKeep();
    if (view === 'mail') { sizeMail(); fitMail(); fillFrames(); }
    streamSync();
    if (window.HZPreview) { if (view === 'previews') HZPreview.enter({ api, fetch: authFetch, toast, fill: pdfSample }); else HZPreview.leave(); }
    if (view === 'home') homeFit();   // antes de que se pinte: si no, sale grande un instante y luego encoge
    pageTitle();
    ctWarmOnce();
  }
  // el Home recibe sus datos de uno en uno: se cambia solo el trozo que cambia (antes se rehacía la pantalla entera 7 veces al abrir)
  let homeSrc = null, homeRoot = null, homeHtml = '';
  const frag = html => { const t = document.createElement('template'); t.innerHTML = html; return t.content; };
  function morph(live, was, now) {
    if (was.isEqualNode(now)) return;
    const texts = n => [...n.childNodes].filter(x => x.nodeType === 3).map(x => x.data.trim()).join('|');
    const a = [...was.children], b = [...now.children], l = [...live.children];
    if (was.nodeType === 11 || (a.length && a.length === b.length && a.length === l.length && was.cloneNode(false).isEqualNode(now.cloneNode(false)) && texts(was) === texts(now))) {
      if (a.length === b.length && a.length === l.length) { b.forEach((x, i) => morph(l[i], a[i], x)); return; }
      live.replaceChildren(now.cloneNode(true)); return;
    }
    live.replaceWith(now.cloneNode(true));
  }
  function paintHome(html) {
    if (html === homeHtml) { pageTitle(); return; }
    const now = frag(html), nav = $('.top .tabs');
    morph(app, homeSrc, now);
    homeSrc = now; homeHtml = html; homeRoot = app.firstElementChild;
    const nv = $('.top .tabs'); if (nv && nv !== nav) { nv.scrollTop = nav?.scrollTop || 0; nv.scrollLeft = nav?.scrollLeft || 0; tabsInView(nv); magKeep(); }
    homeFit(); pageTitle();
  }
  function pageTitle() {
    const names = { home: 'Home', releases: 'Releases', radio: 'Mixtapes', playlists: 'Playlists', player: 'Player', team: 'Team', log: 'History', previews: 'Previews', forms: 'Forms', contracts: 'Contracts', calendar: 'Calendar', chain: 'Gates', stream: 'Stream', mail: 'Mail', none: 'Team' };
    document.title = `${unseen.total && !preview ? `(${unseen.total > 99 ? '99+' : unseen.total}) ` : ''}${editing ? (editing.orig?.title || 'New') + ' · ' : ''}${names[view] || ''} — Panel HORIZON RCRDS`;
  }
  // al acercar el ratón (o tocar) una sección que aún no se ha abierto, se van pidiendo ya sus datos: al pulsar, casi siempre están
  function warm(e) {
    const v = e.target.closest?.('[data-view]')?.dataset.view;
    if (!v || v === view || !auth || !repo || preview) return;
    if (v === 'chain' && can('chain') && !chainData && !chainErr) loadChain();
    else if (v === 'team' && isOwnerNow() && !teamData && !teamErr) loadTeam();
    else if (v === 'log' && isOwnerNow() && !logState.loaded && !logState.err && !logState.loading) loadLog(false);
    else if (v === 'calendar' && can('calendar') && !calData && !calErr) loadCalendar();
    else if (v === 'contracts' && can('contracts')) { if (!ctData && !ctErr) loadContracts(); window.HZPDF?.warm?.(); }
  }
  for (const ev of ['pointerover', 'pointerdown']) document.addEventListener(ev, warm, { passive: true });
  // móvil: la barra de secciones se desliza de lado; la pestaña abierta siempre a la vista y, si hay más a un lado, se difumina ese borde
  function tabsInView(nv) {
    if (nv.scrollWidth <= nv.clientWidth + 1) { nv.classList.remove('more-l', 'more-r'); return; }
    const on = nv.querySelector('.tab.is-on');
    if (on) { const a = on.getBoundingClientRect().left - nv.getBoundingClientRect().left + nv.scrollLeft, b = a + on.offsetWidth; if (a < nv.scrollLeft + 24 || b > nv.scrollLeft + nv.clientWidth - 24) nv.scrollLeft = a - (nv.clientWidth - on.offsetWidth) / 2; }
    const edges = () => { nv.classList.toggle('more-l', nv.scrollLeft > 4); nv.classList.toggle('more-r', nv.scrollLeft < nv.scrollWidth - nv.clientWidth - 4); };
    edges(); nv.addEventListener('scroll', edges, { passive: true });
  }
  function busyOn(scope, btn, label) {
    busy = true;
    $$('button, input, textarea, label.btn', scope).forEach(el => { el.dataset.wasDisabled = el.disabled ? '1' : ''; el.disabled = true; el.classList.add('is-disabled'); });
    btn.dataset.label = btn.textContent; btn.textContent = label;
    scope.setAttribute('aria-busy', 'true');
  }
  function busyOff(scope) {
    busy = false;
    $$('button, input, textarea, label.btn', scope).forEach(el => { el.disabled = el.dataset.wasDisabled === '1'; el.classList.remove('is-disabled'); });
    $$('[data-label]', scope).forEach(b => { b.textContent = b.dataset.label; delete b.dataset.label; });
    scope.removeAttribute('aria-busy');
  }

  async function setCover(file) {
    const info = $('#ed-cover-info');
    if (!file || !editing) return;
    if (info) info.textContent = 'Preparing…';
    try {
      const c = await processCover(file, editing.px);
      if (!editing) return;
      if (editing.cover) URL.revokeObjectURL(editing.cover.url);
      editing.cover = c;
      const drop = $('[data-drop] .drop-in');
      drop.querySelector('img')?.remove();
      const img = document.createElement('img'); img.src = c.url; img.alt = '';
      drop.prepend(img);
      drop.querySelector('.drop-hint').textContent = 'Change cover';
      if (info) info.innerHTML = coverInfo();
      if (editing.view !== 'playlists') setColor(c.color);
      $('#ed-error').hidden = true;
    } catch (e) {
      if (info) info.textContent = '';
      showError(e);
    }
  }
  function setColor(c) {
    const h = hex6(c);
    if (!h) return;
    editing.color = h;
    $('#f-color').value = h; $('#f-color-pick').value = h;
    $('#color-prev').style.setProperty('--c', h);
  }

  const GRIP_SVG = '<svg viewBox="0 0 10 16" aria-hidden="true"><circle cx="2.5" cy="3" r="1.4"/><circle cx="7.5" cy="3" r="1.4"/><circle cx="2.5" cy="8" r="1.4"/><circle cx="7.5" cy="8" r="1.4"/><circle cx="2.5" cy="13" r="1.4"/><circle cx="7.5" cy="13" r="1.4"/></svg>';
  /* Orden de las secciones: se arrastra por el asa (o flechas del teclado sobre ella) */
  const saveOrder = list => list.dataset.ctlist ? saveCtOrder(list) : list.classList.contains('forms-list') ? saveFormOrder(list) : saveSectionOrder(list.closest('.perm-list') || list);
  async function saveFormOrder(list) {
    const ids = [...list.querySelectorAll('.row.fm')].map(x => x.dataset.form);
    if (ids.join() === formsData.forms.map(f => f.id).join()) return;
    formsData.forms.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    try { await api('POST', '/api/forms/order', { ids }); toast('Order saved'); } catch (err) { toast(err.message); loadForms(); }
  }
  // clic en un formulario de la lista: se abre (editor con vista previa, o sus respuestas)
  document.addEventListener('click', e => {
    const row = e.target.closest('.row.fm');
    if (!row || busy || e.target.closest('a, button, input, label')) return;
    const b = row.querySelector('[data-act="form-resp"]');
    b?.click();
  });
  /* Contracts: orden a mano de cada lista (solo owners, lo ve todo el equipo). Lo nuevo entra el primero */
  let ctSorting = false;
  function ctSort(key, rows, cmp) {
    const at = new Map((ctData?.order?.[key] || []).map((id, i) => [id, i]));
    return [...rows].sort((a, b) => {
      const x = at.get(a.id), y = at.get(b.id);
      return x != null && y != null ? x - y : x != null ? 1 : y != null ? -1 : cmp ? cmp(a, b) : 0;
    });
  }
  async function saveCtOrder(list) {
    const key = list.dataset.ctlist, ids = [...list.querySelectorAll(':scope > .row.ct')].map(x => x.dataset.ctid), old = ctData.order || {};
    if (ids.join() === list.dataset.was) return;
    list.dataset.was = ids.join();
    ctData.order = { ...old, [key]: ids };
    ctSorting = true;
    try { await api('POST', '/api/contracts/order', { list: key, ids }); toast('Order saved'); }
    catch (err) { toast(err.message); if (ctData) ctData.order = old; if (view === 'contracts' && !ctOpen) render(); }
    finally { ctSorting = false; }
    if (!list.isConnected && view === 'contracts' && !ctOpen) render();   // (se repintó mientras se arrastraba)
  }
  // se mueven las filas vecinas, no la arrastrada: en el móvil, sacar del documento la fila que se toca corta el arrastre
  function ctPlace(list, row, rows, y) {
    const top = row.getBoundingClientRect().top - row.offsetTop;   // (posición real, sin contar la animación de las vecinas)
    const all = [...list.querySelectorAll(':scope > .row.ct')], i = all.indexOf(row);
    const n = rows.filter(r => y >= top + r.offsetTop + r.offsetHeight / 2).length;   // puesto al que va
    if (n === i) return;
    const moved = n > i ? all.slice(i + 1, n + 1) : all.slice(n, i), was = moved.map(r => r.offsetTop);
    if (n > i) for (const r of moved) list.insertBefore(r, row);
    else { let a = row; for (const r of moved) { a.after(r); a = r; } }
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) moved.forEach((r, k) => r.animate([{ transform: `translateY(${was[k] - r.offsetTop}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' }));
  }
  async function saveSectionOrder(list) {
    const ids = [...list.querySelectorAll('.perm-row[data-sec]')].map(x => x.dataset.sec);
    if (ids.join() === (auth.sections || []).map(x => x.id).join()) return;
    try {
      const r = await api('POST', '/api/team/sections', { ids });
      teamData.sections = r.sections; auth.sections = r.sections;
      for (const st of [localStorage, sessionStorage]) { try { const sv = JSON.parse(st.getItem(AUTH_KEY) || 'null'); if (sv) { sv.sections = r.sections; st.setItem(AUTH_KEY, JSON.stringify(sv)); } } catch { /* nada */ } }
      render(); toast('Order saved');
    } catch (err) { toast(err.message); }
  }
  // arrastrar: la fila sigue al ratón por toda la lista (se escucha en window, así no se pierde al mover la fila)
  document.addEventListener('pointerdown', e => {
    const g = e.target.closest('.grip');
    if (!g || e.button) return;
    e.preventDefault();
    const row = g.closest('.perm-row, .row.fm, .row.ct'), list = row.parentElement, ct = row.classList.contains('ct'), sel = row.classList.contains('fm') ? '.row.fm' : ct ? ':scope > .row.ct' : ':scope > .perm-row';
    if (ct) ctSorting = true;
    row.classList.add('dragging'); list.classList.add('sorting');
    let lastY = e.clientY, lastX = e.clientX, raf = 0;
    const grid = list.classList.contains('forms-list');
    const place = () => {
      raf = 0;
      const rows = [...list.querySelectorAll(sel + ':not(.dragging)')];
      if (ct) ctPlace(list, row, rows, lastY);
      else if (grid) {
        // rejilla de tarjetas: se coloca junto a la tarjeta cuyo centro queda más cerca del cursor
        let best = null, bestD = Infinity, before = false;
        for (const r of rows) {
          const b = r.getBoundingClientRect(), cx = b.left + b.width / 2, cy = b.top + b.height / 2;
          const d = (lastX - cx) ** 2 + (lastY - cy) ** 2;
          if (d < bestD) { bestD = d; best = r; before = lastY < cy - 4 || (lastY <= cy + b.height / 2 && lastX < cx); }
        }
        if (best) {
          if (before) { if (best !== row.nextElementSibling) list.insertBefore(row, best); }
          else if (best.nextElementSibling !== row) best.after(row);
        }
      } else {
        const after = rows.find(r => { const b = r.getBoundingClientRect(); return lastY < b.top + b.height / 2; });
        if (after) { if (after !== row.nextElementSibling) list.insertBefore(row, after); } else if (rows.length && rows[rows.length - 1].nextElementSibling !== row) rows[rows.length - 1].after(row);
      }
      // cerca del borde de la ventana: se desplaza sola para poder llegar arriba o abajo del todo
      if (lastY < 70) window.scrollBy(0, -12); else if (lastY > innerHeight - 70) window.scrollBy(0, 12);
    };
    const move = ev => { lastY = ev.clientY; lastX = ev.clientX; if (!raf) raf = requestAnimationFrame(place); };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      if (raf) cancelAnimationFrame(raf);
      row.classList.remove('dragging'); list.classList.remove('sorting');
      ctSorting = false;
      list.querySelectorAll(':scope > .rp-item[data-sec]').forEach(it => { const b = list.querySelector(`:scope > .rp-subs[data-parent="${it.dataset.sec}"]`); if (b && it.nextElementSibling !== b) it.after(b); });
      saveOrder(list);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  });
  document.addEventListener('keydown', e => {
    const g = e.target.closest?.('.grip');
    if (!g || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const row = g.closest('.perm-row, .row.fm, .row.ct'), list = row.parentElement;
    const sib = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
    if (!sib) return;
    if (e.key === 'ArrowUp') list.insertBefore(row, sib); else list.insertBefore(sib, row);
    g.focus(); saveOrder(list);
  });

  /* ---------------- Eventos ---------------- */
  // «Atrás» del navegador no saca del panel: vuelve a la primera sección (Releases)
  try { history.replaceState({ hz: 0 }, ''); history.pushState({ hz: 1 }, ''); } catch { /* nada */ }
  window.addEventListener('popstate', async () => {
    history.pushState({ hz: 1 }, '');
    if (!auth || !repo) return;
    if ($('#sheet')?.open) { closeSheet(); return; }
    if (!await leaveOk()) return;
    filter = ''; go(firstView());
  });
  document.addEventListener('click', async e => {
    const t = e.target.closest('[data-act], [data-view]');
    if (!t || busy) return;
    if (t.dataset.view) {
      if (t.dataset.view === 'stream' && view === 'stream') { streamShown = true; streamSync(); return; }
      if (t.dataset.view === 'links') {
        const lid = linksId(); if (!lid || (view === 'forms' && formOpen?.mode === 'links' && formOpen.id === lid)) return;
        if (!await leaveOk()) return;
        filter = ''; go('forms'); openLinks(lid); return;
      }
      if (t.dataset.view === view && !editing && !formOpen && !ctOpen && !calOpen) return;
      if (!await leaveOk()) return;
      filter = ''; go(t.dataset.view);
      return;
    }
    // El servidor también lo comprueba; aquí solo se evita abrir lo que el rol no puede usar
    const needs = { 'new-release': ['releases', 'edit'], 'edit-release': ['releases', 'edit'], 'delete-release': ['releases', 'delete'], 'exclude-release': ['releases', 'delete'],
      'new-mixtape': ['radio', 'edit'], 'edit-mixtape': ['radio', 'edit'], 'delete-mixtape': ['radio', 'delete'], 'exclude-mixtape': ['radio', 'delete'],
      'new-playlist': ['playlists', 'edit'], 'edit-playlist': ['playlists', 'edit'], 'delete-playlist': ['playlists', 'delete'] }[t.dataset.act];
    if (needs && !can(...needs)) { toast('Your role doesn’t have permission for this.'); return; }
    switch (t.dataset.act) {
      case 'team-retry': teamErr = ''; render(); break;
      case 'log-more': loadLog(true); break;
      case 'theme': toggleTheme(t); break;
      case 'push': pushSheet(); break;
      case 'stream-open': streamShown = true; streamSync(); break;
      case 'preview-person': {
        const e = t.closest('[data-email]')?.dataset.email, td = teamData;
        if (!e || !td) return;
        const m = td.members.find(x => x.email === e), isOwner = td.owners.includes(e);
        if (!m && !isOwner) return;
        const nm = m ? m.label || m.name || e.split('@')[0] : (td.ownerNames || {})[e] || e.split('@')[0];
        const all = Object.fromEntries(td.sections.map(x => [x.id, { view: true, edit: true, delete: true }]));
        if (all.chain) all.chain.tabs = Object.fromEntries(CHAIN_TABS.map(([k]) => [k, 'edit']));

        preview = isOwner
          ? { id: 'owner', name: nm + ' (Owner)', perms: all, mail: true, who: { name: nm, email: e, picture: (td.ownerPics || {})[e] || '', color: (td.ownerColors || {})[e] || '' } }
          : { id: m.email, name: nm, perms: m.perms || {}, forms: m.forms || {}, mail: !!m.mail, who: { name: nm, email: e, picture: m.picture || '', color: m.color || '' } };
        mailReset();
        if (!formsData) loadForms().then(() => render());
        filter = ''; go(firstView());
        break;
      }
      case 'preview-off': preview = null; mailReset(); go('team'); checkUnseen(); break;
      case 'sheet-close': closeSheet(); break;
      case 'rp-pick': {
        if (e.target.closest('.grip')) break;
        const f = t.closest('.rp-form'), key = t.dataset.pane || t.dataset.sec;
        const parent = t.dataset.sec || f.querySelector(`.rp-sub[data-pane="${CSS.escape(key)}"]`)?.closest('.rp-subs')?.dataset.parent;
        f.querySelectorAll('.rp-item').forEach(x => x.classList.toggle('on', (x.dataset.pane || x.dataset.sec) === key && (x.dataset.pane ? x.classList.contains('rp-sub') : true)));
        f.querySelectorAll('.rp-subs').forEach(b => { const open = b.dataset.parent === parent; b.hidden = !open; f.querySelector(`.rp-item[data-sec="${b.dataset.parent}"]`)?.classList.toggle('open', open); });
        f.querySelectorAll('.rp-pane').forEach(p => { p.hidden = p.dataset.pane !== key; });
        break;
      }
      case 'me': meSheet(); break;
      case 'me-color': setMyColor(t.dataset.c); break;
      case 'me-bot': setMyBot(t.dataset.b); break;
      case 'me-nophoto': try { await authFetch('/api/me/avatar', { method: 'DELETE' }); auth.user.picture = ''; saveMe({ picture: '' }); teamData = null; render(); meSheet(); } catch (err) { toast(err.message); } break;
      case 'add-member': memberSheet(null); break;
      case 'edit-member': { const m = teamData.members.find(x => x.email === t.closest('[data-email]').dataset.email); if (m) memberSheet(m); break; }
      case 'remove-member': {
        const email = t.closest('.member-form').dataset.email;
        closeSheet();
        if (!await confirmBox(`Remove ${email} from the team? They will lose access to /team immediately.`, 'Remove')) return;
        teamAction(() => api('DELETE', `/api/team/members?email=${encodeURIComponent(email)}`), 'Removed from the team');
        break;
      }
      case 'logout':
        if (await leaveOk()) { await pushOffHere(); logout(); }
        break;
      case 'back':
        if (await leaveOk()) go(editing?.view || view);
        break;
      case 'new-release':
        go('releases', { view: 'releases', key: null, orig: null, index: -1, cover: null, px: COVER_PX });
        break;
      case 'edit-release': {
        const index = repo.releases.findIndex(r => keyOf(r) === t.dataset.key);
        if (index < 0) return;
        go('releases', { view: 'releases', key: t.dataset.key, orig: repo.releases[index], index, cover: null, px: COVER_PX });
        break;
      }
      case 'new-mixtape':
        go('radio', { view: 'radio', key: null, orig: null, index: -1, cover: null, px: COVER_PX });
        break;
      case 'edit-mixtape': {
        const index = repo.mixtapes.findIndex(m => keyOf(m) === t.dataset.key);
        if (index < 0) return;
        go('radio', { view: 'radio', key: t.dataset.key, orig: repo.mixtapes[index], index, cover: null, px: COVER_PX });
        break;
      }
      case 'sc-fill': scFill(true); break;
      case 'mx-remove-audio':
        if (editing.audio) URL.revokeObjectURL(editing.audio.url);
        editing.audio = null; editing.removeAudio = true;
        $('#mx-audio').innerHTML = mixAudioHtml();
        break;
      case 'new-playlist':
        go('playlists', { view: 'playlists', index: -1, orig: null, cover: null, px: COVER_PX });
        break;
      case 'edit-playlist': {
        const index = Number(t.dataset.index);
        if (!repo.playlists[index]) return;
        go('playlists', { view: 'playlists', index, orig: repo.playlists[index], cover: null, px: COVER_PX });
        break;
      }
      case 'delete-release':
      case 'delete-mixtape':
      case 'exclude-release':
      case 'exclude-mixtape':
      case 'delete-playlist': {
        const form = $('#ed'), act = t.dataset.act, exclude = act.startsWith('exclude');
        busyOn(form, t, exclude ? 'Excluding…' : 'Deleting…');
        try {
          const done = await (/release$/.test(act) ? deleteRelease(exclude) : /mixtape$/.test(act) ? deleteMixtape(exclude) : deletePlaylist());
          if (!done) busyOff(form);
        } catch (err) { busyOff(form); showError(err); } finally { busy = false; }
        break;
      }
      case 'unexclude': {
        busy = true; t.disabled = true;
        try { await unexclude(t.dataset.link); } catch (err) { toast(err.message); if (err.status === 401) logout(err.message); }
        finally { busy = false; if (t.isConnected) t.disabled = false; }
        break;
      }
      case 'publish-file': publishFile(t.dataset.file, t); break;
      case 'discard-file': {
        const p = pending.get(t.dataset.file);
        if (p) URL.revokeObjectURL(p.url);
        pending.delete(t.dataset.file); render();
        break;
      }
    }
  });
  document.addEventListener('submit', async e => {
    const form = e.target;
    if (form.method === 'dialog') return;   // la ventana de confirmar se cierra sola
    e.preventDefault();
    if (form.id === 'me-sc') {
      try {
        const r = await api('POST', '/api/me/soundcloud', { url: form.elements.url.value.trim() });
        auth.user.soundcloud = r.soundcloud || ''; if (r.picture) auth.user.picture = r.picture;
        saveMe({ soundcloud: auth.user.soundcloud, picture: auth.user.picture }); teamData = null; render(); meSheet();
        toast(r.soundcloud ? 'Photo taken from SoundCloud' : 'SoundCloud link removed');
      } catch (err) { toast(err.message); }
      return;
    }
    if (form.id === 'dev-login') { const email = form.elements.email.value.trim(); if (email) login({ email }); return; }
    if (form.id === 'mail-login') {
      const mail = form.elements.email.value.trim().toLowerCase(), codeF = $('#ml-code-f'), info = $('#ml-info'), btn = $('#ml-btn');
      loginError('');
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(mail)) { loginError('Write a valid email.'); return; }
      if (codeF.hidden) {
        btn.disabled = true;
        try {
          await api('POST', '/api/auth/email/start', { email: mail, area: MODE });
          codeF.hidden = false; form.elements.email.readOnly = true; btn.textContent = 'Sign in';
          info.textContent = 'If this email is on the team, a 6-digit code is on its way. Check your inbox (and spam).'; info.hidden = false;
          $('#ml-code').focus();
        } catch (err) { loginError(err.message); }
        btn.disabled = false;
        return;
      }
      const code = form.elements.code.value.replace(/\D/g, '');
      if (code.length !== 6) { loginError('Write the 6-digit code from the email.'); return; }
      login({ mail, code });
      return;
    }
    if (busy) return;
    if (form.classList.contains('member-form')) {
      const box = form.querySelector('.ed-error'); box.hidden = true;
      const isNew = !form.dataset.email;
      const email = isNew ? form.elements.email.value.trim().toLowerCase() : form.dataset.email;
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) { box.textContent = 'Enter a valid email.'; box.hidden = false; form.elements.email.focus(); return; }
      const forms = {};
      form.querySelectorAll('input[name^="form:"]:checked').forEach(i => { if (i.value) forms[i.name.slice(5)] = i.value; });
      teamAction(() => api('POST', '/api/team/members', { email, label: form.elements.label.value.trim(), color: form.elements.color.value, soundcloud: form.elements.soundcloud.value.trim(), ...(form.elements.mail ? { mail: form.elements.mail.checked } : {}), ...(form.elements.push ? { push: form.elements.push.checked } : {}), access: { perms: rolePerms(form), forms } }), isNew ? `${email} added to the team` : 'Saved', box);
      return;
    }
    if (form.id !== 'ed' || busy) return;
    const btn = form.querySelector('[type=submit]');
    $('#ed-error').hidden = true;
    busyOn(form, btn, 'Publishing…');
    try {
      if (editing.view === 'releases') await saveRelease(form);
      else if (editing.view === 'radio') await saveMixtape(form);
      else await savePlaylist(form);
    } catch (err) {
      busyOff(form);
      showError(err);
    } finally { busy = false; }
  });
  document.addEventListener('input', e => {
    const t = e.target;
    if (t.id === 'rel-filter') { filter = t.value; $('#rel-list').innerHTML = releaseRows(); return; }
    if (t.id === 'resp-filter' && formOpen) { formOpen.q = t.value; clearTimeout(respTimer); respTimer = setTimeout(searchResponses, 250); return; }
    if (t.id === 'f-color-pick') setColor(t.value);
    if (t.type === 'color' && t.closest('.color-dot')) { t.closest('.color-dot').style.setProperty('--c', t.value); }
    if (t.id === 'f-color' && hex6(t.value)) { editing.color = hex6(t.value); $('#f-color-pick').value = editing.color; $('#color-prev').style.setProperty('--c', editing.color); }
    if (t.id === 'f-catalog') $('#color-prev').textContent = t.value || ' ';
    if (t.matches('[aria-invalid]')) t.removeAttribute('aria-invalid');
  });
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.id === 'ed-file' && t.files[0]) { setCover(t.files[0]); t.value = ''; }
    if (t.id === 'me-photo' && t.files[0]) { setMyPhoto(t.files[0]); t.value = ''; }
    if (t.id === 'me-color') setMyColor(t.value);
    if (t.id === 'mx-file' && t.files[0]) { setMixAudio(t.files[0]); t.value = ''; }
    if (t.id === 'f-sc') scFill(!editing?.key);
    if (t.classList.contains('log-who')) { logState.who = t.value; logState.items = []; logState.loaded = false; loadLog(false); render(); }
    if (t.dataset.pick && t.files[0]) { pickFile(t.dataset.pick, t.files[0]); t.value = ''; }
  });
  // Arrastrar y soltar: portada en el editor, archivos en Reproductor/Logo. Fuera de esas zonas no se abre el archivo.
  document.addEventListener('dragover', e => {
    e.preventDefault();
    const z = e.target.closest?.('[data-drop], .card[data-file]');
    e.dataTransfer.dropEffect = z && !busy ? 'copy' : 'none';
    $$('.is-over').forEach(el => el !== z && el.classList.remove('is-over'));
    z?.classList.add('is-over');
  });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget || !e.currentTarget.contains?.(e.relatedTarget)) $$('.is-over').forEach(el => el.classList.remove('is-over')); });
  document.addEventListener('drop', e => {
    e.preventDefault();
    $$('.is-over').forEach(el => el.classList.remove('is-over'));
    const file = e.dataTransfer?.files?.[0];
    if (!file || busy) return;
    if (e.target.closest?.('[data-drop]')) setCover(file);
    const card = e.target.closest?.('.card[data-file]');
    if (card) pickFile(card.dataset.file, file);
  });
  window.addEventListener('beforeunload', e => { if (isDirty() || busy) e.preventDefault(); });

  /* ---------------- Formularios ---------------- */
  // Los owners los ven todos; el resto, solo los que tengan su rol o su email en «Who can see the responses».
  let formsData = null, formsErr = '', formsLoading = false, formOpen = null;
  const FTYPES = { text: 'Short text', textarea: 'Long text', email: 'Email', url: 'Link', radio: 'Single choice', checkbox: 'Multiple choice', select: 'Dropdown', section: 'Section (title)' };
  const isOwnerNow = () => !!auth?.user?.owner && !preview;
  const visibleForms = () => (formsData?.forms || []).filter(f => !preview || roleFormLevel(preview, f) || f.access?.emails?.includes(preview.who?.email));
  // puede editar este formulario (owner, o su rol tiene «Edit» en él)
  const canEditForm = f => !!f && (preview ? roleFormLevel(preview, f) === 'edit' : (auth?.user?.owner || f.level === 'edit'));
  /* Aviso de respuestas nuevas: número en «Forms» y en cada formulario; se mira cada minuto */
  let unseen = { total: 0, forms: {} };
  // al probar un rol, el aviso cuenta solo lo nuevo de los formularios que ese rol puede ver
  const badgeCount = () => preview ? visibleForms().reduce((a, f) => a + (f.unseen || 0), 0) : unseen.total;
  const ctBadgeCount = () => (preview || !can('contracts') ? 0 : ctNew().length);
  let unseenReady = false, unseenAt = 0;   // unseenAt: último cambio hecho aquí (visto / nuevo / borrar)
  let ctSeen = (() => { try { return JSON.parse(localStorage.getItem('hz_ct_seen') || 'null'); } catch { return null; } })(), ctPolled = false;   // la primera vez solo se apunta lo que hay (sin avisos)
  function paintBadge() {
    const n = badgeCount(), b = $('#forms-badge'), k = ctBadgeCount(), cb = $('#ct-badge');
    if (b) { b.hidden = !n; b.innerHTML = `<span class="nb-n${n === 1 ? ' one' : ''}">${n > 99 ? '99+' : n}</span>`; }
    if (cb) { cb.hidden = !k; cb.innerHTML = `<span class="nb-n${k === 1 ? ' one' : ''}">${k > 99 ? '99+' : k}</span>`; }
    const all = n + k;
    document.title = document.title.replace(/^\(\d+\+?\) /, '');
    if (all) document.title = `(${all > 99 ? '99+' : all}) ${document.title}`;
  }
  // la lista de formularios trae sus «nuevas»: el número rojo sale de los mismos datos (siempre coinciden)
  function unseenFromForms() {
    if (!formsData || preview) return;
    const forms = {}; let total = 0;
    for (const f of formsData.forms) if (f.unseen) { forms[f.id] = f.unseen; total += f.unseen; }
    unseen = { ...unseen, total, forms }; paintBadge();
  }
  async function checkUnseen(given) {
    if (!auth || preview || !showForms()) return;
    try {
      const r = given || await api('GET', '/api/forms/unseen'), old = unseen;
      // la tarjeta de cada formulario («N new») siempre igual que el número rojo, también cuando baja
      // (borrada o vista en otro sitio); si no, se quedaba en rojo sin nada nuevo dentro
      if (formsData) {
        let diff = false;
        for (const f of formsData.forms) { const n = (r.forms || {})[f.id] || 0; if ((f.unseen || 0) !== n) { f.unseen = n; diff = true; } }
        if (diff && view === 'forms' && !formOpen && !busy) render();
      }
      const grown = Object.keys(r.forms || {}).filter(id => (r.forms[id] || 0) > ((old.forms || {})[id] || 0));
      const grew = r.total > old.total || grown.length > 0;
      unseen = r;
      paintBadge();
      if (view === 'home' && !editing && JSON.stringify(r.latest) !== JSON.stringify(old.latest)) render();
      const first = !unseenReady; unseenReady = true;
      if (!grew || first) return;
      // sin tarjeta en pantalla (quitada a petición, 2026-12-16): basta el número rojo del menú
      if (view === 'home') render();
      if (!formsData) return;
      // los datos de los formularios (números) se refrescan por detrás, sin «Loading…» ni redibujar (no parpadea)
      const fresh = await api('GET', '/api/forms').catch(() => null);
      if (fresh) { formsData = fresh; unseenFromForms(); }
      if (view !== 'forms') return;
      if (!formOpen) { render(); return; }
      // respuestas de ese formulario abiertas: las nuevas aparecen solas en la lista
      if (formOpen.mode === 'responses' && grown.includes(formOpen.id)) {
        await searchResponses();
        const f = formsData.forms.find(x => x.id === formOpen.id), cnt = document.querySelector('h1 .count');
        if (f && cnt) cnt.textContent = f.total;
        patchResps([]);   // botón «Mark all as seen»
      }
    } catch { /* sin aviso */ }
  }
  // todo se pone al día solo con UNA pregunta cada 15 s (también con la pestaña de fondo): respuestas nuevas, contratos,
  // lo que publica otro miembro, el equipo y el historial. Lo demás solo se pide cuando su huella cambia (menos peticiones: plan gratis)
  // «done»: la última huella que SÍ se ha puesto al día. Si en ese momento no se podía (estabas editando, ocupado…),
  // se queda pendiente y se hace en la siguiente vuelta (antes se perdía hasta el siguiente cambio)
  let live = null, done = null, liveBusy = false;
  // bichos del equipo conectado (admin/bots.js): cada uno dice si está trabajando (w), tranquilo (i) o dormido (z: con la
  // pestaña de fondo o 5 min sin tocar nada). El tuyo cambia al momento
  // en el teléfono no salen (ni se entra en la sala: si no, su bicho se quedaría parado en las pantallas de los demás;
  // así cada ordenador lo pasea por su cuenta). Tabletas y ordenadores, aunque la ventana sea estrecha, sí
  const PHONE = /iPhone|iPod|Android.*Mobile/.test(navigator.userAgent) || (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600);
  let botsAll = true;   // (los owners los apagan y encienden para todos: perfil → Your creature)
  let online = [], actAt = Date.now(), mySt = 'w';
  const myState = () => document.hidden || Date.now() - actAt > 5 * 60e3 ? 'z' : Date.now() - actAt > 60e3 ? 'i' : 'w';
  function showBots() {
    if (!window.HZBots) return;
    mySt = myState();
    const up = (a, b) => 'ziw'.indexOf(a) > 'ziw'.indexOf(b || 'z') ? a : b || 'z';   // (con el panel en dos sitios, cuenta el más despierto)
    HZBots.set(auth && !PHONE ? online.map(o => ({ ...o, st: o.me ? up(mySt, roomSt.get(o.id)) : roomSt.get(o.id) || o.st })) : []);
    roomSay();
  }
  // la sala en directo (worker/room.js): un WebSocket para que los bichos se muevan igual en las pantallas de todos.
  // Si no hay conexión, cada panel sigue por su cuenta (quién está se pregunta igual cada 15 s)
  let room = null, roomTry = 0, roomT = 0, roomOk = 0, roomSaid = '';
  const soon = {};
  const roomSt = new Map();
  function setBots(on, list) {
    // (quien está en la sala sigue, aunque la lista venga un momento sin él)
    botsAll = on; online = on ? (list ? [...list, ...online.filter(o => roomSt.has(o.id) && !list.some(x => x.id === o.id))] : online) : [];
    if (!on && room) roomClose();
    showBots(); if (on) roomOpen();
  }
  async function switchBots(on) {
    try {
      await api('POST', '/api/bots', { on }); roomSend({ t: 'r' });   // (a los demás se les quitan al momento)
      if (on) { botsAll = true; checkLive(); } else setTimeout(() => setBots(false), 60);
      $('#sheet .bot-pick')?.classList.toggle('off', !on);
      toast(on ? 'Creatures on for everyone' : 'Creatures off for everyone');
    } catch (e) { const c = $('#bots-all'); if (c) c.checked = !on; toast(e.message); }
  }
  const liveSoon = ms => { clearTimeout(soon[ms]); soon[ms] = setTimeout(checkLive, ms); };   // (cada espera con su reloj: una larga no retrasa a una corta)
  function roomSend(o) { if (room?.readyState === 1) room.send(JSON.stringify(o)); }
  function roomSay() { if (room?.readyState === 1 && roomSaid !== mySt) { roomSaid = mySt; roomSend({ t: 's', st: mySt }); } }
  function roomClose() { const w = room; room = null; clearTimeout(roomT); roomSt.clear(); if (w) { w.onclose = w.onmessage = w.onopen = null; try { w.close(1000); } catch { /* ya cerrado */ } } window.HZBots?.recv({ t: 'off' }); }
  function roomOpen() {
    if (PHONE || room || !botsAll || !auth?.token || !window.HZBots || !window.WebSocket) return;
    clearTimeout(roomT);
    let w; try { w = new WebSocket(new URL((CFG.api || '') + '/api/live/ws', location.href).href.replace(/^http/, 'ws'), ['hz', auth.token]); } catch { return; }
    room = w; HZBots.send = roomSend;
    w.onopen = () => { roomTry = 0; roomOk = Date.now(); roomSaid = ''; roomSay(); };
    w.onmessage = e => {
      roomOk = Date.now(); if (e.data === 'pong') return;
      let o; try { o = JSON.parse(e.data); } catch { return; }
      if (o.t === 'hi') { roomSt.clear(); for (const [id, st] of o.on) roomSt.set(id, st); }
      if (o.t === 'in' || o.t === 's') roomSt.set(o.id, o.st);
      if (o.t === 'out') roomSt.delete(o.id);
      HZBots.recv(o);
      if (o.t === 's') showBots();
      if (o.t === 'hi' && !o.on.every(r => online.some(p => p.id === r[0]))) liveSoon(300);
      if (o.t === 'in' || o.t === 'r') liveSoon(o.t === 'in' && online.some(p => p.id === o.id) ? 1500 : 300);
      if (o.t === 'out') liveSoon(3000);   // (al recargar la página sale y entra: se espera un poco antes de quitarlo)
    };
    w.onclose = () => { if (room !== w) return; room = null; roomSt.clear(); HZBots.recv({ t: 'off' }); roomTry++; roomT = setTimeout(roomOpen, Math.min(5 * 60e3, 1500 * 2 ** Math.min(roomTry, 8))); };
  }
  setInterval(() => { if (!room) return; if (Date.now() - roomOk > 100e3 && room.readyState === 1) { roomClose(); roomOpen(); } else if (room.readyState === 1) room.send('ping'); }, 30e3);
  document.addEventListener('visibilitychange', () => { if (!auth) return; if (document.hidden) { mySt = 'z'; roomSay(); return; } actAt = Date.now(); if (room && Date.now() - roomOk > 70e3) roomClose(); roomOpen(); showBots(); });
  addEventListener('pageshow', e => { if (e.persisted && auth) { roomOpen(); checkLive(); } });
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove']) addEventListener(ev, () => { actAt = Date.now(); if (mySt !== 'w' && auth && !document.hidden) showBots(); }, { passive: true, capture: true });
  setInterval(() => { if (auth && online.length && !document.hidden && myState() !== mySt) showBots(); }, 5e3);
  addEventListener('pagehide', () => { if (!auth) return; if (room?.readyState === 1) { roomClose(); return; } api('POST', '/api/live/bye', null, true).catch(() => {}); });   // (con la sala abierta, ella misma avisa a los demás)
  async function checkLive() {
    if (!auth || liveBusy) return;
    liveBusy = true;
    try {
      const t0 = Date.now(), r = await api('GET', '/api/live?st=' + myState()); live = r;
      if (r.online && auth) setBots(r.bots !== false, r.online);
      // si mientras tanto marcaste o borraste algo aquí, ese dato ya es viejo (sacaría un rojo de un momento): se ignora
      if (r.unseen && t0 > unseenAt) checkUnseen(r.unseen);
      if (!done) { done = { ...r }; return; }
      if (r.ct !== done.ct && await checkContracts() !== false) done.ct = r.ct;
      if (r.team !== done.team) { teamData = null; if (view === 'team' && !$('#sheet')?.open) loadTeam(); done.team = r.team; }
      if (r.audit !== done.audit) {
        // el historial se vuelve a pedir ahora (si lo estás viendo) o al entrar en él (antes se quedaba el viejo)
        logState.loaded = false;
        if (view === 'log' && !$('#sheet')?.open) loadLog(false);
        done.audit = r.audit;
      }
      // otra persona del equipo contestó una demo (accept/reject/feedback) o envió un Release Form: si tienes abiertas
      // las respuestas de un formulario, se refrescan solas (la demo pasa a su pestaña y desaparecen los botones)
      if (r.rep !== done.rep) {
        if (view === 'forms' && formOpen?.mode === 'responses' && !$('#sheet')?.open) await searchResponses();
        done.rep = r.rep;
      }
      if (r.v !== done.v && repo && !busy && !editing && !isDirty()) {
        repo = await loadRepo();
        done.v = r.v;
        if (['releases', 'radio', 'playlists', 'player'].includes(view) && !editing && !$('#sheet')?.open) render();
      }
    } catch { /* sin aviso */ }
    finally { liveBusy = false; }
  }
  // con la pestaña en segundo plano, una vez por minuto (antes cada 15 s todo el día: consultas de más en el plan gratis); al volver, al momento
  let liveAt = 0;
  setInterval(() => { if (document.hidden && Date.now() - liveAt < 50e3) return; liveAt = Date.now(); checkLive(); }, 15e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkLive(); });
  const showForms = () => can('forms') || (preview ? visibleForms().length > 0 : auth?.user?.formsCount > 0);
  async function loadForms(quiet) {
    if (formsLoading) return;
    formsLoading = true;
    const was = quiet ? JSON.stringify(formsData) : '';
    try { formsData = await api('GET', '/api/forms'); formsErr = ''; unseenFromForms(); }
    catch (e) { formsErr = e.message; if (e.status === 401) { formsLoading = false; logout(e.message); return; } }
    formsLoading = false;
    if (quiet && (formOpen || JSON.stringify(formsData) === was)) return;
    if (view === 'forms') render();
    else { const tmp = document.createElement('div'); tmp.innerHTML = shell(''); const n = tmp.querySelector('.tabs'), cur = $('.top .tabs'); if (n && cur) cur.replaceWith(n); }   // solo el menú: no toca lo que se está editando
  }
  // Formulario privado (Release Form) cuyos personal links se abren desde la pestaña "Links" del menú
  const linksForm = () => visibleForms().find(f => f.invite && (!preview || roleFormLevel(preview, f))) || null;   // quien ve el form ve sus links (crear/editar: solo con Edit)
  // La pestaña "Links" sale desde el primer momento: se recuerda si esta persona la tiene (hasta que carguen los forms)
  function linksId() {
    const k = 'hz-links:' + (auth?.user?.email || '');
    if (!formsData) { if (preview) return ''; try { return localStorage.getItem(k) || ''; } catch { return ''; } }
    const id = linksForm()?.id || '';
    if (!preview) try { id ? localStorage.setItem(k, id) : localStorage.removeItem(k); } catch { /* nada */ }
    return id;
  }
  const publicUrl = f => `${location.origin}/forms/${f.slug}`;
  // tono estable por formulario → portada de color propia (sin foto)
  const formHue = f => { const s = String(f.slug || f.id || f.title || ''); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; };
  // ---- primitivas visuales compartidas: skeletons de carga y estados vacíos ----
  const ES_ICONS = {
    inbox: '<svg viewBox="0 0 24 24"><path d="M4 13h4l2 3h4l2-3h4"/><path d="M4 13 6 5h12l2 8v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
    forms: '<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>'
  };
  const emptyState = (icon, title, hint, action = '') => `<div class="empty-state"><span class="es-ic">${ES_ICONS[icon] || ES_ICONS.inbox}</span><h3>${esc(title)}</h3>${hint ? `<p>${esc(hint)}</p>` : ''}${action}</div>`;
  const skelForms = (n = 6) => `<div class="skel-forms" aria-hidden="true">${Array.from({ length: n }, () => '<div class="skel skel-cover"></div>').join('')}</div>`;
  const skelRows = (n = 5) => `<div class="skel-list" aria-hidden="true">${Array.from({ length: n }, () => '<div class="skel skel-row"></div>').join('')}</div>`;
  function formsPage() {
    if (!formsData) {
      if (!formsErr) setTimeout(loadForms, 0);
      return `<div class="head"><div><p class="eyebrow">Forms</p><h1>FORMS</h1></div></div>${formsErr ? `<p class="login-error" role="alert">${esc(formsErr)}</p>` : skelForms()}`;
    }
    if (formOpen?.mode === 'edit') return formEditor();
    if (formOpen?.mode === 'responses') return formResponses();
    if (formOpen?.mode === 'links') return formLinks();
    const list = visibleForms(), own = isOwnerNow();
    return `
      <div class="head"><div><p class="eyebrow">Responses and links</p><h1>FORMS <span class="count">${list.length}</span></h1></div>
        ${own ? `<div class="head-btns"><span class="demos-sw">Send your demo on the site <button type="button" class="pub-sw${formsData.demos_open ? ' on' : ''}" data-act="demos-open" aria-pressed="${!!formsData.demos_open}" title="${formsData.demos_open ? 'Open: artists can send demos from the site. Click to close.' : 'Closed: the site says demos are closed. Click to open.'}"><span class="pub-knob" aria-hidden="true"></span>${formsData.demos_open ? 'Open' : 'Closed'}</button></span><button type="button" class="btn primary" data-act="form-new">+ New form</button></div>` : ''}</div>
      <p class="info lead">${own ? 'Click a form to see its responses; “Edit” changes it with a live preview of how it looks on the site. Owners drag ⋮⋮ to set the order everyone sees. Each form has its own public link (when open) and can appear as a button in “Send your demo” on the site.' : 'The forms you have access to.'}</p>
      <ol class="list forms-list">${list.length ? list.map((f) => `
        <li class="row fm fm-card${f.unseen ? ' has-new' : ''}${f.public ? '' : ' is-closed'}" data-form="${esc(f.id)}" title="See responses" style="--h:${formHue(f)}">
          <div class="fm-cover">
            <div class="fm-cv-bar">
              <span class="fm-state">${isOwnerNow() ? `<button type="button" class="pub-sw${f.public ? ' on' : ''}" data-act="form-public" aria-pressed="${f.public}" title="${f.public ? 'Open: anyone with the link can send it. Click to close it.' : 'Closed: nobody can send it. Click to open it.'}"><span class="pub-knob" aria-hidden="true"></span>${f.public ? 'Open' : 'Closed'}</button>` : f.public ? '<span class="tag">Open</span>' : '<span class="tag off">Closed</span>'}</span>
              ${isOwnerNow() ? `<button type="button" class="grip" aria-label="Drag to reorder ${esc(f.title)}" title="Drag to reorder">${GRIP_SVG}</button>` : ''}
            </div>
            <b class="fm-title">${esc(f.title)}</b>
          </div>
          <div class="fm-body">
            <div class="fm-stat"><span class="resp-n"><b>${f.total}</b><i>${f.total === 1 ? 'response' : 'responses'}</i></span><span class="fm-new${f.unseen ? ' on' : ''}"><b>${f.unseen || 0}</b>new</span></div>
          </div>
          <div class="fm-btns">${f.public && !f.invite ? `<a class="btn ghost sm fm-b" href="${esc(publicUrl(f))}" target="_blank" rel="noopener" title="Open the public form" aria-label="Open the public form"><svg class="fm-bi" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg><span>View</span></a>` : ''}<button type="button" class="btn ghost sm fm-b fm-b-ic" data-act="form-resp" title="See responses" aria-label="See responses"><svg class="fm-bi" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H7l-3 3z"/><path d="M8 9.5h8M8 12.5h5"/></svg></button>${canEditForm(f) ? '<button type="button" class="btn primary sm fm-b" data-act="form-edit" title="Edit this form" aria-label="Edit this form"><svg class="fm-bi" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/></svg><span>Edit</span></button>' : ''}</div>
        </li>`).join('') : '<li class="empty">No forms.</li>'}
      </ol>`;
  }
  /* Respuestas */
  async function openResponses(id) {
    formOpen = { mode: 'responses', id, responses: null, more: false, err: '', status: '' };
    viewSwap(render);
    try {
      const r = await api('GET', `/api/forms/${encodeURIComponent(id)}/responses`);
      if (formOpen?.id !== id) return;
      formOpen.responses = r.responses; formOpen.more = r.more; formOpen.counts = r.counts;
    } catch (e) { if (formOpen) formOpen.err = e.message; }
    if (view === 'forms') render();
  }
  function answerHtml(v) {
    if (Array.isArray(v)) return v.length ? v.map(esc).join('<br>') : '<span class="muted">—</span>';
    if (!v) return '<span class="muted">—</span>';
    return esc(v).replace(/https?:\/\/[^\s<>"']+/g, u => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`).replace(/\n/g, '<br>');
  }
  function formResponses() {
    const f = formsData.forms.find(x => x.id === formOpen.id);
    if (!f) { formOpen = null; return formsPage(); }
    const qs = f.fields.filter(x => x.type !== 'section'), own = canEditForm(f);
    const rs = formOpen.responses;
    return `
      <button type="button" class="back" data-act="form-back">← Forms</button>
      <div class="head"><div><p class="eyebrow">Responses</p><h1>${esc(f.title)} <span class="count">${f.total}</span></h1></div>
        <div class="head-btns" data-form="${esc(f.id)}">${rs && rs.some(r => !r.seen) && !preview && auth.user.owner ? '<button type="button" class="btn ghost" data-act="resp-all-seen">Mark all as seen</button>' : ''}${f.invite ? '<button type="button" class="btn ghost" data-act="form-links">Generate link</button>' : ''}${f.total ? '<button type="button" class="btn ghost" data-act="form-csv">Download (Excel / CSV)</button>' : ''}${canReply(f) ? '<button type="button" class="btn ghost" data-act="reply-tpl">Reply templates</button>' : ''}${canEditForm(f) ? '<button type="button" class="btn primary" data-act="form-edit">Edit form</button>' : ''}</div></div>
      ${formOpen.err ? `<p class="login-error" role="alert">${esc(formOpen.err)}</p>` : ''}
      ${f.total ? `<div class="resp-search"><input class="search" type="search" id="resp-filter" placeholder="Search by #number, name, track, email…" aria-label="Search responses" value="${esc(formOpen.q || '')}" autocomplete="off"></div>` : ''}
      ${respTabs(f)}
      <div id="resp-list">${respList(f)}</div>`;
  }
  // demos: All / Pending / Feedback / Accepted / Rejected
  function respTabs(f) {
    if (!isReplyForm(f) || !f.total) return '';
    const c = formOpen.counts || {}, cur = formOpen.status || '';
    const tab = (st, label, n) => `<button type="button" role="tab" class="${cur === st ? 'on' : ''}" data-act="resp-tab" data-st="${st}">${label}${n != null ? `<span>${n}</span>` : ''}</button>`;
    return `<div class="ct-tabs resp-tabs" id="resp-tabs" role="tablist">${tab('', 'All', f.total)}${tab('pending', 'Pending', c.pending)}${tab('feedback', 'Feedback', c.feedback)}${tab('accept', 'Accepted', c.accept)}${tab('reject', 'Rejected', c.reject)}</div>`;
  }
  // Demos: contestar con plantilla (aceptar / rechazar) por correo. Solo en el form de demos y para quien lo puede editar.
  const isReplyForm = f => !!f && /demo/i.test(f.slug || '') && f.fields.some(x => x.type === 'email');
  const canReply = f => isReplyForm(f) && canEditForm(f);
  const respEmail = (f, r) => { const x = f.fields.find(q => q.type === 'email' && /@/.test(String(r.data[q.id] || ''))); return x ? String(r.data[x.id]).trim() : ''; };
  const coArtists = r => Array.isArray(r.data?._artists) ? r.data._artists.filter(x => x && x.name) : [];
  const respEmails = (f, r) => [respEmail(f, r), ...coArtists(r).map(x => x.email)].filter(Boolean).filter((e, i, a) => a.findIndex(x => x.toLowerCase() === e.toLowerCase()) === i);   // repetidos una vez (como los envía el servidor)
  /* las respuestas, en orden. Collab (demos): como una demo normal, con Artist 1 Name, Artist 2 Name… y Artist 1 Email, Artist 2 Email… */
  // los artistas de una respuesta (nombre + email), el 1 primero. El nombre del artista guarda a todos («A & B»): el 1 es lo que queda sin los demás
  function respArtists(f, r, qs = f.fields) {
    const co = coArtists(r);
    const eq = f.fields.find(x => x.type === 'email' && /@/.test(String(r.data[x.id] || '')));
    const aq = qs.find(x => x !== eq && x.type !== 'email' && x.type !== 'section' && /artist/i.test(x.label || ''));
    let main = String(aq ? r.data[aq.id] || '' : '').trim();
    for (const x of [...co].reverse()) { const tail = ' & ' + x.name; if (main.endsWith(tail)) main = main.slice(0, -tail.length); }
    return { aq, eq, who: [{ name: main, email: eq ? String(r.data[eq.id] || '') : '' }, ...co] };
  }
  // el Release Form (formulario privado con enlaces personales), si puedes crear sus enlaces
  const rfLinksForm = () => { const rf = (formsData?.forms || []).find(x => x.slug === 'release-form'); return rf && rf.invite && canEditForm(rf) ? rf : null; };
  function respRows(f, r, qs, q) {
    const row = (label, html) => `<dt>${esc(label)}</dt><dd>${html}</dd>`;
    if (!coArtists(r).length) return qs.map(x => row(x.label, mark(answerHtml(r.data[x.id]), q))).join('');
    const { aq, eq, who } = respArtists(f, r, qs);
    // igual que una demo normal (mismo orden y aspecto): «Artist Name» pasa a Artist 1 Name, Artist 2 Name… y «Contact Email» a Artist 1 Email…
    return qs.map(x => x === aq ? who.map((w, i) => row(`Artist ${i + 1} Name`, mark(esc(w.name || '—'), q))).join('')
      : x === eq ? who.map((w, i) => row(`Artist ${i + 1} Email`, mark(answerHtml(w.email || ''), q))).join('')
      : row(x.label, mark(answerHtml(r.data[x.id]), q))).join('');
  }
  const fillTpl = (txt, f, r) => { const w = respWho(f, r); return String(txt || '').replace(/\{artist\}/gi, w.who || 'there').replace(/\{track\}/gi, w.what || 'your track'); };
  const replyLabel = rp => rp ? `${rp.kind === 'accept' ? 'Accepted' : rp.kind === 'feedback' ? 'Feedback' : 'Rejected'}` : '';
  const replyCls = rp => rp.kind === 'accept' ? 'is-acc' : rp.kind === 'feedback' ? 'is-fb' : 'is-rej';
  async function replyTemplatesFor(f) {
    if (formOpen.tpl?.fid === f.id) return formOpen.tpl.t;
    const r = await api('GET', `/api/forms/${encodeURIComponent(f.id)}/replies`);
    formOpen.tpl = { fid: f.id, t: r.templates };
    return r.templates;
  }
  // nombre del artista (y título del track) para la cabecera de cada respuesta
  function respWho(f, r) {
    const qs = f.fields.filter(x => x.type !== 'section'), val = x => (Array.isArray(r.data[x.id]) ? r.data[x.id].join(', ') : String(r.data[x.id] || '')).trim();
    const who = qs.find(x => /artist|team/i.test(x.label) && val(x)) || qs.find(x => /name/i.test(x.label) && val(x));
    const what = qs.find(x => /track|song|title/i.test(x.label) && x !== who && val(x));
    return { who: who ? val(who) : '', what: what ? val(what) : '' };
  }
  // cerradas por defecto (solo nombre y track); se abren con un clic. Si la búsqueda da una sola, se abre sola.
  const respOpen = (r, rs) => formOpen.openIds?.has(r.id) || (rs.length === 1 && !!(formOpen.q || '').trim());
  function respList(f) {
    const qs = f.fields.filter(x => x.type !== 'section'), own = canEditForm(f), rs = formOpen.responses, q = (formOpen.q || '').trim();
    return `${!rs ? skelRows() : rs.length ? `${q ? `<p class="info">${rs.length}${formOpen.more ? '+' : ''} ${rs.length === 1 ? 'response matches' : 'responses match'} “${esc(q)}”</p>` : ''}<div class="resps">${rs.map(r => respItem(f, r, rs, q, qs, own)).join('')}</div>
        ${formOpen.more ? '<button type="button" class="btn ghost log-more" data-act="resp-more">Show more</button>' : ''}` : q ? emptyState('search', 'No matches', `Nothing matches “${q}”.`) : emptyState('inbox', 'No responses yet', 'When someone sends this form, their answers show up here.')}`;
  }
  // fotitos de quién del team ya ha visto la respuesta (la tuya también)
  function seenByHtml(r) {
    const list = r.seen_by || [];
    if (!list.length) return '';
    const shown = list.slice(0, 5), more = list.length - shown.length;
    const tip = 'Seen by ' + list.map(x => x.name).join(', ');
    return `<span class="seen-by" title="${esc(tip)}" aria-label="${esc(tip)}">${shown.map(x => `<span class="sb-one" title="${esc(x.name)}${x.at ? ' · ' + esc(fmtDate(x.at)) : ''}">${avatar(x.picture, x.name, x.color)}</span>`).join('')}${more > 0 ? `<span class="sb-more">+${more}</span>` : ''}</span>`;
  }
  function respItem(f, r, rs, q, qs, own) {
    return `
        <article class="resp${r.seen ? '' : ' is-new'}${respOpen(r, rs) ? ' is-open' : ''}${isReplyForm(f) ? ' is-demo' : ''}" data-resp="${r.id}">
          <header data-act="resp-toggle" title="Show / hide the answers"><span class="resp-num">#${r.n || ''}</span>${(() => { const w = respWho(f, r); return w.who ? `<span class="resp-who"><b>${mark(esc(w.who), q)}</b>${w.what ? `<span>${mark(esc(w.what), q)}</span>` : ''}</span>` : ''; })()}${r.collab ? `<span class="collab-pill" title="Artist ${r.collab.pos} of ${r.collab.n}">${r.collab.pos}/${r.collab.n} w/${esc((r.collab.with || [r.collab.main]).filter(Boolean).join(' & '))}</span>` : ''}${r.seen ? '' : '<span class="new-pill">New</span>'}${r.reply ? `<span class="reply-pill ${replyCls(r.reply)}" title="${esc(replyLabel(r.reply))} by ${esc(r.reply.by_name || '')} · ${esc(fmtDate(r.reply.at))}">${replyLabel(r.reply)}</span>` : ''}<span class="resp-date">${esc(fmtDate(r.at))}</span>${seenByHtml(r)}
            <span class="resp-btns">${preview || !auth.user.owner ? '' : r.seen ? '<button type="button" class="btn ghost sm" data-act="resp-unseen">Mark as new</button>' : '<button type="button" class="btn primary sm" data-act="resp-seen">Mark as seen</button>'}${own ? '<button type="button" class="btn ghost sm" data-act="resp-del">Delete</button>' : ''}</span></header>
          ${respOpen(r, rs) ? `<dl>${respRows(f, r, qs, q)}</dl>` : ''}
          ${respOpen(r, rs) && canReply(f) ? `<div class="resp-reply">
            <span class="muted sm-txt">${r.reply ? `${replyLabel(r.reply)} by ${esc(r.reply.by_name || '')} · ${esc(fmtDate(r.reply.at))} — email sent` : respEmail(f, r) ? `Reply to ${esc(respEmails(f, r).join(', '))}` : 'No email address in this response'}</span>
            ${r.reply ? (r.reply.kind === 'accept' && rfLinksForm() ? (r.reply.rf ? `<span class="muted sm-txt">Release Form sent by ${esc(r.reply.rf.by_name || '')} · ${esc(fmtDate(r.reply.rf.at))}</span><span class="resp-btns"><button type="button" class="btn ghost sm" data-act="resp-rf-send" data-again="1" title="Email a new personal link (e.g. if the 30 days ran out)">Send again</button></span>` : '<span class="resp-btns"><button type="button" class="btn ghost sm" data-act="resp-rf-send" title="Email each artist their own Release Form link">Send Release Form</button></span>') : '') : `<span class="resp-btns"><button type="button" class="btn ghost sm acc-txt" data-act="resp-reply" data-kind="accept" ${respEmail(f, r) ? '' : 'disabled'}>Accept</button><button type="button" class="btn ghost sm fb-txt" data-act="resp-reply" data-kind="feedback" title="Ask for changes: the demo is closed; if they make them, they send it again" ${respEmail(f, r) ? '' : 'disabled'}>Feedback</button><button type="button" class="btn ghost sm danger-txt" data-act="resp-reply" data-kind="reject" ${respEmail(f, r) ? '' : 'disabled'}>Reject</button></span>`}
          </div>` : ''}
        </article>`;
  }
  // visto / nuevo (solo para ti); tu foto se añade o se quita de «Seen by»
  async function markSeen(ids, seen, all = false, opened = false) {
    const fid = formOpen.id, f = formsData?.forms.find(x => x.id === fid), me = auth.user;
    const mine = { email: me.email, name: me.name || me.email.split('@')[0], picture: me.picture || '', color: me.color || '', at: Date.now() };
    const before = new Map(formOpen.responses.filter(r => ids.includes(r.id)).map(r => [r.id, { seen: r.seen, seen_by: r.seen_by }]));
    for (const r of formOpen.responses) if (ids.includes(r.id)) { r.seen = seen; r.seen_by = (r.seen_by || []).filter(x => x.email !== me.email).concat(seen ? [mine] : []); }
    if (f) f.unseen = Math.max(0, (f.unseen || 0) + (seen ? -ids.length : ids.length));
    patchResps(ids);
    try {
      if (all) await api('POST', `/api/forms/${encodeURIComponent(fid)}/seen`);
      else for (const rid of ids) { const r = await api('POST', `/api/forms/${encodeURIComponent(fid)}/responses/${rid}`, { seen, opened }); const x = formOpen?.id === fid && formOpen.responses.find(y => y.id === rid); if (x && r.seen_by) x.seen_by = r.seen_by; }
      if (formOpen?.id === fid) patchResps(ids);
      // lo cambias tú: se cuenta ya, para que no salte el aviso de «respuesta nueva»
      const d = seen ? -ids.length : ids.length;
      unseenAt = Date.now();
      unseen = { ...unseen, total: Math.max(0, unseen.total + d), forms: { ...(unseen.forms || {}), [fid]: Math.max(0, ((unseen.forms || {})[fid] || 0) + d) } };
      paintBadge(); checkUnseen();
    } catch (err) {
      if (formOpen?.id === fid) { for (const r of formOpen.responses) if (before.has(r.id)) Object.assign(r, before.get(r.id)); if (f) f.unseen = Math.max(0, (f.unseen || 0) + (seen ? ids.length : -ids.length)); patchResps(ids); }
      toast(err.message);
    }
  }
  // cambia solo esas respuestas y el botón «Mark all as seen» (sin redibujar la página: no parpadea)
  function patchResps(ids) {
    const f = formsData?.forms.find(x => x.id === formOpen?.id), rs = formOpen?.responses;
    if (!f || !rs) return;
    const qs = f.fields.filter(x => x.type !== 'section'), own = canEditForm(f), q = (formOpen.q || '').trim();
    for (const r of rs) if (ids.includes(r.id)) { const el = document.querySelector(`.resp[data-resp="${r.id}"]`); if (el) el.outerHTML = respItem(f, r, rs, q, qs, own).trim(); }
    const hb = document.querySelector('.head-btns[data-form]'), allBtn = hb?.querySelector('[data-act="resp-all-seen"]'), need = rs.some(r => !r.seen) && !preview && auth.user.owner;   // marcar a mano: solo owners (el resto, al abrirla)
    if (hb && need && !allBtn) hb.insertAdjacentHTML('afterbegin', '<button type="button" class="btn ghost" data-act="resp-all-seen">Mark all as seen</button>');
    if (allBtn && !need) allBtn.remove();
  }
  // resalta lo buscado dentro de las respuestas (sin tocar las etiquetas HTML)
  function mark(html, q) {
    if (!q) return html;
    const re = new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    return html.replace(/(^|>)([^<]+)/g, (m, a, txt) => a + txt.replace(re, s => `<mark>${s}</mark>`));
  }
  // buscar en las respuestas (en el servidor: también las que aún no se han cargado)
  let respTimer = 0;
  // ?q= (búsqueda) y ?status= (pestañas de demos) juntos
  const respQs = (extra = {}) => { const p = new URLSearchParams(extra), q = (formOpen?.q || '').trim(); if (q) p.set('q', q); if (formOpen?.status) p.set('status', formOpen.status); const s = p.toString(); return s ? '?' + s : ''; };
  async function searchResponses() {
    const id = formOpen?.id, q = (formOpen?.q || '').trim(), st = formOpen?.status || '';
    try {
      const r = await api('GET', `/api/forms/${encodeURIComponent(id)}/responses${respQs()}`);
      if (formOpen?.id !== id || (formOpen.q || '').trim() !== q || (formOpen.status || '') !== st) return;
      formOpen.responses = r.responses; formOpen.more = r.more; formOpen.counts = r.counts;
      const f = formsData.forms.find(x => x.id === id), box = $('#resp-list');
      if (f && box) box.innerHTML = respList(f);
      const tabs = $('#resp-tabs'); if (f && tabs) tabs.outerHTML = respTabs(f);
    } catch (err) { toast(err.message); }
  }
  /* Editor (owners) */
  function openEditor(f) {
    formOpen = { mode: 'edit', id: f?.id || null, draft: f ? JSON.parse(JSON.stringify({ title: f.title, slug: f.slug, description: f.description, public: f.public, on_site: f.on_site, button: f.button, access: f.access || { roles: [], emails: [] }, fields: f.fields }))
      : { title: '', slug: '', description: '', public: false, on_site: false, button: '', access: { roles: [], emails: [] }, fields: [{ id: 'q1', type: 'text', label: '', help: '', required: true }] } };
    if (!teamData && isOwnerNow()) loadTeam().then(() => view === 'forms' && formOpen?.mode === 'edit' && (syncDraft(), render()));
    viewSwap(() => { render(); $('#fe-title')?.focus(); });
  }
  function syncDraft() {
    const f = $('#form-ed'), d = formOpen?.draft;
    if (!f || !d) return;
    d.title = f.elements.title.value; d.slug = f.elements.slug.value.trim().toLowerCase(); d.description = f.elements.description.value;
    if (f.elements.public) d.public = f.elements.public.checked;   // solo owners
    if (f.elements.on_site) { d.on_site = f.elements.on_site.checked; d.button = f.elements.button.value; }   // solo owners
    // La visibilidad de las respuestas se gestiona en Team (permisos por perfil), no aquí: se conserva el access que tuviera.
    d.fields = $$('.qe', f).map(q => {
      const type = q.querySelector('[name=type]').value;
      const x = { id: q.dataset.id, type, label: q.querySelector('[name=label]').value, help: q.querySelector('[name=help]').value, important: !!q.querySelector('[name=important]')?.checked };
      if (type !== 'section') x.required = q.querySelector('[name=required]')?.checked ?? false;
      if (['radio', 'checkbox', 'select'].includes(type)) {
        x.options = (q.querySelector('[name=options]')?.value || '').split('\n').map(s => s.trim()).filter(Boolean);
        x.other = !!q.querySelector('[name=other]')?.checked;
      }
      return x;
    });
  }
  function questionEditor(x, i, n) {
    const choice = ['radio', 'checkbox', 'select'].includes(x.type);
    return `
      <div class="qe${x.type === 'section' ? ' is-sec' : ''}" data-id="${esc(x.id)}">
        <div class="qe-top">
          <select name="type" aria-label="Question type">${Object.entries(FTYPES).map(([k, v]) => `<option value="${k}" ${k === x.type ? 'selected' : ''}>${v}</option>`).join('')}</select>
          ${x.type === 'section' ? '' : `<label class="check sm"><input type="checkbox" name="required" ${x.required ? 'checked' : ''}><span>Required</span></label>`}
          <span class="qe-btns"><button type="button" class="ic" data-act="q-up" aria-label="Move up" ${i ? '' : 'disabled'}>▲</button><button type="button" class="ic" data-act="q-down" aria-label="Move down" ${i < n - 1 ? '' : 'disabled'}>▼</button><button type="button" class="ic danger" data-act="q-del" aria-label="Remove question">✕</button></span>
        </div>
        <input name="label" value="${esc(x.label)}" placeholder="${x.type === 'section' ? 'Section title' : 'Question'}" maxlength="300" aria-label="Question text">
        <input name="help" value="${esc(x.help || '')}" placeholder="Help text (optional)" maxlength="600" aria-label="Help text">
        ${x.type === 'section' ? '' : `<label class="check sm qe-imp"><input type="checkbox" name="important" ${x.important ? 'checked' : ''}><span>Highlight the help text (red, so nobody misses it)</span></label>`}
        ${choice ? `<textarea name="options" rows="${Math.max(2, (x.options || []).length)}" placeholder="One option per line" aria-label="Options">${esc((x.options || []).join('\n'))}</textarea>
          ${x.type !== 'select' ? `<label class="check sm"><input type="checkbox" name="other" ${x.other ? 'checked' : ''}><span>Add an “Other” option with free text</span></label>` : ''}` : ''}
      </div>`;
  }
  function formEditor() {
    const d = formOpen.draft, isNew = !formOpen.id;
    const NO_SITE_SLUGS = ['send-your-id', 'duo-domination'];   // formularios que nunca van en la home (Duo tendrá su propio apartado aparte)
    const noSite = !!formsData.forms.find(x => x.id === formOpen.id)?.invite || NO_SITE_SLUGS.includes(d.slug);   // privado por enlace personal o excluido a mano
    return `
      <form id="form-ed" class="editor fe" novalidate>
        <button type="button" class="back" data-act="form-back">← Forms</button>
        <h1>${isNew ? 'NEW FORM' : esc(d.title || 'Form')}</h1>
        <div class="fe-grid">
          <div class="fe-main">
            <div class="field"><label for="fe-title">Title</label><input id="fe-title" name="title" value="${esc(d.title)}" maxlength="140" autocomplete="off"></div>
            <div class="field"><label for="fe-slug">Link</label><div class="slug-row"><span>${esc(location.host)}/forms/</span><input id="fe-slug" name="slug" value="${esc(d.slug)}" maxlength="60" placeholder="demo-submission" autocomplete="off" spellcheck="false"></div></div>
            <div class="field"><label for="fe-desc">Description</label><textarea id="fe-desc" name="description" rows="4" maxlength="4000">${esc(d.description || '')}</textarea></div>
          <div class="fe-side">
              <div class="fe-box fe-settings${noSite ? ' one' : ''}">
                <div class="fe-set">
                  ${isOwnerNow() ? `<label class="switch"><input type="checkbox" name="public" ${d.public ? 'checked' : ''}><span></span><b>Public link</b></label>
                  <p class="info">Open: anyone with the link can fill it in. Closed: nobody can send responses.</p>` : `<p class="badges">${d.public ? '<span class="tag">Open</span>' : '<span class="tag off">Closed</span>'}</p>`}
                  ${!isNew && d.public ? `<p class="copy-row"><a href="${esc(publicUrl(d))}" target="_blank" rel="noopener">${esc(publicUrl(d).replace(/^https?:\/\//, ''))}</a> <button type="button" class="btn ghost sm" data-act="copy-link">Copy</button></p>` : ''}
                </div>
                ${noSite ? '' : `<div class="fe-set">
                  ${isOwnerNow() ? `<label class="switch"><input type="checkbox" name="on_site" ${d.on_site ? 'checked' : ''}><span></span><b>On the site</b></label>
                  <p class="info">Shows as a button in “Send your demo” on the homepage (it has to be open).</p>
                  <div class="field"><label for="fe-btn">Button text</label><input id="fe-btn" name="button" value="${esc(d.button || '')}" maxlength="60" placeholder="Submit via Form" autocomplete="off"></div>`
                  : `<p class="info">${d.on_site ? 'It shows on the homepage. ' : ''}Only owners can open or close a form and put it on horizonrcrds.com.</p>`}
                </div>`}
              </div>
            </div>
            <p class="group">Questions</p>
            <div class="qes">${d.fields.map((x, i) => questionEditor(x, i, d.fields.length)).join('')}</div>
            <div class="card-actions"><button type="button" class="btn ghost sm" data-act="q-add">+ Question</button><button type="button" class="btn ghost sm" data-act="q-sec">+ Section</button></div>
            <p class="ed-error" id="ed-error" role="alert" hidden></p>
            <div class="ed-actions fe-actions">
              <button type="submit" class="btn primary">${isNew ? 'Create form' : 'Save changes'}</button>
              <button type="button" class="btn ghost" data-act="form-back">Cancel</button>
              ${isNew || !isOwnerNow() ? '' : '<button type="button" class="btn danger push" data-act="form-del">Delete form</button>'}
            </div>
          </div>
          <aside class="fe-prev">
            <div class="prev-head"><b>Preview</b><span class="seg prev-size" role="radiogroup" aria-label="Preview size"><label><input type="radio" name="prev-size" value="desktop" ${prevSize === 'desktop' ? 'checked' : ''}><span>Desktop</span></label><label><input type="radio" name="prev-size" value="phone" ${prevSize === 'phone' ? 'checked' : ''}><span>Phone</span></label></span><span class="muted sm-txt">How people see it on the site${d.public ? '' : ' (closed right now)'}</span>${!isNew && d.public ? `<a class="btn ghost sm" href="${esc(publicUrl(d))}" target="_blank" rel="noopener">Open ↗</a>` : ''}</div>
            <div class="prev-stage"><iframe id="fe-prev" src="/form?preview=1" title="Form preview"></iframe></div>
          </aside>
        </div>
      </form>`;
  }
  // vista previa en vivo: se manda el borrador a la página real del formulario (iframe)
  let prevTimer = 0, prevSize = 'desktop';
  // la vista previa se dibuja al ancho real (escritorio 1280 px o móvil 390 px) y se escala para caber
  function fitPreview() {
    const st = $('.prev-stage'), fr = $('#fe-prev');
    if (!st || !fr) return;
    const W = prevSize === 'phone' ? 390 : 1280, k = Math.min(1, st.clientWidth / W);
    fr.style.width = W + 'px'; fr.style.height = (st.clientHeight / k) + 'px';
    fr.style.transform = `scale(${k})`;
    fr.style.left = prevSize === 'phone' ? `${Math.max(0, (st.clientWidth - W * k) / 2)}px` : '0';
  }
  window.addEventListener('resize', fitPreview);
  document.addEventListener('change', e => { if (e.target.name === 'prev-size') { prevSize = e.target.value; fitPreview(); } });
  function growArea(t) { if (!t) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; }
  document.addEventListener('input', e => { if (e.target.id === 'fe-desc') growArea(e.target); });
  new MutationObserver(() => { if ($('.prev-stage') && !$('.prev-stage').dataset.fit) { $('.prev-stage').dataset.fit = 1; fitPreview(); growArea($('#fe-desc')); } }).observe(document.body, { childList: true, subtree: true });
  function sendPreview(focus) {
    const fr = $('#fe-prev'), d = formOpen?.draft;
    if (!fr?.contentWindow || !d) return;
    fr.contentWindow.postMessage({ type: 'hz-form', form: { title: d.title, description: d.description, public: d.public, fields: d.fields }, focus }, location.origin);
  }
  window.addEventListener('message', e => { if (e.origin === location.origin && e.data?.type === 'hz-form-ready' && view === 'forms' && formOpen?.mode === 'edit') sendPreview(); });
  document.addEventListener('input', e => {
    if (view !== 'forms' || formOpen?.mode !== 'edit' || !e.target.closest('#form-ed')) return;
    clearTimeout(prevTimer);
    prevTimer = setTimeout(() => { syncDraft(); sendPreview(e.target.closest('.qe')?.dataset.id); }, 150);
  });
  document.addEventListener('focusin', e => { const q = view === 'forms' && e.target.closest?.('#form-ed .qe'); if (q) sendPreview(q.dataset.id); });
  /* Enlaces personales de un formulario privado (Release Form): cada enlace es para una persona, vale para un solo
     envío, solo en el primer dispositivo que lo abre y durante 30 días */
  /* Enlaces personales de un formulario privado (Release Form): página propia con filtros, búsqueda y acciones.
     Cada enlace: una persona, el primer dispositivo que lo abre, un envío y 30 días. */
  const LINK_STATE = { unused: ['Not opened', 'off'], opened: ['Opened', 'wait'], sent: ['Sent', 'ok'], expired: ['Expired', 'bad'], revoked: ['Cancelled', 'bad'] };
  async function openLinks(id, keep = {}) {
    formOpen = { mode: 'links', id, links: null, filter: 'all', q: '', show: 12, made: null, ...keep };
    render();
    try { const r = await api('GET', `/api/forms/${encodeURIComponent(id)}/links`); if (formOpen?.mode === 'links' && formOpen.id === id) { formOpen.links = r.links; render(); } }
    catch (e) { toast(e.message); }
  }
  const daysTo = t => Math.ceil((t - Date.now()) / 864e5);
  function formLinks() {
    const f = formsData.forms.find(x => x.id === formOpen.id);
    if (!f) { formOpen = null; return formsPage(); }
    const all = formOpen.links, o = formOpen, ed = canEditForm(f);   // con «View» los enlaces solo se miran
    const count = k => (all || []).filter(l => k === 'all' || l.state === k).length;
    const q = o.q.trim().toLowerCase();
    const list = (all || []).filter(l => (o.filter === 'all' || l.state === o.filter) && (!q || `${l.note} ${l.by} ${l.by_name || ''}`.toLowerCase().includes(q)));
    // cada enlace es una fila como las respuestas: cerrada (casilla · artista · estado · fecha); al abrirla, los detalles
    const opened = o.openLinks || (o.openLinks = new Set()), sel = o.sel || (o.sel = new Set());
    const card = l => {
      const st = LINK_STATE[l.state] || [l.state, ''], d = daysTo(l.expires_at), live = l.state === 'unused' || l.state === 'opened', open = opened.has(l.id);
      const mates = l.grp ? (all || []).filter(x => x.grp === l.grp && x.id !== l.id).sort((a, b) => a.grp_pos - b.grp_pos).map(x => x.note).join(' & ') : '';
      return `
        <article class="resp lk-row is-${l.state}${open ? ' is-open' : ''}${sel.has(l.id) ? ' is-sel' : ''}" data-link="${esc(l.id)}">
          <header data-lk="toggle" title="Show / hide the details">
            ${ed ? `<label class="lk-ck" title="Select"><input type="checkbox" data-lk-sel="${esc(l.id)}" ${sel.has(l.id) ? 'checked' : ''} aria-label="Select"><span></span></label>` : ''}
            <span class="resp-who"><b>${esc(l.note || 'Untitled link')}</b>${mates ? `<span>with ${esc(mates)}</span>` : ''}</span>
            <span class="tag ${st[1]}">${st[0]}</span>
            <span class="resp-date">${esc(fmtDate(l.created_at))}</span>
          </header>
          ${open ? `<dl>
            <dt>Link</dt><dd>${l.url ? `<span class="lk-url">${esc(String(l.url).replace(/^https?:\/\//, ''))}</span>` : '—'}</dd>
            <dt>Created by</dt><dd>${esc(l.by_name || (l.by || '').split('@')[0] || '—')}</dd>
            <dt>${l.state === 'expired' ? 'Expired' : 'Expires'}</dt><dd>${live ? (d <= 1 ? 'Today' : `In ${d} days`) : esc(new Date(l.expires_at).toLocaleDateString('en-GB'))}</dd>
            <dt>Opened</dt><dd>${l.opened_at ? esc(fmtDate(l.opened_at)) : '—'}</dd>
            <dt>Sent</dt><dd>${l.used_at ? esc(fmtDate(l.used_at)) : '—'}</dd>
          </dl>
          <div class="lk-acts">
            ${l.url && live ? '<button type="button" class="btn ghost sm" data-lk="copy">Copy link</button>' : ''}
            ${l.used_at && l.response_id ? '<button type="button" class="btn ghost sm" data-lk="resp">See answers</button>' : ''}
            ${ed && !l.used_at ? `<button type="button" class="btn ghost sm" data-lk="extend" title="30 more days">+30 days</button>` : ''}
            ${ed && l.state === 'opened' ? '<button type="button" class="btn ghost sm" data-lk="reset" title="If the artist already used their 3 devices or browsers: the link can be opened again on new ones">New device</button>' : ''}
            ${ed ? '<button type="button" class="btn ghost sm danger-txt" data-lk="delete">Delete</button>' : ''}
          </div>` : ''}
        </article>`;
    };
    const shown = (all ? list.slice(0, o.show) : []), nSel = [...sel].filter(id => (all || []).some(x => x.id === id)).length;
    const allSel = shown.length && shown.every(l => sel.has(l.id));
    const bulk = ed && shown.length ? `<div class="lk-bulk">
        <label class="lk-ck all" title="Select all"><input type="checkbox" data-lk-selall ${allSel ? 'checked' : ''} aria-label="Select all"><span${nSel && !allSel ? ' class="part"' : ''}></span></label>
        ${nSel ? `<span class="lk-nsel">${nSel} selected</span>
          <button type="button" class="btn ghost sm danger-txt" data-lk="bulk-delete">Delete</button>
          <button type="button" class="btn ghost sm" data-lk="bulk-none">Clear</button>` : '<span class="muted sm-txt">Select links to delete several at once</span>'}
      </div>` : '';
    const chips = [['all', 'All'], ['unused', 'Not opened'], ['opened', 'Opened'], ['sent', 'Sent'], ['expired', 'Expired']];
    if (count('revoked')) chips.push(['revoked', 'Cancelled']);   // ya no cancelamos; solo se muestra si quedara alguno antiguo
    return `
      <button type="button" class="back" data-act="form-resp-back">← ${esc(f.title)}</button>
      <div class="head"><div><p class="eyebrow">Private form</p><h1>PERSONAL LINKS <span class="count">${(all || []).length}</span></h1></div></div>
      <p class="info lead">Each link is for one artist: it works on up to 3 devices or browsers, only to send <b>${esc(f.title)}</b> once, and for 30 days. A release with several artists: add each artist — each one gets their own link to fill in the whole form.</p>
      <div class="lk-bar">${ed ? `<form id="lk-new" class="lk-new" novalidate>
        <input name="note" maxlength="120" required placeholder="Artist name" aria-label="Artist name (required)" autocomplete="off">
        <button type="button" class="btn ghost" data-lk="co-add">Add artist</button>
        <button type="submit" class="btn primary">Generate link</button>
      </form>` : '<p class="info">Your role can view these links. To create or change them you need Edit on this form.</p>'}
        <input class="lk-search" type="search" placeholder="Search by artist…" value="${esc(o.q)}" aria-label="Search links"></div>
      ${o.made ? (() => {
        // enlaces recién creados: una línea por artista (nombre · enlace · Copy), sin recuadros
        const ls = o.made.links?.length ? o.made.links : [{ note: o.made.note, url: o.made.url }], many = ls.length > 1;
        // ocultos con la ✕: se pueden volver a enseñar (si se cierran sin querer, el enlace no se pierde)
        if (o.madeHidden) return `<div class="lk-made"><button type="button" class="lk-made-btn" data-lk="made-show">Show the new link${many ? 's' : ''}</button></div>`;
        return `<div class="lk-made" aria-live="polite">
          ${ls.map((x, i) => `<div class="lk-made-row">
            <span class="lk-made-name">${esc(x.note || 'Artist')}</span>
            <span class="lk-made-url" title="${esc(x.url)}">${esc(String(x.url).replace(/^https?:\/\//, ''))}</span>
            <button type="button" class="btn ghost sm" data-lk="copy-made" data-i="${i}">Copy</button>
            ${i === 0 ? '<button type="button" class="lk-made-btn lk-made-x" data-lk="made-x" aria-label="Hide" title="Hide">✕</button>' : '<span></span>'}
          </div>`).join('')}
        </div>`;
      })() : ''}
      <div class="lk-tools">
        <div class="ct-tabs lk-tabs" role="tablist">${chips.map(([k, t]) => `<button type="button" role="tab" class="${o.filter === k ? 'on' : ''}" data-lk-filter="${k}">${t}<span>${count(k)}</span></button>`).join('')}</div>
      </div>
      ${!all ? skelRows() : list.length ? `${bulk}<div class="resps lk-list">${shown.map(card).join('')}</div>
        ${list.length > o.show ? `<div class="lk-more"><button type="button" class="btn ghost" data-lk="more">Show more (${list.length - o.show})</button></div>` : ''}` : (o.q || o.filter !== 'all') ? emptyState('search', 'No links', 'No links match this filter or search.') : emptyState('link', 'No personal links yet', ed ? 'Add an artist above and generate their private link.' : 'There are no links for this form yet.')}`;
  }
  document.addEventListener('input', e => { if (e.target.closest?.('#lk-new')) e.target.removeAttribute('aria-invalid'); });
  // Send again: el artista sin marcar queda apagado (no se edita ni se envía)
  document.addEventListener('change', e => {
    if (!e.target.matches?.('#rf-send input.rf-to')) return;
    const fld = e.target.closest('.field'), inp = fld?.querySelector('input[name=n]');
    if (!inp) return;
    inp.disabled = !e.target.checked; fld.classList.toggle('rf-off', !e.target.checked); inp.removeAttribute('aria-invalid');
  });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'lk-new') return;
    e.preventDefault(); e.stopImmediatePropagation();
    const btn = e.target.querySelector('button[type=submit]'), input = e.target.elements.note, note = input.value.trim();
    if (!note) { input.setAttribute('aria-invalid', 'true'); input.focus(); toast('Write the artist name first'); return; }   // sin nombre no hay enlace
    const cos = [...e.target.querySelectorAll('input[name=co]')], empty = cos.find(x => !x.value.trim());
    if (empty) { empty.setAttribute('aria-invalid', 'true'); empty.focus(); toast('Write the name of every artist'); return; }
    btn.disabled = true;
    try {
      const collab = cos.map(x => x.value.trim());
      const r = await api('POST', `/api/forms/${encodeURIComponent(formOpen.id)}/links`, { note, ...(collab.length ? { collab } : {}) });
      const txt = r.links?.length > 1 ? r.links.map(x => `${x.note}: ${x.url}`).join('\n') : r.url;
      try { await navigator.clipboard.writeText(txt); } catch { /* se copia a mano */ }
      toast(r.links?.length > 1 ? 'Links created and copied' : 'Link created and copied');
      openLinks(formOpen.id, { made: { url: r.url, note, links: r.links }, madeHidden: false, filter: 'all', q: '', links: formOpen.links });
    } catch (x) { toast(x.message); btn.disabled = false; }
  }, true);
  document.addEventListener('input', e => {
    if (!e.target.classList?.contains('lk-search') || formOpen?.mode !== 'links') return;
    formOpen.q = e.target.value; formOpen.show = 12;
    const pos = e.target.selectionStart; render();
    const el = $('.lk-search'); if (el) { el.focus(); el.setSelectionRange(pos, pos); }
  });
  document.addEventListener('click', async e => {
    if (view !== 'forms' || formOpen?.mode !== 'links') return;
    const fl = e.target.closest('[data-lk-filter]');
    if (fl) { formOpen.filter = fl.dataset.lkFilter; formOpen.show = 12; render(); return; }
    // casillas (seleccionar uno / todos los que se ven)
    const ck = e.target.closest('[data-lk-sel]'), ca = e.target.closest('[data-lk-selall]');
    if (ck || ca) {
      const sel = formOpen.sel || (formOpen.sel = new Set());
      if (ck) { if (ck.checked) sel.add(ck.dataset.lkSel); else sel.delete(ck.dataset.lkSel); }
      else { const ids = [...document.querySelectorAll('[data-lk-sel]')].map(x => x.dataset.lkSel); if (ca.checked) ids.forEach(x => sel.add(x)); else ids.forEach(x => sel.delete(x)); }
      render(); return;
    }
    if (e.target.closest('.lk-ck')) return;
    const b = e.target.closest('[data-lk]');
    if (!b) return;
    const a = b.dataset.lk, id = b.closest('[data-link]')?.dataset.link, l = formOpen.links?.find(x => x.id === id);
    if (a === 'toggle') {
      if (e.target.closest('button, a, input')) return;
      const op = formOpen.openLinks || (formOpen.openLinks = new Set());
      if (op.has(id)) op.delete(id); else op.add(id);
      render(); return;
    }
    if (a === 'bulk-none') { formOpen.sel = new Set(); render(); return; }
    if (a === 'bulk-delete' || a === 'bulk-revoke') {
      const ids = [...(formOpen.sel || [])].filter(x => formOpen.links?.some(y => y.id === x)), del = a === 'bulk-delete';
      if (!ids.length) return;
      if (!await confirmBox(del ? `Delete ${ids.length} link${ids.length > 1 ? 's' : ''}? They stop working.` : `Cancel ${ids.length} link${ids.length > 1 ? 's' : ''}? They stop working (you can give them 30 more days later).`, del ? 'Delete' : 'Cancel links')) return;
      try {
        const r = await api('POST', `/api/forms/${encodeURIComponent(formOpen.id)}/links`, { action: del ? 'delete' : 'revoke', ids });
        toast(`${r.done} link${r.done === 1 ? '' : 's'} ${del ? 'deleted' : 'cancelled'}`);
        formOpen.sel = new Set();
        openLinks(formOpen.id, { filter: formOpen.filter, q: formOpen.q, show: formOpen.show, made: formOpen.made, madeHidden: formOpen.madeHidden, links: formOpen.links, openLinks: formOpen.openLinks });
      } catch (x) { toast(x.message); }
      return;
    }
    if (a === 'more') { formOpen.show += 12; render(); return; }
    if (a === 'co-add' || a === 'co-del') {
      // artistas del collab (hasta 3 en total): sin redibujar, para no perder lo escrito
      const fm = $('#lk-new');
      if (a === 'co-del') b.closest('.lk-co').remove();
      else if (fm && fm.querySelectorAll('.lk-co').length < 2) {
        fm.querySelector('[data-lk="co-add"]').insertAdjacentHTML('beforebegin', `<span class="lk-co"><input name="co" maxlength="120" placeholder="Artist ${fm.querySelectorAll('.lk-co').length + 2} name" aria-label="Other artist name" autocomplete="off"><button type="button" data-lk="co-del" aria-label="Remove this artist" title="Remove">✕</button></span>`);
        [...fm.querySelectorAll('.lk-co input')].at(-1)?.focus();
      }
      const n = fm ? fm.querySelectorAll('.lk-co').length : 0, add = fm?.querySelector('[data-lk="co-add"]');
      if (add) add.hidden = n >= 2;
      fm?.querySelectorAll('.lk-co input').forEach((x, i) => { x.placeholder = `Artist ${i + 2} name`; });
      const sb = fm?.querySelector('button[type=submit]'); if (sb) sb.textContent = n ? 'Generate links' : 'Generate link';
      return;
    }
    if (a === 'copy-made' || a === 'copy-all') {
      const ls = formOpen.made?.links?.length ? formOpen.made.links : [{ note: formOpen.made?.note, url: formOpen.made?.url }], txt = a === 'copy-all' ? ls.map(x => `${x.note}: ${x.url}`).join('\n') : ls[Number(b.dataset.i)]?.url;
      try {
        await navigator.clipboard.writeText(txt || '');
        // el botón confirma la copia unos segundos
        const was = b.textContent; b.textContent = 'Copied ✓'; b.classList.add('is-copied');
        setTimeout(() => { b.textContent = was; b.classList.remove('is-copied'); }, 1800);
      } catch { toast('Could not copy'); }
      return;
    }
    if (a === 'made-x' || a === 'made-show') { formOpen.madeHidden = a === 'made-x'; render(); return;
    }
    if (a === 'copy-new' || a === 'copy') {
      const u = a === 'copy' ? l.url : formOpen.made.url;
      try { await navigator.clipboard.writeText(u); toast('Link copied'); } catch { $('.lk-made input')?.select(); }
      return;
    }
    if (a === 'resp') { const fid = formOpen.id; await openResponses(fid); return; }
    const ask = { delete: `Delete the link${l.note ? ` for ${l.note}` : ''}? It stops working.`, revoke: `Cancel the link${l.note ? ` for ${l.note}` : ''}? It stops working (you can give it 30 more days later).` }[a];
    if (ask && !await confirmBox(ask, a === 'delete' ? 'Delete' : 'Cancel link')) return;
    try {
      await api('POST', `/api/forms/${encodeURIComponent(formOpen.id)}/links`, { action: a, id });
      toast({ extend: '30 more days', reset: 'It can be opened on a new device now', revoke: 'Link cancelled', delete: 'Link deleted' }[a]);
      formOpen.sel?.delete(id);
      openLinks(formOpen.id, { filter: formOpen.filter, q: formOpen.q, show: formOpen.show, made: formOpen.made, madeHidden: formOpen.madeHidden, links: formOpen.links, openLinks: formOpen.openLinks, sel: formOpen.sel });
    } catch (x) { toast(x.message); }
  });
  // demo aceptada → Release Form: un correo a cada artista con su enlace personal (aparte del de aceptación)
  document.addEventListener('submit', async e => {
    const fm = e.target;
    if (fm.id !== 'rf-send') return;
    e.preventDefault(); e.stopImmediatePropagation();
    const btn = fm.querySelector('[type=submit]'), ins = [...fm.querySelectorAll('input[name=n]')];
    const empty = ins.find(x => !x.disabled && !x.value.trim());
    if (empty) { empty.setAttribute('aria-invalid', 'true'); empty.focus(); toast('Write the name of every artist'); return; }
    if (busy || !formOpen?.id) return;
    const fid = formOpen.id, rid = Number(fm.dataset.rid);
    busy = true; btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const again = !!fm.dataset.again, tos = [...fm.querySelectorAll('input[name=to]')], only = tos.length ? tos.filter(x => x.checked).map(x => Number(x.value)) : ins.map((_, i) => i);
      if (!only.length) { toast('Choose at least one artist'); btn.disabled = false; btn.textContent = 'Send'; return; }
      const r = await api('POST', `/api/forms/${encodeURIComponent(fid)}/rfsend/${rid}`, { names: ins.map(x => x.value.trim() || x.defaultValue.trim() || 'Artist'), again, only });
      const x = formOpen?.id === fid && formOpen.responses.find(y => y.id === rid);
      if (x?.reply) x.reply.rf = r.rf;
      closeSheet(); toast(only.length > 1 ? 'Release Form sent to every artist' : only.length < ins.length ? `Release Form sent to ${ins[only[0]].value.trim()}` : 'Release Form sent');
      if (x) patchResps([rid]);
    } catch (err) {
      toast(err.message); btn.disabled = false; btn.textContent = 'Send';
      // si salió a alguno, ya cuenta como enviado: se recarga la demo para que lo diga
      if (/^Sent to /.test(err.message)) { closeSheet(); const x = formOpen?.responses.find(y => y.id === rid); if (x?.reply) { x.reply.rf = { at: Date.now(), by_name: auth.user.name || '' }; patchResps([rid]); } }
    } finally { busy = false; }
  });
  document.addEventListener('submit', async e => {
    const fm = e.target;
    if (fm.id !== 'reply-send' && fm.id !== 'reply-tpl') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy || !formOpen?.id) return;
    const fid = formOpen.id, btn = fm.querySelector('[type=submit]'), d = Object.fromEntries(new FormData(fm));
    busy = true; btn.disabled = true;
    try {
      if (fm.id === 'reply-tpl') {
        const r = await api('POST', `/api/forms/${encodeURIComponent(fid)}/replies`, { accept: { subject: d.accept_subject, body: d.accept_body }, reject: { subject: d.reject_subject, body: d.reject_body }, feedback: { subject: d.feedback_subject, body: d.feedback_body } });
        formOpen.tpl = { fid, t: r.templates };
        closeSheet(); toast('Templates saved');
      } else {
        const rid = Number(fm.dataset.rid), kind = fm.dataset.kind;
        const r = await api('POST', `/api/forms/${encodeURIComponent(fid)}/reply/${rid}`, { kind, subject: d.subject, body: d.body });
        const x = formOpen?.id === fid && formOpen.responses.find(y => y.id === rid);
        if (x) x.reply = r.reply;
        closeSheet(); toast(kind === 'accept' ? 'Acceptance email sent' : kind === 'feedback' ? 'Feedback email sent' : 'Rejection email sent');
        if (formOpen?.id === fid) {
          const c = formOpen.counts || (formOpen.counts = {});
          c.pending = Math.max(0, (c.pending || 0) - 1); c[kind] = (c[kind] || 0) + 1;
          const f = formsData.forms.find(y => y.id === fid);
          if (formOpen.status === 'pending') { formOpen.responses = formOpen.responses.filter(y => y.id !== rid); const box = $('#resp-list'); if (f && box) box.innerHTML = respList(f); }
          else if (x) patchResps([rid]);
          const tabs = $('#resp-tabs'); if (f && tabs) tabs.outerHTML = respTabs(f);
        }
      }
    } catch (err) {
      if (err.status === 401) { busy = false; logout(err.message); return; }
      toast(err.message);
      // otra persona contestó esta demo mientras tanto (el servidor no manda dos correos): se cierra y se corrige la vista sola
      if (err.status === 409 && fm.id === 'reply-send') { closeSheet(); if (formOpen?.id === fid && formOpen.mode === 'responses') searchResponses(); }
    }
    finally { busy = false; btn.disabled = false; }
  });
  async function formAction(fn, ok) {
    busy = true;
    try { await fn(); if (ok) toast(ok); }
    catch (e) { if (e.status === 401) { busy = false; logout(e.message); return; } const box = $('#ed-error'); if (box) { box.textContent = e.message; box.hidden = false; box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } else toast(e.message); throw e; }
    finally { busy = false; }
  }
  document.addEventListener('click', async e => {
    const t = e.target.closest('[data-act]');
    if (!t || busy || view !== 'forms') return;
    const id = t.closest('[data-form]')?.dataset.form;
    const act = t.dataset.act;
    if (act === 'form-new') openEditor(null);
    else if (act === 'form-edit') openEditor(formsData.forms.find(f => f.id === id));
    else if (act === 'form-resp') openResponses(id);
    else if (act === 'demos-open') {
      // «Send your demo» de la web: abierto / cerrado
      const open = !formsData.demos_open;
      if (!open && !await confirmBox('Close demo submissions? The site will say demos are closed and the demo forms stop accepting entries.', 'Close')) return;
      busy = true;
      const anim = swAnim(t, open);
      try { await api('POST', '/api/forms/demos', { open }); await anim; formsData.demos_open = open; render(); toast(open ? 'Demo submissions are open on the site' : 'Demo submissions are closed on the site'); }
      catch (err) { await anim; swAnim(t, !open); toast(err.message); }
      finally { busy = false; }
    }
    else if (act === 'form-public') {
      // abrir / cerrar el formulario desde la lista (no cambia nada más)
      const f = formsData.forms.find(x => x.id === id), open = !f.public;
      busy = true;
      const anim = swAnim(t, open);
      try {
        await api('POST', '/api/forms', { id: f.id, title: f.title, slug: f.slug, description: f.description, fields: f.fields, public: open, on_site: f.on_site, button: f.button, access: f.access });
        await anim; f.public = open; render();
        toast(open ? `${f.title} is open: ${publicUrl(f).replace(/^https?:\/\//, '')}` : `${f.title} is closed`);
      } catch (err) { await anim; swAnim(t, !open); toast(err.message); }
      finally { busy = false; }
    }
    else if (act === 'form-back') { viewSwap(() => { formOpen = null; render(); }); loadForms(); }
    else if (act === 'form-resp-back') openResponses(formOpen.id);
    else if (act === 'form-links') {
      openLinks(formOpen.id);
    } else if (act === 'form-csv') {
      const f = formsData.forms.find(x => x.id === formOpen.id);
      try {
        const r = await fetch(`/api/forms/${encodeURIComponent(f.id)}/csv`, { headers: { Authorization: `Bearer ${auth.token}` }, cache: 'no-store' });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || 'Could not download.');
        const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = `${f.slug}.csv`; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      } catch (err) { toast(err.message); }
    } else if (act === 'resp-more') {
      const last = formOpen.responses.at(-1)?.id;
      const q = (formOpen.q || '').trim();
      try { const r = await api('GET', `/api/forms/${encodeURIComponent(formOpen.id)}/responses${respQs({ from: last })}`); formOpen.responses.push(...r.responses); formOpen.more = r.more; const f = formsData.forms.find(x => x.id === formOpen.id); $('#resp-list').innerHTML = respList(f); } catch (err) { toast(err.message); }
    } else if (act === 'resp-toggle') {
      if (e.target.closest('button, a')) return;
      const rid = Number(t.closest('[data-resp]').dataset.resp);
      formOpen.openIds = formOpen.openIds || new Set();
      const opening = !formOpen.openIds.has(rid);
      if (opening) formOpen.openIds.add(rid); else formOpen.openIds.delete(rid);
      patchResps([rid]);
      // abrirla = verla: se marca como vista solo para ti (al resto del team le sigue saliendo como nueva)
      if (opening && !preview && formOpen.responses.find(r => r.id === rid && !r.seen)) markSeen([rid], true, false, true);
    } else if (act === 'resp-seen' || act === 'resp-unseen' || act === 'resp-all-seen') {
      const all = act === 'resp-all-seen', seen = act !== 'resp-unseen';
      const ids = all ? formOpen.responses.filter(r => !r.seen).map(r => r.id) : [Number(t.closest('[data-resp]').dataset.resp)];
      if (ids.length) markSeen(ids, seen, all);
    } else if (act === 'resp-reply') {
      // abre el correo ya escrito con la plantilla (se puede retocar) y se envía con un botón
      const f = formsData.forms.find(x => x.id === formOpen.id), rid = Number(t.closest('[data-resp]').dataset.resp), r = formOpen.responses.find(x => x.id === rid);
      if (!f || !r) return;
      const kind = ['accept', 'feedback'].includes(t.dataset.kind) ? t.dataset.kind : 'reject';
      let tpl; try { tpl = (await replyTemplatesFor(f))[kind]; } catch (err) { toast(err.message); return; }
      sheet(`<form id="reply-send" data-rid="${rid}" data-kind="${kind}">
        <div class="sheet-head"><h2>${kind === 'accept' ? 'Accept demo' : kind === 'feedback' ? 'Send feedback' : 'Reject demo'}</h2><button type="button" class="btn ghost sm" data-act="sheet-x">Close</button></div>
        <div class="field"><label>To</label><input value="${esc(respEmails(f, r).join(', '))}" readonly></div>
        <div class="field"><label for="rp-subj">Subject</label><input id="rp-subj" name="subject" maxlength="200" value="${esc(fillTpl(tpl.subject, f, r))}"></div>
        <div class="field"><label for="rp-body">Message</label><textarea id="rp-body" name="body" rows="11" maxlength="5000">${esc(fillTpl(tpl.body, f, r))}</textarea></div>
        ${kind === 'feedback' ? '<p class="info sm-txt">Write the changes you need. Sending it closes this demo (Feedback); if they make the changes, they send the new version through the demo form.</p>' : ''}
        <div class="confirm-actions"><button type="submit" class="btn ${kind === 'reject' ? 'danger' : 'primary'}">Send email</button></div>
      </form>`);
    } else if (act === 'resp-rf-send') {
      // a quién va (nombre de la demo, se puede retocar · su email de la demo) y un botón para enviarlo
      const f = formsData.forms.find(x => x.id === formOpen.id), rid = Number(t.closest('[data-resp]').dataset.resp), r = formOpen.responses.find(x => x.id === rid);
      if (!f || !r || !rfLinksForm()) return;
      const who = respArtists(f, r).who.slice(0, 3), again = !!t.dataset.again && !!r.reply?.rf, pick = again && who.length > 1;
      sheet(`<form id="rf-send" data-rid="${rid}"${again ? ' data-again="1"' : ''} novalidate>
        <div class="sheet-head"><h2>Send Release Form${again ? ' again' : ''}</h2><button type="button" class="btn ghost sm" data-act="sheet-x">Close</button></div>
        <p class="info sm-txt">${again ? `${pick ? 'Each chosen artist gets' : 'They get'} a new email with a new personal link (works once, for 30 days).` : `${who.length > 1 ? 'Each artist gets their own email with their personal link' : 'They get an email with their personal link'} (works once, for 30 days).`}</p>
        ${who.map((w, i) => `<div class="field"><label for="rfs-${i}">${pick ? `<input type="checkbox" class="rf-to" name="to" value="${i}" checked aria-label="Send to artist ${i + 1}"> ` : ''}Artist${who.length > 1 ? ' ' + (i + 1) : ''} · <span class="rf-em">${esc(w.email || 'no email')}</span></label><input id="rfs-${i}" name="n" maxlength="120" value="${esc(w.name)}" autocomplete="off"></div>`).join('')}
        <div class="confirm-actions"><button type="submit" class="btn primary">Send</button></div>
      </form>`);
    } else if (act === 'reply-tpl') {
      const f = formsData.forms.find(x => x.id === formOpen.id);
      if (!f) return;
      let T; try { T = await replyTemplatesFor(f); } catch (err) { toast(err.message); return; }
      const part = (k, label) => `<h3 class="rp-h">${label}</h3>
        <div class="field"><label for="rt-${k}-s">Subject</label><input id="rt-${k}-s" name="${k}_subject" maxlength="200" value="${esc(T[k].subject)}"></div>
        <div class="field"><label for="rt-${k}-b">Message</label><textarea id="rt-${k}-b" name="${k}_body" rows="8" maxlength="5000">${esc(T[k].body)}</textarea></div>`;
      sheet(`<form id="reply-tpl">
        <div class="sheet-head"><h2>Reply templates</h2><button type="button" class="btn ghost sm" data-act="sheet-x">Close</button></div>
        <p class="info sm-txt">{artist} and {track} are replaced with each response’s artist and track. You can still edit the email before sending it.</p>
        ${part('accept', 'Accept')}${part('feedback', 'Feedback')}${part('reject', 'Reject')}
        <div class="confirm-actions"><button type="submit" class="btn primary">Save templates</button></div>
      </form>`);
    } else if (act === 'resp-tab') {
      formOpen.status = t.dataset.st || '';
      formOpen.responses = null; formOpen.more = false;
      const f = formsData.forms.find(x => x.id === formOpen.id), box = $('#resp-list'), tabs = $('#resp-tabs');
      if (f && tabs) tabs.outerHTML = respTabs(f);
      if (f && box) box.innerHTML = respList(f);
      searchResponses();
    } else if (act === 'sheet-x') {
      closeSheet();
    } else if (act === 'resp-del') {
      const rid = Number(t.closest('[data-resp]').dataset.resp);
      if (!await confirmBox('Delete this response? This can’t be undone.', 'Delete')) return;
      try {
        const fid = formOpen.id, gone = formOpen.responses.find(r => r.id === rid);
        await formAction(() => api('DELETE', `/api/forms/${encodeURIComponent(fid)}/responses/${rid}`), 'Response deleted');
        formOpen.responses = formOpen.responses.filter(r => r.id !== rid);
        const f = formsData.forms.find(x => x.id === fid);
        if (f) f.total--;
        // era nueva: el aviso rojo (menú y tarjeta del formulario) baja ya, no se queda en rojo sin nada dentro
        if (gone && !gone.seen) {
          if (f) f.unseen = Math.max(0, (f.unseen || 0) - 1);
          unseenAt = Date.now();
          unseen = { ...unseen, total: Math.max(0, unseen.total - 1), forms: { ...(unseen.forms || {}), [fid]: Math.max(0, ((unseen.forms || {})[fid] || 0) - 1) } };
          paintBadge();
        }
        render();
        searchResponses();   // los números (#) y los contadores de las pestañas se recalculan: la siguiente pasa a ocupar su sitio
      } catch { /* aviso ya mostrado */ }
    } else if (act === 'copy-link') {
      try { await navigator.clipboard.writeText(publicUrl(formOpen.draft)); toast('Link copied'); } catch { toast(publicUrl(formOpen.draft)); }
    } else if (['q-add', 'q-sec', 'q-up', 'q-down', 'q-del'].includes(act)) {
      syncDraft();
      const fs = formOpen.draft.fields, qi = fs.findIndex(x => x.id === t.closest('.qe')?.dataset.id);
      // id que no se repite nunca (si fuera el de una pregunta borrada, sus respuestas antiguas saldrían en la nueva)
      const nid = () => { let id; do { id = 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); } while (fs.some(x => x.id === id)); return id; };
      if (act === 'q-add') fs.push({ id: nid(), type: 'text', label: '', help: '', required: false });
      if (act === 'q-sec') fs.push({ id: nid(), type: 'section', label: '', help: '' });
      if (act === 'q-del') fs.splice(qi, 1);
      if (act === 'q-up' && qi > 0) [fs[qi - 1], fs[qi]] = [fs[qi], fs[qi - 1]];
      if (act === 'q-down' && qi < fs.length - 1) [fs[qi + 1], fs[qi]] = [fs[qi], fs[qi + 1]];
      render();
      if (act === 'q-add' || act === 'q-sec') $$('.qe').at(-1)?.querySelector('[name=label]')?.focus();
    } else if (act === 'form-del') {
      const f = formsData.forms.find(x => x.id === formOpen.id);
      if (!await confirmBox(`Delete “${f?.title}” and its ${f?.total || 0} responses? This can’t be undone.`, 'Delete')) return;
      try { await formAction(() => api('DELETE', `/api/forms/${encodeURIComponent(formOpen.id)}`), 'Form deleted'); formOpen = null; formsData = null; render(); } catch { /* aviso ya mostrado */ }
    }
  });
  document.addEventListener('change', e => {
    // cambiar el tipo de pregunta redibuja (aparecen o desaparecen las opciones)
    if (view === 'forms' && e.target.matches('.qe [name=type]')) { syncDraft(); render(); }
  });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'form-ed') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy) return;
    syncDraft();
    const d = formOpen.draft;
    if (!d.slug && d.title) d.slug = d.title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    try {
      const r = await formAction(() => api('POST', '/api/forms', { id: formOpen.id || undefined, ...d }), formOpen.id ? 'Form saved' : 'Form created');
      formOpen = null; formsData = null; render();
    } catch { /* aviso ya mostrado */ }
  }, true);

  /* ---------------- Contratos (PDF exacto del Google Doc) ---------------- */
  // Cada contrato es el PDF descargado del Google Doc del sello, sin tocar. Aquí se sube, se marca dónde firma el
  // artista, se crea el enlace de firma y se guarda/descarga el contrato firmado.
  const CONTRACTS_DOC = 'https://docs.google.com/document/d/1rUCOAySY2XHqnmgFeH9fjF3xgXDa9cg0vy8qWJVN274/edit?authuser=contacthorizonids@gmail.com';
  let ctData = null, ctErr = '', ctLoading = false, ctOpen = null, ctTab = 'contracts';
  const CT_STATUS = { draft: ['Not sent', 'off'], sent: ['Sent', ''], signed: ['Signed', 'ok'], void: ['Cancelled', 'off'] };
  const ctCanEdit = () => !!ctData?.canEdit && can('contracts', 'edit');
  async function loadContracts() {
    if (ctLoading) return;
    ctLoading = true;
    try { ctData = await api('GET', '/api/contracts'); ctErr = ''; paintBadge(); autoDrive(); }
    catch (e) { ctErr = e.message; if (e.status === 401) { ctLoading = false; logout(e.message); return; } }
    ctLoading = false;
    if (view === 'contracts' || view === 'home') render();
  }
  async function authFetch(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${auth.token}` }, cache: 'no-store' });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new GhError(j.message || `Error ${r.status}`, r.status); }
    return r;
  }
  const signerUrl = sg => `${location.origin}/sign/${sg.token}`;
  const ctName = c => {
    const kind = c.kind === 'draft' || /draft/i.test(c.title || '') ? 'DRAFT CONTRACT' : /remix/i.test(c.title || '') ? 'REMIX AUTHORIZATION' : 'RELEASE CONTRACT';
    const who = [String(c.artist || '').split(/\s*(?:,|&|\band\b)\s*/i).map(x => x.trim()).filter(Boolean).join(' & '), String(c.release_name || c.vars?.Track || '').trim()].filter(Boolean).join(' - ');
    return `HORIZON RCRDS ${kind}${who ? ' | ' + who : ''}`;
  };
  // nombre que se ve en el panel: «Artista 1, Artista 2 & Artista 3 – Track» (el título guardado, los PDF y los archivos no cambian)
  const joinArtists = l => l.length > 1 ? `${l.slice(0, -1).join(', ')} & ${l[l.length - 1]}` : l[0] || '';
  const ctShow = c => {
    if (isTpl(c)) return c.title;
    const norm = x => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''), artist = String(c.artist || '').trim();
    // los nombres tal cual se pusieron (uno puede llevar «&» dentro); si no cuadran con el artista, se separa el texto
    const lists = [(c.remix?.originals || []).map(x => x.name), (c.signers || []).map(x => x.label), String(c.vars?.['Artists clause name'] || '').split(', ')].map(l => l.map(x => String(x || '').trim()).filter(Boolean));
    const who = joinArtists(lists.find(l => l.length && norm(l.join('')) === norm(artist)) || artist.split(/\s*,\s*|\s+&\s+/).filter(Boolean));
    const rest = String(c.title || '').split(/\s+[—–|-]\s+/).map(x => x.trim()).filter(x => x && norm(x) !== norm(artist)
      && !/^(horizon rcrds\s+)?((official\s+)?(release|remix|draft)\s+(contract|authorization)|contract(\s+draft)?|draft|trio|duo|\d+\+?\s*artists?|hrz\s*#?\s*\d+)$/i.test(x));
    const track = String(c.release_name || c.vars?.Track || c.vars?.track || c.vars?.['Remix title'] || '').trim() || rest.join(' – ');
    return [who, track].filter(Boolean).join(' – ') || c.title;
  };
  // un contrato por artista (4+): el nombre es el mismo en todos, así que debajo se dice de quién es
  const ctWhose = c => c.signers.length === 1 && norm1(c.artist) !== norm1(c.signers[0].label) && String(c.artist || '').split(/\s*,\s*|\s+&\s+/).some(x => norm1(x) === norm1(c.signers[0].label)) ? `Signs: ${c.signers[0].label}` : '';
  const norm1 = x => String(x || '').trim().toLowerCase();
  const pdfName = (c, extra = '') => `${ctName(c).replace(/\|/g, 'ǀ').replace(/[\\/:*?"<>]+/g, '')}${extra}.pdf`;
  // contratos con firmas nuevas (número rojo en «Contracts» hasta que abres ese contrato)
  const ctLast = c => Math.max(0, ...c.signers.map(x => x.signed_at || 0));
  const ctSaveSeen = () => { try { localStorage.setItem('hz_ct_seen', JSON.stringify(ctSeen)); } catch { /* nada */ } };
  function ctNew() {
    if (!ctData) return [];
    if (!ctSeen) { ctSeen = {}; for (const c of ctData.contracts) ctSeen[c.id] = ctLast(c); ctSaveSeen(); }   // la primera vez: lo que ya había no cuenta
    return ctData.contracts.filter(c => !isTpl(c) && ctLast(c) > (ctSeen[c.id] || 0));
  }
  function ctMarkSeen(c) { if (!c || !ctSeen) return; const t = ctLast(c); if (t > (ctSeen[c.id] || 0)) { ctSeen[c.id] = t; ctSaveSeen(); paintBadge(); } }
  // cada 15 s: contratos al día (firmas nuevas → número y lista sin recargar)
  // false: no se pudo (ocupado o sin conexión) y se repite en la siguiente vuelta
  async function checkContracts() {
    if (!auth || preview || !can('contracts')) return;
    if (busy || ctLoading || ctSorting) return false;   // (ya se están pidiendo, o se está ordenando la lista)
    try {
      const r = await api('GET', '/api/contracts'), before = new Map((ctData?.contracts || []).map(c => [c.id, c]));
      const sig = c => `${c.status}|${c.signers.map(x => (x.signed_at || 0) + ':' + (x.emailed_at || 0)).join(',')}|${c.drive_url}|${c.title}`;
      if (ctSorting) return false;
      const changed = !ctData || JSON.stringify(r.order || {}) !== JSON.stringify(ctData.order || {}) || r.contracts.length !== ctData.contracts.length || r.contracts.some(c => !before.get(c.id) || sig(before.get(c.id)) !== sig(c));
      if (!changed) { autoDrive(); return; }
      ctData = r; paintBadge(); autoDrive();
      if (view !== 'contracts' || busy) return;
      if (!ctOpen) render();
      else if (ctOpen.mode === 'contract' && ctOpen.contract) {
        const now = r.contracts.find(c => c.id === ctOpen.id), was = before.get(ctOpen.id);
        if (now && was && sig(now) !== sig(was) && !document.activeElement?.closest?.('#ct-ed input, #ct-ed select')) ctRefresh();
      }
    } catch { return false; }
  }
  // (se pide sola cuando /api/live dice que algo de los contratos cambió)
  const isTpl = c => c?.kind === 'template';
  function ctList() {
    const all = ctData.contracts, ed = ctCanEdit(), tab = ctTab, fresh = new Set(ctNew().map(c => c.id));
    const tpls = ctSort('templates', all.filter(isTpl)), list = all.filter(c => !isTpl(c) && c.status !== 'signed'), done = ctSort('signed', all.filter(c => !isTpl(c) && c.status === 'signed'), (a, b) => (b.signed_at || 0) - (a.signed_at || 0));
    const noDrive = done.filter(c => !c.drive_url);
    const sortable = rows => ed && isOwnerNow() && rows.length > 1;
    // si una lista de la pestaña lleva asa, las demás dejan su hueco: todos los títulos alineados
    const anySort = sortable(tab === 'templates' ? tpls : tab === 'signed' ? done : []) || (tab === 'contracts' && [c => isDraft(c), ...['sent', 'draft', 'void'].map(st => c => !isDraft(c) && c.status === st)].some(f => sortable(list.filter(f))));
    const ol = (key, rows) => `<ol class="list" data-ctlist="${key}" data-was="${esc(rows.map(c => c.id).join())}">${rows.map(row).join('')}</ol>`;
    const state = c => isTpl(c) ? (!c.pdf ? 'PDF missing' : !c.doc_url ? 'No Google Doc' : !isRemixTpl(c) && c.signers.some(x => !x.box) ? 'Signatures not placed' : 'Ready')
      : isDraft(c) ? (c.sent_at ? `Sent for review · ${esc(fmtDate(c.sent_at))}` : 'Not sent')
      : c.status === 'signed' ? 'Signed ' + esc(fmtDate(c.signed_at)) + (c.drive_url ? ' · In Drive' : '')
      : c.status === 'void' ? 'Links don’t work' : !c.pdf ? (c.pdf_state === 'making' ? 'Making the PDF…' : 'PDF missing') : c.signers.some(x => !x.box) ? 'Signatures not placed' : c.status === 'draft' && rxNeeds(c).length ? 'Permission missing'
      : c.sent_at ? `Signed ${c.signers.filter(x => x.signed).length} of ${c.signers.length}` : 'Ready to send';
    const row = (c, i, rows) => `
        <li class="row ct${fresh.has(c.id) ? ' is-new' : ''}${anySort ? ' can-sort' : ''}" data-ctid="${esc(c.id)}">
          ${sortable(rows) ? `<button type="button" class="grip" aria-label="Drag to reorder ${esc(ctShow(c))}" title="Drag to reorder">${GRIP_SVG}</button>` : anySort ? '<span class="grip-gap"></span>' : ''}
          <span class="meta"><b>${esc(ctShow(c))}</b><span>${isTpl(c) ? `${c.signers.length} signer${c.signers.length > 1 ? 's' : ''}` : esc(ctWhose(c))}</span></span>
          ${isTpl(c) ? '<span class="tag off">Template</span>' : isDraft(c) ? '<span class="tag off">Draft</span>' : `<span class="tag ${CT_STATUS[c.status]?.[1] || ''}">${CT_STATUS[c.status]?.[0] || c.status}</span>`}
          <span class="muted sm-txt">${fresh.has(c.id) ? '<b class="ct-new">New signature</b> · ' : ''}${state(c)}</span>
          <span class="row-btns">${isTpl(c) && ed && c.pdf && (c.doc_url || isDraftTpl(c)) ? '<button type="button" class="btn primary sm" data-ct="use">Use</button>' : ''}${c.drive_url ? `<a class="btn ghost sm" href="${esc(c.drive_url)}" target="_blank" rel="noopener">Drive ↗</a>` : ''}<button type="button" class="btn ghost sm" data-ct="open">Open</button></span>
        </li>`;
    const group = (name, key, rows) => rows.length ? `<h2 class="ct-group-h">${name} <span>${rows.length}</span></h2>${ol(key, ctSort(key, rows, byNew))}` : '';
    const byNew = (a, b) => (b.sent_at || b.created_at || 0) - (a.sent_at || a.created_at || 0);
    const body = tab === 'activity' ? ctActivityAll() : tab === 'templates' ? (tpls.length ? ol('templates', tpls) : '<ol class="list"><li class="empty">No templates yet.</li></ol>')
      : tab === 'signed' ? (done.length ? ol('signed', done) : '<ol class="list"><li class="empty">No signed contracts yet.</li></ol>')
      : list.length ? [
        group('Waiting for signatures', 'sent', list.filter(c => !isDraft(c) && c.status === 'sent')),
        group('Not sent yet', 'draft', list.filter(c => !isDraft(c) && c.status === 'draft')),
        group('Drafts sent for review', 'review', list.filter(isDraft)),
        group('Cancelled', 'void', list.filter(c => !isDraft(c) && c.status === 'void')),
      ].join('') : '<ol class="list"><li class="empty">No contracts waiting.</li></ol>';
    return `
      <div class="head"><div><p class="eyebrow">Signatures</p><h1>CONTRACTS</h1></div>
        <div class="head-btns">${ed ? (tab === 'templates' ? '<button type="button" class="btn primary" data-ct="new-tpl">+ New template</button>' : '<button type="button" class="btn primary" data-ct="new">+ New contract</button>') : ''}</div></div>
      <div class="ct-tabs" role="tablist">
        <button type="button" role="tab" class="${tab === 'contracts' ? 'on' : ''}" data-ct="tab-contracts">Contracts <span>${list.length}</span></button>
        <button type="button" role="tab" class="${tab === 'signed' ? 'on' : ''}" data-ct="tab-signed">Signed <span>${done.length}</span>${done.some(c => fresh.has(c.id)) ? '<i class="ct-dot"></i>' : ''}</button>
        <button type="button" role="tab" class="${tab === 'templates' ? 'on' : ''}" data-ct="tab-templates">Templates <span>${tpls.length}</span></button>
        <button type="button" role="tab" class="${tab === 'activity' ? 'on' : ''}" data-ct="tab-activity">Activity</button>
      </div>
      ${tab === 'signed' ? driveBox(ed, noDrive) : ''}
      ${body}`;
  }
  // elegir plantilla para un contrato nuevo
  function ctPick() {
    const tpls = ctSort('templates', ctData.contracts.filter(c => isTpl(c) && c.pdf && (c.doc_url || isDraftTpl(c))));
    return `
      <div class="editor ct-ed">
        <button type="button" class="back" data-ct="back">← Contracts</button>
        <h1>NEW CONTRACT</h1>
        <p class="info lead">Choose the template:</p>
        <ol class="list">${tpls.length ? tpls.map(c => `
          <li class="row ct" data-ctid="${esc(c.id)}"><span class="meta"><b>${esc(c.title)}</b><span>${c.signers.map(x => esc(x.label)).join(' · ')}</span></span><span></span><span></span>
            <span class="row-btns"><button type="button" class="btn primary sm" data-ct="use">Use</button></span></li>`).join('') : '<li class="empty">No templates ready (with Google Doc and PDF).</li>'}
        </ol>
      </div>`;
  }
  function ctNewTpl() {
    return `
      <form id="ct-tpl" class="editor ct-ed" novalidate>
        <button type="button" class="back" data-ct="back">← Templates</button>
        <h1>NEW TEMPLATE</h1>
        <p class="info lead">Create a new tab in your contracts Google Doc with the template text and paste its link here (with the tab open, copy the browser address).</p>
        <div class="field"><label for="tp-title">Template name</label><input id="tp-title" name="title" maxlength="160" placeholder="e.g. Release — 1 artist" autocomplete="off"></div>
        <div class="field"><label for="tp-doc">Google Doc tab link</label><input id="tp-doc" name="doc" placeholder="https://docs.google.com/document/d/…/edit?tab=t.…" spellcheck="false" autocomplete="off"></div>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions"><button type="submit" class="btn primary">Create template</button><a class="btn ghost" href="${CONTRACTS_DOC}" target="_blank" rel="noopener">Open the Google Doc ↗</a></div>
      </form>`;
  }
  // rellenar los datos de un contrato nuevo a partir de una plantilla
  const isDraftTpl = t => /draft/i.test(t?.title || '');
  const isDraft = c => c?.kind === 'draft';
  const sendBtn = c => isDraft(c) ? '<button type="button" class="btn primary" data-ct="send">Send for review</button>' : '<button type="button" class="btn primary" data-ct="send" title="Each artist gets an email with their private link to read and sign">Send to sign</button>';
  // cuántos artistas tiene el contrato (firmantes del mismo contrato, o una copia por artista)
  const artistsOf = t => t.signers.length > 1 ? t.signers.length : copiesOf();
  // a qué artista pertenece cada dato («Artist 2 legal name» → 2; en contratos de 1 artista, los datos personales → 1)
  const PERSONAL = /^(artist name|legal name|e-?mail|age|address|city)/i;
  const SMALL = /^(de|del|la|las|los|el|y|e|da|das|do|dos|di|van|von|der|of|the|and)$/i;
  // «nune nunito» → «Nune Nunito», «benito juares, 000111» → «Benito Juares, 000111», «mexico» → «Mexico» (lo que ya va en mayúsculas no se toca)
  const titleCase = v => String(v || '').replace(/\S+/g, (w, at) => at && SMALL.test(w) ? w.toLowerCase() : w.replace(/^(\p{Ll})/u, c => c.toUpperCase()));
  const needsCaps = name => /legal|address|city|country/i.test(name);
  const fieldArtist = (name, n, copies) => { const k = Number((String(name).match(/^artist (\d)/i) || [])[1]) || 0; if (k) return k; if (!PERSONAL.test(name)) return 0; return copies ? 'each' : n === 1 ? 1 : 0; };
  const isCopies = t => t.signers.length === 1 && artistsOf(t) > 1;
  // nombre del campo en el formulario (los «each» van una vez por artista)
  const fieldInput = (i, who, k) => who === 'each' ? `f${i}_${k}` : `f${i}`;
  // el nombre y el email de cada artista se escriben una vez (arriba de su bloque) y van también al contrato
  const isDupField = name => /^artist( \d)? name$|^(artist \d )?e-?mail$/i.test(name);
  // el track del contrato es el «Track name» del formulario (no se pide dos veces)
  const isTrackField = name => /^track$/i.test(name);
  const fieldDefault = f => /date/i.test(f.name) && !/original/i.test(f.name) ? today() : /^label (representative|signatory)$/i.test(f.name) ? f.current : '';
  // tarjeta de un bloque del formulario: icono, título, para qué es y, a la derecha, lo que la rellena sola
  const CD_IC = {
    form: '<path d="M8 4.5H6.5A1.5 1.5 0 0 0 5 6v13.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V6a1.5 1.5 0 0 0-1.5-1.5H16"/><rect x="8" y="3" width="8" height="3.5" rx="1"/><path d="M8.5 11.5h7M8.5 15.5h4.5"/>',
    disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 6.2A5.8 5.8 0 0 1 17.8 12"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c.6-4 3.6-6 7.5-6s6.9 2 7.5 6"/>',
    label: '<path d="M5 21V5.500A1.500 1.500 0 0 1 6.500 4h7A1.500 1.500 0 0 1 15 5.500V21M15 10h2.500A1.500 1.500 0 0 1 19 11.500V21M3 21h18M8.500 8h3M8.500 12h3M8.500 16h3"/>',
    rights: '<path d="M12 3l7.500 3v5.500c0 4.500-3.100 7.900-7.500 9.500-4.400-1.600-7.500-5-7.500-9.500V6z"/><path d="M9 12l2.200 2.200L15.200 10"/>',
    split: '<circle cx="7.500" cy="7.500" r="2.500"/><circle cx="16.500" cy="16.500" r="2.500"/><path d="M18 6L6 18"/>',
  };
  const cdCard = (ic, title, sub, inner, { from = '', cls = '' } = {}) => `
        <section class="cd ${cls}">
          <div class="cd-h"><span class="cd-ic"><svg viewBox="0 0 24 24" aria-hidden="true">${CD_IC[ic]}</svg></span><div class="cd-t"><h2>${title}</h2><p>${sub}</p></div>${from}</div>
          ${inner}
        </section>`;
  const cdGrid = (l, cls = '') => l.length ? `<div class="cd-g ${cls}">${l.join('')}</div>` : '';
  function ctUse() {
    const t = ctOpen.tpl, fields = ctOpen.fields, rf = ctOpen.rf;
    if (ctOpen.rx) { setTimeout(rxTotal, 0); return rxForm(); }
    if (isDraftTpl(t)) return `
      <form id="ct-use" class="editor ct-ed ct-draft" novalidate>
        <button type="button" class="back" data-ct="back">← Contracts</button>
        <p class="eyebrow">Contract draft</p>
        <h1>SEND A DRAFT</h1>
        <p class="info lead">The artist gets an email with a private link to read the draft online. They can’t sign it or download it.</p>
        <div class="row2 wide"><div class="field"><label for="u-cn0">Artist name</label><input id="u-cn0" name="cn0" maxlength="60" autocomplete="off"></div>
          <div class="field"><label for="u-em0">Send it to (email)</label><input id="u-em0" name="em0" type="email" maxlength="160" autocomplete="off" placeholder="artist@email.com"></div></div>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions"><button type="submit" class="btn primary">Send draft</button><button type="button" class="btn ghost" data-ct="back">Cancel</button></div>
      </form>`;
    const n = artistsOf(t), copies = isCopies(t);
    const label = f => esc(f.name.replace(/^(Artist \d|Label) /i, '').replace(/^./, x => x.toUpperCase()));
    const fieldHtml = (f, i, k = 0) => { const nm = fieldInput(i, fieldArtist(f.name, n, copies), k); return `<div class="field"><label for="u-${nm}">${label(f)}</label><input id="u-${nm}" name="${nm}" maxlength="500" value="${esc(fieldDefault(f))}" autocomplete="off"></div>`; };
    const all = (fields || []).map((f, i) => [f, i, fieldArtist(f.name, n, copies)]);
    const isLabel = f => /^label /i.test(f.name);
    const general = all.filter(([f, , w]) => w === 0 && !isLabel(f)), labelF = all.filter(([f, , w]) => w === 0 && isLabel(f)), mine = k => all.filter(([f, , w]) => (w === k || w === 'each') && !isDupField(f.name));
    const picker = k => rf?.list?.length ? `<div class="cd-from"><label class="sr-only" for="u-from${k}">${n > 1 ? `Fill artist ${k} from a Release Form` : 'Fill from a Release Form'}</label><select id="u-from${k}" class="u-from" data-k="${k}"><option value="">${n > 1 ? 'Fill from a Release Form…' : 'Choose a response…'}</option>${rfOptions(n).map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('')}</select></div>` : '';
    // nombre y nombre legal, email y edad, dirección y ciudad: de dos en dos
    const artist = k => {
      const own = mine(k).map(([f, i]) => [/legal/i.test(f.name), fieldHtml(f, i, k)]);
      return cdGrid([`<div class="field"><label for="u-cn${k - 1}">Artist name</label><input id="u-cn${k - 1}" name="cn${k - 1}" maxlength="60" autocomplete="off"></div>`, ...own.filter(x => x[0]).map(x => x[1]),
        `<div class="field"><label for="u-em${k - 1}">Email · signing link goes here</label><input id="u-em${k - 1}" name="em${k - 1}" type="email" maxlength="160" autocomplete="off"></div>`, ...own.filter(x => !x[0]).map(x => x[1])]);
    };
    const head = `
        <button type="button" class="back" data-ct="back">← Contracts</button>
        <p class="eyebrow">New contract · template “${esc(t.title)}”</p>
        <h1>CONTRACT DETAILS</h1>`;
    // número y fecha; artistas (salen solos de sus tarjetas) y track: se escribe una vez y va al contrato, al título y a Drive
    const relWho = `<div class="field"><label for="u-who">${n > 1 ? 'Artists' : 'Artist'}</label><input id="u-who" name="release_artist" readonly tabindex="-1" placeholder="Fills in from below"></div>`;
    const relName = '<div class="field"><label for="u-rel">Track name</label><input id="u-rel" name="release_name" maxlength="160" autocomplete="off"></div>';
    const dateF = general.find(([f]) => /^date$/i.test(f.name));
    const release = cdCard('disc', 'Release', 'What is being signed', cdGrid([
      ...(dateF ? [fieldHtml(dateF[0], dateF[1])] : []), relWho, relName, ...general.filter(x => x !== dateF && !isTrackField(x[0].name)).map(([f, i]) => fieldHtml(f, i))])
      + `<div class="field"><label for="u-title">Contract title</label><input id="u-title" name="title" maxlength="160" value="${esc(t.title)} — " autocomplete="off"></div>${fields ? '' : '<p class="info">Reading the template…</p>'}`);
    const labelCard = labelF.length ? cdCard('label', 'Label', 'Already filled in', cdGrid(labelF.map(([f, i]) => fieldHtml(f, i)))) : '';
    const note = fields ? '<p class="info">Everything goes into the contract in every place it appears. Every detail is needed.</p>' : '';
    const end = `
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions"><button type="submit" class="btn primary" ${fields ? '' : 'disabled'}>Create contract</button><button type="button" class="btn ghost" data-ct="back">Cancel</button></div>`;
    // 1 artista: el Release Form arriba, porque rellena casi todo
    if (n === 1) return `
      <form id="ct-use" class="editor ct-ed cd-form" novalidate>${head}
        ${picker(1) ? cdCard('form', 'Fill from a Release Form', 'Fills in the track and the artist', '', { from: picker(1), cls: 'cd-fill' }) : ''}
        ${release}
        ${cdCard('user', 'Artist', 'Who signs the contract', artist(1))}
        ${labelCard}${note}${end}
      </form>`;
    // varios artistas: una tarjeta por artista con su Release Form, su nombre, su email y sus datos
    return `
      <form id="ct-use" class="editor ct-ed cd-form" novalidate>${head}
        ${release}
        ${Array.from({ length: n }, (_, x) => cdCard('user', `Artist ${x + 1}`, copies ? 'Gets their own copy and signs it' : 'Signs this contract', artist(x + 1), { from: picker(x + 1) })).join('')}
        ${copies && (n < 8 || n > tplArtists(t)) ? `<div class="copy-btns">${n < 8 ? '<button type="button" class="btn ghost sm" data-ct="copy-add">+ Add artist</button>' : ''}${n > tplArtists(t) ? '<button type="button" class="btn ghost sm" data-ct="copy-del">Remove last</button>' : ''}</div>` : ''}
        ${labelCard}${note}${end}
      </form>`;
  }
  /* Un contrato, una copia por artista (p. ej. «4+ Artists»: 4 o más): mismos datos, cada uno firma la suya */
  const tplArtists = t => Number((String(t?.title || '').match(/(\d+)\+?\s*artists/i) || [])[1]) || 1;
  const copiesOf = () => ctOpen?.copies || tplArtists(ctOpen?.tpl);
  const today = () => { const d = new Date(); return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`; };
  /* Release Form → datos del contrato (nombres artísticos, nombres reales, email, país, track) */
  const RF_KEYS = { artist: /^artist name/i, legal: /^legal full name/i, email: /^contact email/i, country: /^country/i, track: /^track title/i, age: /^(age\b|date of birth|birth)/i, address: /address/i, city: /^city/i };
  function rfRead(r) {
    const o = {};
    for (const f of ctOpen.rf.fields) for (const [k, re] of Object.entries(RF_KEYS)) if (re.test(f.label || '') && !o[k]) o[k] = String(r.data?.[f.id] ?? '').trim();
    return o;
  }
  // collab (1/2, 2/2…) con más de un artista: una sola opción «Collab · A & B — Track»; al elegirla, cada uno va a su bloque
  const rfGroup = grp => ctOpen.rf.list.filter(x => x.collab?.grp === grp).sort((a, b) => a.collab.pos - b.collab.pos || b.at - a.at)
    .filter((x, i, a) => a.findIndex(y => y.collab.pos === x.collab.pos) === i);
  function rfOptions(n) {
    const out = [], seen = new Set();
    for (const r of ctOpen.rf.list) {
      const grp = r.collab?.grp;
      if (n > 1 && grp) {
        if (seen.has(grp)) continue;
        const g = rfGroup(grp);
        if (g.length > 1) {
          seen.add(grp);
          const os = g.map(rfRead), main = g.find(x => x.collab.pos === 1) || g[0];
          out.push([`g:${grp}`, `Collab · ${os.map(o => o.artist || '—').join(' & ')} — ${rfRead(main).track || '—'} · ${new Date(Math.max(...g.map(x => x.at))).toLocaleDateString('en-GB')}${g.length < (r.collab.n || 0) ? ` (${g.length} of ${r.collab.n} filled in)` : ''}`]);
          continue;
        }
      }
      out.push([String(r.id), rfLabel(r)]);
    }
    return out;
  }
  function rfFillGroup(grp) {
    const f = $('#ct-use'), n = artistsOf(ctOpen.tpl), g = rfGroup(grp).filter(x => x.collab.pos <= n);
    if (!f || !g.length) return;
    f.querySelectorAll('.u-from').forEach(s => { if (s.value === `g:${grp}`) s.value = ''; });
    for (const m of g) { rfFill(m.collab.pos, m.id, true); const sel = f.querySelector(`.u-from[data-k="${m.collab.pos}"]`); if (sel) sel.value = `g:${grp}`; }
    const total = rfGroup(grp).length;
    toast(`Collab: ${g.map(m => `Artist ${m.collab.pos}`).join(' & ')} filled from their Release Forms${total > g.length ? ` (this contract has room for ${n})` : ''} — check them`);
  }
  const rfLabel = r => { const o = rfRead(r); return `#${r.n} · ${o.artist || '—'} — ${o.track || '—'}${r.collab ? ` (with ${(r.collab.with || []).join(' & ')})` : ''} · ${new Date(r.at).toLocaleDateString('en-GB')}`; };
  // las respuestas del Release Form: se guardan en memoria (por sesión) y se piden al pulsar «New contract», para que el formulario salga ya completo
  let rfMem = null, rfBusy = null;
  const rfKnown = () => !!rfMem && rfMem.tok === auth?.token;
  const rfNow = () => rfKnown() ? rfMem.rf : null;
  function rfFetch() {
    const tok = auth?.token;
    if (rfBusy?.tok === tok) return rfBusy.p;
    const p = (async () => {
      const fs = await api('GET', '/api/forms');
      const forms = (fs.forms || []).filter(f => /^release-form/.test(f.slug));
      if (!forms.length) { rfMem = { tok, rf: null }; return null; }
      const lists = await Promise.all(forms.map(f => api('GET', `/api/forms/${encodeURIComponent(f.id)}/responses`).then(r => r.responses).catch(() => [])));
      const rf = { fields: forms.flatMap(f => f.fields || []), list: lists.flat().sort((a, b) => b.at - a.at).slice(0, 100) };
      rfMem = { tok, rf };
      return rf;
    })().finally(() => { rfBusy = null; });
    rfBusy = { tok, p };
    return p;
  }
  async function rfLoad() {
    try {
      const rf = await rfFetch();
      if (!rf || ctOpen?.mode !== 'use') return;
      if (ctOpen.rf && JSON.stringify(ctOpen.rf) === JSON.stringify(rf)) return;   // ya estaba pintado así
      const had = ctOpen.rf?.list?.length;
      ctOpen.rf = rf;
      if (ctOpen.rx) { rxDraw(document.activeElement?.id); return; }
      if (had) {   // solo cambian las opciones de la lista: el formulario no se mueve
        const opts = document.createElement('select');
        opts.innerHTML = rfOptions(artistsOf(ctOpen.tpl)).map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
        for (const x of $$('.u-from')) { const v = x.value; x.replaceChildren(x.options[0], ...opts.cloneNode(true).options); x.value = v; if (x.selectedIndex < 0) x.value = ''; }
        return;
      }
      const keep = ctFormValues();
      render(); ctFormRestore(keep);
    } catch { /* sin acceso a formularios: se rellena a mano */ }
  }
  const ctFormValues = () => { const f = $('#ct-use'); return f ? [...f.elements].filter(x => x.name).map(x => [x.name, x.value]) : []; };
  const ctFormRestore = vals => { const f = $('#ct-use'); if (f) for (const [n, v] of vals) if (f.elements[n] && n !== 'from') f.elements[n].value = v; ctSync(); };
  // «Artist» y el título del contrato se escriben solos con los nombres y el track (el título, mientras no lo cambies a mano)
  function ctSync(force) {
    const f = $('#ct-use'), T = ctOpen?.tpl?.title;
    if (!f?.elements.release_artist) return;
    const names = Array.from({ length: artistsOf(ctOpen.tpl) }, (_, i) => (f.elements['cn' + i]?.value || '').trim()).filter(Boolean).join(' & '), track = f.elements.release_name.value.trim();
    f.elements.release_artist.value = names;
    const auto = !names ? `${T} — ` : !track ? `${T} — ${names} — ` : `${T} — ${names} — ${track}`, el = f.elements.title;
    if ((force && names && track) || el.value === (ctOpen.autoTitle ?? `${T} — `)) { el.value = auto; ctOpen.autoTitle = auto; }
  }
  document.addEventListener('input', e => { if (e.target.closest?.('#ct-use') && /^(cn\d|release_name)$/.test(e.target.name)) ctSync(); });
  // la respuesta del Release Form de un artista → sus datos (bloque «Artist k») y los del release si faltan
  function rfFill(k, id, quiet = false) {
    const r = ctOpen.rf?.list.find(x => String(x.id) === String(id)), f = $('#ct-use');
    if (!r || !f) return;
    const o = rfRead(r), n = artistsOf(ctOpen.tpl), copies = isCopies(ctOpen.tpl);
    // collab (1/2, 2/2…): elijas la respuesta que elijas, cada artista del grupo va a su bloque (1/2 → Artist 1, 2/2 → Artist 2)
    if (!quiet && r.collab?.grp && n > 1) {
      const group = ctOpen.rf.list.filter(x => x.collab?.grp === r.collab.grp && x.collab.pos >= 1 && x.collab.pos <= n)
        .sort((a, b) => a.collab.pos - b.collab.pos).filter((x, i, a) => a.findIndex(y => y.collab.pos === x.collab.pos) === i);
      if (group.length > 1 || r.collab.pos !== k) {
        for (const m of group) { rfFill(m.collab.pos, m.id, true); const sel = f.querySelector(`.u-from[data-k="${m.collab.pos}"]`); if (sel) sel.value = String(m.id); }
        if (r.collab.pos !== k && !group.some(m => m.collab.pos === k)) { const sel = f.querySelector(`.u-from[data-k="${k}"]`); if (sel) sel.value = ''; }
        toast(group.length > 1 ? `Artists ${group.map(m => m.collab.pos).join(' & ')} filled from their Release Forms — check them` : `Artist ${r.collab.pos}: details filled from the Release Form — check them`);
        return;
      }
    }
    const set = (name, v, force) => { const el = f.elements[name]; if (el && v && (force || !el.value.trim() || /—\s*$/.test(el.value))) el.value = v; };
    set('cn' + (k - 1), o.artist, true); set('em' + (k - 1), o.email, true); set('release_name', o.track, k === 1);
    (ctOpen.fields || []).forEach((x, i) => {
      const nm = x.name.toLowerCase(), who = fieldArtist(x.name, n, copies), el = f.elements[fieldInput(i, who, k)];
      if (!el) return;
      if (who === k || who === 'each') {
        const v = /legal/.test(nm) ? o.legal : /e-?mail/.test(nm) ? o.email : /\bage\b/.test(nm) ? o.age : /address/.test(nm) ? o.address
          : /city/.test(nm) ? [o.city, o.country].filter(Boolean).join(', ') : /country/.test(nm) ? o.country : /name/.test(nm) ? o.artist : undefined;
        if (v !== undefined) el.value = needsCaps(x.name) ? titleCase(v || '') : v || '';
      }
    });
    ctSync(true);
    if (!quiet) toast(`Artist ${k}: details filled from the Release Form — check them`);
  }
  /* ---- Remix Authorization: un documento que firman los artistas originales y el remixer (servidor: worker/remix.js) ----
     El formulario se dibuja desde ctOpen.rx y cada cambio se guarda ahí (se puede redibujar sin perder nada). */
  const isRemixTpl = t => isTpl(t) && /remix/i.test(t.title || '');
  const rxNeeds = c => (c.remix?.rights || []).filter(x => !x.file);
  const rxPct = h => `${+(h / 100).toFixed(2)}%`;
  const rxSum = l => l.reduce((a, b) => a + b, 0);
  const rxEqual = (pool, n) => Array.from({ length: n }, (_, i) => Math.floor(pool / n) + (i < pool % n ? 1 : 0));   // centésimas: siempre suma exacto
  // el reparto que toca: el de la ficha (repartido otra vez si cambia el número de artistas) o 50/25/25
  function rxSplit(rx) {
    const n = rx.originals.length, s = rx.split;
    if (!s) return { label: 5000, originals: rxEqual(2500, n), remixer: 2500 };
    return s.originals.length === n ? s : { ...s, originals: rxEqual(rxSum(s.originals), n) };
  }
  const rxBlank = () => ({ name: '', legal: '', email: '', address: '', city: '', minor: false, guardian: '', guardian_email: '' });
  const rxNew = () => ({ track: '', remix_title: '', original_date: '', date: today(), originals: [rxBlank()], remixer: rxBlank(), all_authors: '', composition: [], third_party: '', master: [], split: null, meta: {} });
  const rxYes = v => v === 'yes' ? true : v === 'no' ? false : null;
  const rxMinor = age => /^\d{1,2}$/.test(String(age || '').trim()) && Number(age) < 18;
  // el remixer se rellena con su Release Form; el track y los artistas originales se escriben a mano
  function rxPeople() {
    const out = [], seen = new Set(), add = (p, extra) => { const k = (p.name + '|' + p.email).toLowerCase(); if (!p.name || seen.has(k)) return; seen.add(k); out.push({ p, extra }); };
    for (const r of ctOpen.rf?.list || []) {
      const o = rfRead(r), f = re => { const x = ctOpen.rf.fields.find(y => re.test(y.label || '') && r.data?.[y.id]); return x ? String(r.data[x.id]).trim() : ''; };
      add({ ...rxBlank(), name: o.artist || '', legal: titleCase(o.legal), email: o.email || '', address: titleCase(o.address), city: titleCase([o.city, o.country].filter(Boolean).join(', ')), minor: rxMinor(o.age) },
        { track: o.track || '', meta: { genre: f(/^genre/i).slice(0, 80), spotify: f(/^spotify artist/i), apple: f(/^apple music artist/i), files: f(/^link to the track files/i) } });
    }
    return out;
  }
  // «Track (REMIXER Remix)» mientras no se escriba otro título a mano
  function rxAutoTitle() {
    const rx = ctOpen.rx, t = rx.track.trim() && rx.remixer.name.trim() ? `${rx.track.trim()} (${rx.remixer.name.trim()} Remix)` : '';
    if (!rx.remix_title || rx.remix_title === rx.auto) { rx.remix_title = t; rx.auto = t; }
  }
  const rxFrom = c => ({ ...rxNew(), ...JSON.parse(JSON.stringify(c.remix)), all_authors: c.remix.all_authors ? 'yes' : 'no', third_party: c.remix.third_party ? 'yes' : 'no',
    composition: c.remix.rights.filter(x => x.side === 'composition').map(x => ({ ...x })), master: c.remix.rights.filter(x => x.side === 'master').map(x => ({ ...x })) });
  function rxForm() {
    const rx = ctOpen.rx, t = ctOpen.tpl, own = isOwnerNow(), n = rx.originals.length, people = ctOpen.people = rxPeople(), sp = rxSplit(rx), idOf = p => 'rx-' + p.replace(/\./g, '-');
    const inp = (path, label, v, o = {}) => `<div class="field"><label for="${idOf(path)}">${label}</label><input id="${idOf(path)}" data-rx="${path}" value="${esc(v)}" maxlength="${o.max || 160}" ${o.type ? `type="${o.type}"` : ''} ${o.ph ? `placeholder="${esc(o.ph)}"` : ''} autocomplete="off"></div>`;
    const sel = (path, label, v, opts) => `<div class="field"><label for="${idOf(path)}">${label}</label><select id="${idOf(path)}" data-rx="${path}" data-redraw="1">${opts.map(([k, x]) => `<option value="${esc(k)}" ${k === v ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></div>`;
    const card = (path, title, p) => cdCard('user', title, path === 'remixer' ? 'Made the remix and signs' : 'Owns the original and signs', cdGrid([
      inp(path + '.name', 'Artist name', p.name, { max: 60 }), inp(path + '.legal', 'Legal name', p.legal, { max: 120 }),
      inp(path + '.email', p.minor ? 'Artist’s email' : 'Email · signing link goes here', p.email, { type: 'email' }), sel(path + '.minor', 'Age', p.minor ? 'yes' : 'no', [['no', '18 or older'], ['yes', 'Under 18: the legal guardian signs']]),
      ...(p.minor ? [inp(path + '.guardian', 'Guardian’s legal name', p.guardian, { max: 120 }), inp(path + '.guardian_email', 'Guardian’s email · signing link goes here', p.guardian_email, { type: 'email' })] : []),
      inp(path + '.address', 'Address & zip code', p.address, { max: 200 }), inp(path + '.city', 'City & country', p.city, { max: 120 })]),
      { from: path === 'remixer' && people.length ? `<div class="cd-from"><label class="sr-only" for="rx-from">Fill the remixer from a Release Form</label><select id="rx-from" class="rx-from"><option value="">Fill from a Release Form…</option>${people.map((x, i) => `<option value="${i}">${esc([x.p.name, x.extra.track].filter(Boolean).join(' – '))}</option>`).join('')}</select></div>` : '' });
    const rightsRows = (k, add) => `${rx[k].map((x, i) => `
          <div class="rx-right">${inp(`${k}.${i}.name`, k === 'composition' ? 'Name' : 'Who owns it', x.name, { max: 120 })}
            ${k === 'composition' ? sel(`${k}.${i}.role`, 'What they are', x.role, [['', 'Choose…'], ['Author', 'Author'], ['Publisher', 'Publisher']]) : inp(`${k}.${i}.role`, 'What the remix uses', x.role, { max: 120, ph: 'e.g. vocal sample from “…”' })}
            <button type="button" class="ic danger" data-rxa="right-del" data-k="${k}" data-i="${i}" aria-label="Remove">✕</button></div>`).join('')}
          <div class="copy-btns"><button type="button" class="btn ghost sm" data-rxa="right-add" data-k="${k}">${add}</button></div>
          <p class="info">Their written permission is attached on the next screen. Without it, the contract can’t be sent to sign.</p>`;
    const share = (path, label, h) => `<div class="field"><label for="rx-${path}">${label}</label><input id="rx-${path}" data-pc="${path}" value="${+(h / 100).toFixed(2)}" inputmode="decimal" maxlength="6" autocomplete="off"></div>`;
    const nameOf = i => rx.originals[i].name || `Original artist ${i + 1}`;
    return `
      <form id="ct-rx" class="editor ct-ed cd-form" novalidate>
        <button type="button" class="back" data-ct="back">← Contracts</button>
        <p class="eyebrow">${ctOpen.replace ? 'Remix authorization' : `New contract · template “${esc(t.title)}”`}</p>
        <h1>${ctOpen.replace ? 'EDIT DETAILS' : 'REMIX DETAILS'}</h1>
        <p class="info lead">One document that the original artists and the remixer sign, each with their own private link.</p>
        ${cdCard('disc', 'Original track', 'The song that was remixed', cdGrid([inp('track', 'Original track', rx.track), inp('original_date', 'Date of the original contract', rx.original_date, { max: 10, ph: 'DD.MM.YYYY' })]))}
        ${cdCard('disc', 'Remix', 'What is being signed', inp('remix_title', 'Remix title', rx.remix_title) + inp('date', 'Date of this authorization', rx.date, { max: 10, ph: 'DD.MM.YYYY' }))}
        ${rx.originals.map((p, i) => card(`originals.${i}`, n > 1 ? `Original artist ${i + 1}` : 'Original artist', p)).join('')}
        <div class="copy-btns">${n < 7 ? '<button type="button" class="btn ghost sm" data-rxa="artist-add">+ Add original artist</button>' : ''}${n > 1 ? '<button type="button" class="btn ghost sm" data-rxa="artist-del">Remove last</button>' : ''}</div>
        ${card('remixer', 'Remixer', rx.remixer)}
        ${cdCard('rights', 'Rights', 'The song (composition) and the recording (master)', `
        ${sel('all_authors', 'Do all the authors and publishers of the song sign this contract?', rx.all_authors, [['', 'Choose…'], ['yes', 'Yes, all of them sign'], ['no', 'No, there are other authors or a publisher']])}
        ${rx.all_authors === 'no' ? rightsRows('composition', '+ Add author or publisher') : ''}
        ${sel('third_party', 'Does the remix use samples or vocals owned by someone else?', rx.third_party, [['', 'Choose…'], ['no', 'No'], ['yes', 'Yes']])}
        ${rx.third_party === 'yes' ? rightsRows('master', '+ Add owner') : ''}`)}
        ${cdCard('split', 'Revenue split', 'What each one earns', `
        ${own ? `${cdGrid([share('label', 'Label %', sp.label), share('pool', n > 1 ? 'Original artists %' : 'Original artist %', rxSum(sp.originals)), share('remixer', 'Remixer %', sp.remixer)], 'cd-g3')}
        ${n > 1 ? cdGrid(sp.originals.map((h, i) => share(`o${i}`, `${esc(nameOf(i))} %`, h)), 'cd-g3') : ''}
        <p class="info" id="rx-total"></p>` : `<p class="info">${esc([`Label ${rxPct(sp.label)}`, ...sp.originals.map((h, i) => `${nameOf(i)} ${rxPct(h)}`), `${rx.remixer.name || 'Remixer'} ${rxPct(sp.remixer)}`].join(' · '))}. Only owners can change it.</p>`}
        <p class="info">The label keeps the first $50 USD of the remix before the split. The contract says so.</p>`)}
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions"><button type="submit" class="btn primary">${ctOpen.replace ? 'Save and remake the contract' : 'Create contract'}</button><button type="button" class="btn ghost" data-ct="back">Cancel</button></div>
      </form>`;
  }
  const rxPut = (o, path, v) => { const k = path.split('.'), last = k.pop(), t = k.reduce((a, x) => a?.[x], o); if (t) t[last] = v; };
  function rxTotal() {
    const el = $('#rx-total'); if (!el || !ctOpen?.rx) return;
    const s = rxSplit(ctOpen.rx), t = s.label + s.remixer + rxSum(s.originals);
    el.textContent = t === 10000 ? 'Total: 100%' : `Total: ${rxPct(t)} — it must be exactly 100%.`;
    el.classList.toggle('rx-bad', t !== 10000);
  }
  const rxDraw = focus => { const y = scrollY; render(); scrollTo(0, y); rxTotal(); if (focus) document.getElementById(focus)?.focus({ preventScroll: true }); };
  document.addEventListener('input', e => {
    const rx = ctOpen?.rx, t = e.target;
    if (!rx || !t.closest?.('#ct-rx')) return;
    if (t.dataset.rx && t.tagName === 'INPUT') {
      rxPut(rx, t.dataset.rx, t.value);
      if (t.dataset.rx === 'track' || t.dataset.rx === 'remixer.name') { rxAutoTitle(); const x = $('#rx-remix_title'); if (x) x.value = rx.remix_title; }
      const o = t.dataset.rx.match(/^originals\.(\d)\.name$/), l = o && $(`label[for="rx-o${o[1]}"]`); if (l) l.textContent = `${t.value || `Original artist ${+o[1] + 1}`} %`;
    } else if (t.dataset.pc && isOwnerNow()) {
      const h = Math.round((parseFloat(t.value.replace(',', '.')) || 0) * 100), s = rx.split = JSON.parse(JSON.stringify(rxSplit(rx))), k = t.dataset.pc, show = (id, v) => { const x = $('#rx-' + id); if (x) x.value = +(v / 100).toFixed(2); };
      if (k === 'pool') { s.originals = rxEqual(h, rx.originals.length); s.originals.forEach((v, i) => show('o' + i, v)); }
      else if (/^o\d$/.test(k)) { s.originals[+k[1]] = h; show('pool', rxSum(s.originals)); }
      else s[k] = h;
      rxTotal();
    }
  });
  document.addEventListener('change', e => {
    const rx = ctOpen?.rx, t = e.target;
    if (!rx || !t.closest?.('#ct-rx')) return;
    if (t.matches('.rx-from')) {
      const x = ctOpen.people[Number(t.value)]; if (!t.value || !x) return;
      rx.remixer = { ...rxBlank(), ...x.p };
      rx.meta = { ...x.extra.meta };
      if (/remix/i.test(x.extra.track) && (!rx.remix_title || rx.remix_title === rx.auto)) { rx.remix_title = x.extra.track; rx.auto = ''; }
      rxAutoTitle();
      rxDraw(); toast(`${x.p.name}: details filled in — check them`);
    } else if (t.dataset.redraw) {
      const k = t.dataset.rx;
      rxPut(rx, k, /\.minor$/.test(k) ? t.value === 'yes' : t.value);
      if (k === 'all_authors' && t.value === 'no' && !rx.composition.length) rx.composition.push({ name: '', role: '' });
      if (k === 'third_party' && t.value === 'yes' && !rx.master.length) rx.master.push({ name: '', role: '' });
      rxDraw(t.id);
    }
  });
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-rxa]'), rx = ctOpen?.rx, c = ctOpen?.contract;
    if (!b || busy || view !== 'contracts') return;
    const a = b.dataset.rxa, k = b.dataset.k;
    if (a === 'artist-add') { rx.originals.push(rxBlank()); rxDraw(`rx-originals-${rx.originals.length - 1}-name`); }
    else if (a === 'artist-del') { rx.originals.pop(); rxDraw(); }
    else if (a === 'right-add') { rx[k].push({ name: '', role: '' }); rxDraw(`rx-${k}-${rx[k].length - 1}-name`); }
    else if (a === 'right-del') { rx[k].splice(Number(b.dataset.i), 1); rxDraw(); }
    else if (a === 'edit') {
      const tpl = ctData?.contracts.find(x => x.id === c.template_id && isRemixTpl(x)) || ctData?.contracts.find(isRemixTpl);
      if (!tpl) { toast('The remix template no longer exists.'); return; }
      if (!rfKnown()) { b.disabled = true; await rfFetch().catch(() => {}); b.disabled = false; if (ctOpen?.contract !== c) return; }
      ctOpen = { mode: 'use', tpl, fields: [], rx: rxFrom(c), rf: rfNow(), replace: c.id }; render(); rxTotal(); scrollTo(0, 0); rfLoad();
    } else if (a === 'permit') { ctOpen.permit = b.dataset.id; $('#rx-file')?.click(); }
    else if (a === 'permit-view') {
      const w = window.open('', '_blank');   // (se abre ya: si no, el iPhone lo bloquea)
      authFetch(`/api/contracts/${encodeURIComponent(c.id)}/permit?right=${encodeURIComponent(b.dataset.id)}`).then(r => r.blob()).then(x => { const u = URL.createObjectURL(x); if (w) w.location = u; else location.href = u; setTimeout(() => URL.revokeObjectURL(u), 60e3); })
        .catch(err => { w?.close(); toast(err.message); });
    }
  });
  document.addEventListener('change', async e => {
    if (e.target.id !== 'rx-file' || busy) return;
    const f = e.target.files?.[0], id = ctOpen?.id, right = ctOpen?.permit;
    if (!f || !right) return;
    const body = await f.arrayBuffer(); e.target.value = '';
    try {
      await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(id)}/meta`, rxMetaRead()));   // lo que se esté escribiendo en la ficha no se pierde
      await ctAction(() => authFetch(`/api/contracts/${encodeURIComponent(id)}/permit?right=${encodeURIComponent(right)}&name=${encodeURIComponent(f.name)}`, { method: 'POST', body }), 'Permission attached');
      ctRefresh();
    } catch { /* aviso ya mostrado */ }
  });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'ct-rx') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy) return;
    const rx = ctOpen.rx, tpl = ctOpen.tpl, rep = ctOpen.replace, btn = $('#ct-rx [type=submit]'), was = btn.textContent;
    $('#ed-error').hidden = true;
    btn.disabled = true; btn.textContent = 'Making the contract…';
    const remix = { track: rx.track, remix_title: rx.remix_title, original_date: rx.original_date, date: rx.date, originals: rx.originals, remixer: rx.remixer,
      all_authors: rxYes(rx.all_authors), third_party: rxYes(rx.third_party), composition: rx.composition, master: rx.master, ...(isOwnerNow() ? { split: rxSplit(rx) } : {}) };
    // al crearlo, los datos de distribución que ya se saben (se completan en la ficha)
    const m = rx.meta, link = v => /^https?:\/\/\S+$/i.test(v || '') ? v : '';
    const first = rep ? {} : { meta: { genre: m.genre || '', files: m.files || '', spotify: link(m.spotify), apple: link(m.apple), writers: [...rx.originals.map(p => p.legal), ...(rx.all_authors === 'no' ? rx.composition.filter(x => x.role === 'Author').map(x => x.name) : [])].filter(Boolean).join(', ') } };
    try {
      const r = await ctAction(() => api('POST', '/api/contracts/make', { template: tpl.id, remix, ...first, ...(rep ? { replace: rep } : {}) }), rep ? 'Contract remade with the new details' : 'Contract created');
      ctTab = 'contracts'; ctData = null; autoPlaceFor = r.ids[0]; openContract(r.ids[0]); loadContracts();
    } catch { btn.disabled = false; btn.textContent = was; }
  }, true);
  /* Ficha del remix: lo legal (va en el contrato), los permisos y lo de distribución (solo aquí) */
  const RX_META = [['genre', 'Genre'], ['language', 'Language'], ['explicit', 'Explicit lyrics'], ['writers', 'Songwriters (legal names)'], ['producers', 'Producers (legal names)'], ['isrc_original', 'ISRC of the original'], ['isrc', 'ISRC of the remix'], ['upc', 'UPC'], ['spotify', 'Remixer’s Spotify profile'], ['apple', 'Remixer’s Apple Music profile'], ['files', 'Link to the files'], ['release_date', 'Planned release date']];
  function rxBlock(c, ed) {
    const r = c.remix, m = r.meta || {}, free = ed && c.status === 'draft';
    const dl = l => `<dl>${l.filter(x => x[1]).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
    const who = (t, p) => `<div class="ct-group"><p class="mini">${esc(t)}</p>${dl([['Name', p.name], ['Legal name', p.legal], ['Email', p.email], ['Address', p.address], ['City', p.city], ['Guardian', p.minor ? `${p.guardian} · ${p.guardian_email}` : '']])}</div>`;
    const list = k => r.rights.filter(x => x.side === k);
    const perm = (k, title, none) => `<div class="rx-perm"><p class="mini">${title}</p>${list(k).length ? list(k).map(x => `
        <div class="rx-row"><span><b>${esc(x.name)}</b> <span class="muted">${esc(x.role)}</span><br><span class="sm-txt ${x.file ? 'muted' : 'rx-bad'}">${x.file ? `Permission attached · ${esc(x.file_name || '')}` : 'Written permission missing'}</span></span>
          <span class="docbox-btns">${x.file ? `<button type="button" class="btn ghost sm" data-rxa="permit-view" data-id="${esc(x.id)}">View</button>` : ''}${free ? `<button type="button" class="btn ${x.file ? 'ghost' : 'primary'} sm" data-rxa="permit" data-id="${esc(x.id)}">${x.file ? 'Replace' : 'Attach permission'}</button>` : ''}</span></div>`).join('') : `<p class="info">${none}</p>`}</div>`;
    const miss = RX_META.slice(0, 5).filter(([k]) => !m[k]).map(x => x[1].replace(/ \(.*/, ''));
    const field = ([k, l]) => `<div class="field"><label for="m-${k}">${l}</label>${k === 'explicit' ? `<select id="m-${k}" data-meta="${k}" ${ed ? '' : 'disabled'}>${[['', 'Choose…'], ['no', 'No'], ['yes', 'Yes']].map(([v, t]) => `<option value="${v}" ${m[k] === v ? 'selected' : ''}>${t}</option>`).join('')}</select>` : `<input id="m-${k}" data-meta="${k}" value="${esc(m[k] || '')}" ${k === 'release_date' ? 'type="date"' : 'maxlength="600"'} ${ed ? '' : 'readonly'} autocomplete="off">`}</div>`;
    return `
      <div class="rx-head"><h2 class="ct-sub">In the contract</h2>${free ? '<button type="button" class="btn ghost sm" data-rxa="edit">Edit details</button>' : ''}</div>
      <div class="ct-data rx-data">
        <div class="ct-group"><p class="mini">Track</p>${dl([['Original', r.track], ['Original contract', r.original_date], ['Remix', r.remix_title], ['Date', r.date]])}</div>
        ${r.originals.map((p, i) => who(r.originals.length > 1 ? `Original artist ${i + 1}` : 'Original artist', p)).join('')}${who('Remixer', r.remixer)}
        <div class="ct-group"><p class="mini">Revenue split</p>${dl([['First $50 USD', 'Label'], ['Label', rxPct(r.split.label)], ...r.originals.map((p, i) => [p.name, rxPct(r.split.originals[i])]), [r.remixer.name, rxPct(r.split.remixer)]])}</div>
      </div>
      <div class="docbox">${perm('composition', 'Song rights (composition)', 'All its authors and publishers sign this contract.')}${perm('master', 'Recording rights (master)', 'The remix uses nothing owned by someone else.')}</div>
      ${free ? '<input type="file" id="rx-file" class="sr-only" accept="application/pdf,image/png,image/jpeg" aria-label="Permission file" tabindex="-1">' : ''}
      <h2 class="ct-sub">For distribution and the team <span class="rx-note">not in the contract</span></h2>
      ${miss.length ? `<p class="info">Still missing to distribute it: ${esc(miss.join(', '))}.</p>` : ''}
      <div class="ct-fields">${RX_META.map(field).join('')}</div>`;
  }
  const rxMetaRead = () => Object.fromEntries($$('[data-meta]').map(x => [x.dataset.meta, x.value.trim()]));
  const ctPdfFail = (c, ed) => `<p class="login-error" role="alert">The PDF could not be made (${esc(c.pdf_state.replace(/^error:\s*/, ''))}).${ed && c.doc_url ? ' <button type="button" class="btn ghost sm" data-ct="doc-pdf">Try again</button>' : ''}</p>`;
  function ctDetail() {
    const c = ctOpen.contract;
    if (!c) return '<p class="info">Loading…</p>';
    return isTpl(c) ? ctTplDetail(c) : ctCard(c);
  }
  function ctTplDetail(c) {
    const ed = ctCanEdit(), own = ed && isOwnerNow();
    return `
      <form id="ct-ed" class="editor ct-ed" novalidate>
        <button type="button" class="back" data-ct="back">← Templates</button>
        <div class="head"><div><p class="eyebrow">Template</p><h1>${esc(ctShow(c))}</h1></div>${ed && c.pdf && c.doc_url ? '<button type="button" class="btn primary" data-ct="use">Create contract from this template</button>' : ''}</div>
        ${own ? `<div class="row2 wide"><div class="field"><label for="c-title">Template name</label><input id="c-title" name="title" value="${esc(c.title)}" maxlength="160" autocomplete="off"></div></div>` : ''}
        ${docBlock(c, ed)}
        ${c.pdf ? '<div class="pdf-viewer" id="pdf-viewer"><p class="info">Loading PDF…</p></div>' : c.pdf_state === 'making' ? '<div class="pdf-viewer" id="pdf-viewer"><p class="info">Making the PDF… (a few seconds)</p></div>'
          : /^error/.test(c.pdf_state || '') ? ctPdfFail(c, ed)
          : '<p class="ct-step">This template has no PDF yet: paste its Google Doc link and press “Update PDF from Doc”.</p>'}
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions">
          ${own ? '<button type="submit" class="btn primary">Save changes</button>' : ''}
          ${c.pdf ? '<button type="button" class="btn ghost" data-ct="dl-orig">Download PDF</button>' : ''}
          ${ctMoreMenu(c, ed, false, true)}
        </div>
      </form>`;
  }
  /* Ficha de un contrato: los datos a la izquierda (con su propio scroll y los botones siempre a la vista) y el contrato a la derecha */
  const ctCanSend = (c, ed) => ed && c.status !== 'signed' && c.status !== 'void' && c.pdf && (isDraft(c) || c.signers.every(x => x.box)) && !rxNeeds(c).length && c.signers.some(x => !x.emailed_at && !x.signed);
  const ctDl = l => `<dl class="cx-dl">${l.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v) || '—'}</dd>`).join('')}</dl>`;
  function ctCard(c) {
    const ed = ctCanEdit(), signed = c.status === 'signed', g = ctGroups(c), dirty = !!ctOpen.dirty;
    const txt = ed && !c.signers.some(x => x.signed);   // con una firma ya puesta, el texto no se puede cambiar
    const f = (name, label, v, max, on = ed) => on ? `<label class="cx-f"><span>${label}</span><input name="${name}" value="${esc(v)}" maxlength="${max}" autocomplete="off"></label>` : `<div class="cx-f"><span>${label}</span><b>${esc(v) || '—'}</b></div>`;
    return `
      <form id="ct-ed" class="editor cx" novalidate>
        <div class="cx-two">
          <section class="cx-left">
            <header class="cx-hd">
              <div class="head"><button type="button" class="cx-back" data-ct="back" aria-label="Back to Contracts" title="Contracts"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6"/></svg></button><h1${ctShow(c).length > 34 ? ' class="long"' : ''}>${esc(ctShow(c))}</h1>${ctMoreMenu(c, ed, signed, false)}</div>
              ${ctStatus(c, ed)}
            </header>
            <div class="cx-scr">
              ${ctArtists(c, ed && !signed)}
              ${c.remix ? `<div class="cx-sec cx-rx">${rxBlock(c, ed)}</div>` : ''}
              <div class="cx-sec"><h2>Release ${g.note ? `<span>${esc(g.note)}</span>` : ''}</h2>
                <div class="cx-g2">${f('artist', 'Artist', c.artist, 160, ed && !signed)}${f('release_name', 'Track', c.release_name, 160)}</div>
                ${g.rest.length ? ctDl(g.rest) : ''}</div>
              ${isOwnerNow() && c.doc_url ? `<div class="cx-sec"><h2>Contract text</h2><div class="cx-inl"><p>${txt ? 'Only if you need to change the wording.' : 'The Google Doc of this contract.'}</p>
                <button type="button" class="btn ghost sm" data-ct="doc-open">${txt ? 'Edit in Google Docs' : 'Open in Google Docs'}</button>${txt ? '<button type="button" class="btn ghost sm" data-ct="doc-pdf">Update PDF</button>' : ''}</div></div>` : ''}
              ${ctActivity(ctOpen.events, c)}
            </div>
            <p class="ed-error" id="ed-error" role="alert" hidden></p>
            <div class="ed-actions cx-foot">
              ${ed ? `<em class="cx-saved${dirty ? ' is-on' : ''}">${dirty ? 'Unsaved changes' : 'All saved'}</em>` : ''}
              ${ed ? `<button type="submit" class="btn ghost"${dirty ? '' : ' disabled'}>Save changes</button>` : ''}
              ${c.drive_url ? `<a class="btn ghost" href="${esc(c.drive_url)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : signed && ed ? '<button type="button" class="btn ghost" data-ct="drive-one" title="Saves the signed PDF in its release folder in Drive">Save to Drive</button>' : ''}
              ${c.signers.some(x => x.signed) ? `<button type="button" class="btn ${signed ? 'primary' : 'ghost'}" data-ct="dl-signed"${signed ? '' : ' title="With the signatures so far"'}>${signed ? 'Download signed PDF' : 'Download PDF'}</button>` : c.pdf ? '<button type="button" class="btn ghost" data-ct="dl-orig">Download PDF</button>' : ''}
              ${ctCanSend(c, ed) ? sendBtn(c) : ''}
            </div>
          </section>
          <section class="cx-prev">
            <div class="cx-bar"><b>Contract</b>${c.pdf_pages ? `<small>${c.pdf_pages} page${c.pdf_pages === 1 ? '' : 's'}</small>` : ''}<span class="cx-nav" hidden><button type="button" data-ct="spot-prev" aria-label="Previous filled-in section" title="Previous section"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg></button><i aria-live="polite"></i><button type="button" data-ct="spot-next" aria-label="Next filled-in section" title="Next section"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button></span><span class="cx-jump" hidden><button type="button" class="on" data-ct="page-top">Start</button><button type="button" data-ct="page-sign">Signatures</button></span></div>
            <div class="pdf-viewer" id="pdf-viewer">${c.pdf ? '<p class="info">Loading PDF…</p>' : c.pdf_state === 'making' ? '<p class="info">Making the PDF… (a few seconds)</p>' : /^error/.test(c.pdf_state || '') ? ctPdfFail(c, ed) : '<p class="info">This contract has no PDF.</p>'}</div>
          </section>
        </div>
      </form>`;
  }
  // en qué punto está el contrato y qué falta
  function ctStatus(c, ed) {
    const n = c.signers.length, left = c.signers.filter(x => !x.signed), names = l => joinArtists(l.map(x => x.label || 'the artist'));
    const sent = !!c.sent_at || c.signers.some(x => x.emailed_at), signed = c.status === 'signed', draft = isDraft(c), own = isOwnerNow(), needs = rxNeeds(c);
    const noBox = left.filter(x => !x.box), noMail = left.filter(x => !x.email);
    let t, d, b = '', kind = '';
    if (c.status === 'void') { t = 'Cancelled'; d = 'The signing links don’t work. ' + (own ? 'Reactivate it from “More”.' : 'An owner can reactivate it.'); kind = 'off'; }
    else if (signed) {
      kind = 'done'; t = n > 1 ? 'Signed by everyone' : 'Signed';
      d = `${c.done_mail_at ? (n > 1 ? 'Everyone has their copy' : 'The artist has their copy') : 'The signed copy has not been emailed yet'}${c.drive_url ? `${c.done_mail_at ? ' and' : ', but'} it is saved in Drive` : ''}.`;
      if (!c.done_mail_at && ed) b = `<button type="button" class="btn ghost sm" data-ct="finish">${c.finish_error ? 'Try again' : 'Send now'}</button>`;
    } else if (draft) { t = sent ? 'Sent to review' : 'Draft'; d = 'Only to read online: no signing and no download.'; }
    else if (sent) { t = `${n - left.length} of ${n} signed`; d = `Waiting for ${names(left)}.`; }
    else if (!c.pdf) { const mk = c.pdf_state === 'making'; t = mk ? 'Making the PDF…' : 'The PDF is missing'; d = mk ? 'It takes a few seconds.' : 'It can be sent when the contract has its PDF.'; }
    else if (needs.length) { t = 'A permission is missing'; d = `Attach the written permission of ${joinArtists(needs.map(x => x.name))}.`; }
    else if (noMail.length) { t = 'An email is missing'; d = own ? `Add the email of ${names(noMail)} to send it.` : 'An owner has to add the artist’s email before it can be sent.'; }
    else if (noBox.length && ctOpen.placed) { t = 'A signature spot is missing'; d = own ? `Press “Place signature” on ${names(noBox)}.` : 'An owner has to place the signature before it can be sent.'; }
    else { t = 'Ready to send'; d = n > 1 ? 'Each artist gets a private link by email.' : 'The artist gets a private link by email.'; }
    const at = signed ? (c.drive_url ? 4 : 3) : sent ? 2 : 1;
    return `<div class="cx-stat ${kind}"><div><b>${esc(t)}</b><span>${esc(d)}</span>${signed && c.finish_error ? `<span class="cx-bad">${esc(c.finish_error)}</span>` : ''}</div>${b}
      ${draft || c.status === 'void' ? '' : `<ol>${['Details', 'Sent', 'Signed', 'In Drive'].map((x, i) => `<li class="${i < at ? 'on' : ''}">${x}</li>`).join('')}</ol>`}</div>`;
  }
  // los datos del contrato: los de cada artista, los de la label y lo demás
  function ctGroups(c) {
    const artists = {}, rest = []; let date = '', rep = '';
    if (!c.remix) for (const [k, v] of Object.entries(c.vars || {})) {
      const m = k.match(/^artist (\d)\s+/i), key = k.replace(/^artist (\d\s+)?/i, '').replace(/^./, x => x.toUpperCase());
      if (m) (artists[m[1]] ||= []).push([key, v]);
      else if (/^artists clause name$/i.test(k)) continue;   // los nombres juntos: ya se ven en cada artista
      else if (/label|signatory|representative/i.test(k)) rep = /signatory/i.test(k) ? v : rep || v;
      else if (/^date$/i.test(k)) date = v;
      else if (/^track$/i.test(k)) { if (norm1(v) !== norm1(c.release_name)) rest.push(['Track in the contract', v]); }
      else if (/track|date|title|remix/i.test(k)) rest.push([k, v]);
      else (artists[1] ||= []).push([key, v]);
    }
    return { artists, rest, note: [date && `Dated ${date}`, rep && `${rep} for the label`].filter(Boolean).join(' · ') };
  }
  // una tarjeta por artista: sus datos, si ha firmado y su enlace (los botones, solo owners)
  function ctArtists(c, ed) {
    const own = isOwnerNow(), act = ctOpen.placing ?? -1, g = ctGroups(c).artists, draft = isDraft(c), edit = ctOpen.edit ||= new Set();
    const short = { 'Address & zip code': 'Address', 'City & country': 'City' };
    const state = x => x.signed ? ['ok', `Signed ${fmtDay(x.signed_at)}`, `Signed as ${x.name} · ${fmtDate(x.signed_at)}`]
      : x.email_error && !x.emailed_at ? ['bad', 'Email not sent', x.email_error]
      : c.status === 'void' ? ['', 'Not signed', '']
      : x.emailed_at ? [draft ? '' : 'wait', draft ? `Sent ${fmtDay(x.emailed_at)}` : 'Waiting', `Emailed · ${fmtDate(x.emailed_at)}`] : ['', 'Not sent yet', ''];
    const card = i => {
      const x = c.signers[i];
      const rows = (g[i + 1] || []).filter(([k, v]) => !x || !(/^name$/i.test(k) && norm1(v) === norm1(x.label) || /^email$/i.test(k) && norm1(v) === norm1(x.email)))
        .map(([k, v]) => [x && /^(name|email)$/i.test(k) ? `${k} in contract` : short[k] || k, v]);
      if (!x) return rows.length ? `<div class="cx-art"><div class="cx-who"><i>${i + 1}</i><div><b>Artist ${i + 1}</b></div></div>${ctDl(rows)}</div>` : '';
      const can = ed && own && !x.signed, on = can && edit.has(x.id), s = state(x);
      const btns = [
        can && !draft && (i === act ? '<button type="button" class="btn primary sm" data-ct="sg-cancel">Cancel</button>' : !x.box && ctOpen.placed ? `<button type="button" class="btn ghost sm" data-ct="sg-pick" ${act >= 0 ? 'disabled' : ''}>Place signature</button>` : ''),
        own && x.token && !x.signed && c.status === 'sent' && `<button type="button" class="btn ghost sm" data-ct="sg-copy">Copy link</button>${ed ? `<button type="button" class="btn ghost sm" data-ct="sg-mail">${x.emailed_at ? 'Resend email' : 'Send email'}</button>` : ''}`,
        own && x.signed && x.token && `<a class="btn ghost sm" href="${esc(signerUrl(x))}" target="_blank" rel="noopener">View</a>`].filter(Boolean).join('');
      return `<div class="cx-art${i === act ? ' is-on' : ''}" data-sg="${esc(x.id)}" data-i="${i}">
        <div class="cx-who"><i class="${x.signed ? 'ok' : ''}">${i + 1}</i><div><b>${esc(x.label || `Artist ${i + 1}`)}</b><small${x.email ? '' : ' class="cx-bad"'}>${esc(x.email || 'No email')}</small></div>${can ? `<button type="button" class="cx-lk" data-ct="sg-edit">${on ? 'Done' : 'Edit'}</button>` : ''}</div>
        ${can ? `<div class="cx-in"${on ? '' : ' hidden'}><label class="cx-f"><span>Name</span><input class="sg-label" value="${esc(x.label)}" maxlength="60" placeholder="Artist name" autocomplete="off"></label><label class="cx-f"><span>Email</span><input class="sg-email" type="email" value="${esc(x.email)}" maxlength="160" placeholder="artist@email.com" autocomplete="off"></label></div>` : ''}
        ${rows.length ? ctDl(rows) : ''}
        <div class="cx-ft"><span class="cx-st ${s[0]}"${s[2] ? ` title="${esc(s[2])}"` : ''}>${esc(s[1])}</span>${btns}</div></div>`;
    };
    const n = Math.max(c.signers.length, ...Object.keys(g).map(Number));
    return `<div class="cx-sec cx-arts"><h2>${draft ? 'Sent to' : n > 1 ? 'Artists' : 'Artist'}${act >= 0 ? `<span class="cx-hint">Click on the contract where ${esc(c.signers[act]?.label || 'this person')} signs</span>` : ''}</h2>
      <div>${Array.from({ length: n }, (_, i) => card(i)).join('')}</div></div>`;
  }
  // nombres y emails escritos en las tarjetas
  const ctSigners = () => $$('.cx-art[data-sg]').filter(el => el.querySelector('.sg-label')).map(el => ({ id: el.dataset.sg, label: el.querySelector('.sg-label').value, email: el.querySelector('.sg-email').value }));
  // lo que se esté escribiendo en la ficha, para ponerlo otra vez si hay que redibujarla
  const ctInputs = () => $$('#ct-ed [name], #ct-ed [data-meta]');
  function ctKeep() {
    const top = $('.cx-scr')?.scrollTop || 0;
    if (!ctOpen?.dirty || !$('.cx')) return { top };
    return { top, dirty: true, edit: ctOpen.edit, sg: ctSigners(), v: ctInputs().map(x => [x.name || x.id, x.value]) };
  }
  function ctPut(k) {   // (con el contrato nuevo ya en ctOpen)
    if (k.dirty && ctOpen.contract.status !== 'signed') {
      ctOpen.dirty = true; ctOpen.edit = k.edit;
      for (const s of k.sg) { const x = ctOpen.contract.signers.find(y => y.id === s.id); if (x && !x.signed) { x.label = s.label; x.email = s.email; } }
    }
    render();
    if (ctOpen.dirty) for (const el of ctInputs()) { const v = k.v.find(x => x[0] === (el.name || el.id)); if (v) el.value = v[1]; }
    const s = $('.cx-scr'); if (s) s.scrollTop = k.top;
  }
  function ctDirty(on) {
    if (!ctOpen || !$('.cx')) return;
    ctOpen.dirty = on;
    const em = $('.cx-saved'), b = $('.cx-foot [type=submit]');
    if (em) { em.textContent = on ? 'Unsaved changes' : 'All saved'; em.classList.toggle('is-on', on); }
    if (b) b.disabled = !on;
    const er = $('#ed-error'); if (er) er.hidden = true;
  }
  document.addEventListener('input', e => { if (view === 'contracts' && e.target.closest('.cx')) ctDirty(true); });
  document.addEventListener('click', e => { for (const d of $$('.ct-more[open]')) if (!d.contains(e.target)) d.open = false; });   // «More» se cierra al pulsar fuera
  // guarda la ficha (o el nombre de la plantilla)
  async function ctSave(ok) {
    const f = $('#ct-ed'), c = ctOpen.contract, v = k => f.elements[k]?.value, signers = isTpl(c) ? [] : ctSigners();
    await ctAction(() => api('POST', '/api/contracts', { id: c.id, title: v('title') ?? c.title, artist: v('artist') ?? c.artist, email: signers[0]?.email ?? c.email, signers,
      ...(f.elements.release_name ? { release_name: v('release_name') } : {}) }), c.remix ? '' : ok);
    if (c.remix) await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/meta`, rxMetaRead()), ok);
    ctDirty(false);
  }
  // Contracts → Activity: lo que hacen los artistas en todos los contratos (abrir, leer, firmar, descargar)
  let ctAct = null;
  const evWhat = e => e.replace(/^opened$/, 'Opened').replace(/^read to the end$/, 'Read it to the end').replace(/^signed as (.+)$/, 'Signed as $1')
    .replace(/^downloaded the signed PDF$/, 'Downloaded the signed PDF').replace(/^downloaded the PDF$/, 'Downloaded the PDF').replace(/^code sent$/, 'Asked for a code');
  function ctActivityAll() {
    if (!ctAct) { api('GET', '/api/contracts/activity').then(r => { ctAct = r.events; if (view === 'contracts' && !ctOpen && ctTab === 'activity') render(); }).catch(e => toast(e.message)); return '<p class="info">Loading…</p>'; }
    if (!ctAct.length) return '<ol class="list"><li class="empty">Nothing yet. When an artist opens their link, reads, signs or downloads a contract, it shows here.</li></ol>';
    return `<div class="ct-log ct-log-all"><ol>${ctAct.map(e => `<li><time>${esc(fmtDate(e.at))}</time><b>${esc(e.label || e.email || 'Artist')}</b><span>${esc(evWhat(e.event))} · ${e.title ? `<button type="button" class="link" data-ct="act-open" data-id="${esc(e.contract_id)}">${esc(ctShow(e))}</button>` : '<span class="muted">Deleted contract</span>'}</span></li>`).join('')}</ol></div>`;
  }
  // lo que hace cada artista con su enlace (abrir, leer, firmar, descargar)
  function ctActivity(evs, c) {
    if (!evs) return '';
    // en orden, como pasó: cuándo se envió a cada artista, lo que hizo cada uno con su enlace y cuándo se mandó la copia firmada
    evs = [...evs, ...(c?.signers || []).filter(x => x.emailed_at).map(x => ({ at: x.emailed_at, label: x.label, email: x.email, event: 'link emailed' })),
      ...(c?.done_mail_at ? [{ at: c.done_mail_at, label: 'HORIZON RCRDS', event: 'signed copy emailed' }] : [])].sort((a, b) => a.at - b.at);
    const what = e => e.replace(/^opened$/, 'Opened the contract').replace(/^code sent$/, 'Asked for the access code').replace(/^read to the end$/, 'Read it to the end')
      .replace(/^signed as (.+)$/, 'Signed as $1').replace(/^signed$/, 'Signed').replace(/^downloaded the PDF$/, 'Downloaded the PDF').replace(/^downloaded the signed PDF$/, 'Downloaded the signed PDF')
      .replace(/^link emailed$/, 'Got the link by email').replace(/^signed copy emailed$/, 'Emailed the signed copy to everyone');
    const dev = ua => /iphone|ipad/i.test(ua) ? 'iPhone/iPad' : /android/i.test(ua) ? 'Android' : /windows/i.test(ua) ? 'Windows' : /mac os/i.test(ua) ? 'Mac' : /linux/i.test(ua) ? 'Linux' : '';
    return `<div class="cx-sec ct-log cx-log"><h2>Activity</h2>
      ${evs.length ? `<ol>${evs.map(e => `<li><time>${esc(fmtDate(e.at))}</time><b>${esc(e.label || e.email || 'Artist')}</b><span>${esc(what(e.event))}</span><span class="muted">${esc([dev(e.ua || ''), e.ip].filter(Boolean).join(' · '))}</span></li>`).join('')}</ol>` : '<p class="info">Nothing yet.</p>'}</div>`;
  }
  /* Google Drive: carpeta raíz (donde están las de cada año) → Año → «HRZ#xxx - Nombre» → PDF firmado */
  let ctDrive = null, ctDriveReady = false;
  const ctDriveLoad = async () => { const r = await api('GET', '/api/contracts/settings').catch(() => ({})); ctDrive = r.drive_folder || ''; ctDriveReady = !!r.ready; };
  const driveId = u => (String(u).match(/(?:folders\/|[?&]id=)([\w-]{10,})/) || String(u).match(/^([\w-]{10,})$/) || [])[1] || '';
  function driveBox(ed, pending) {
    if (!isOwnerNow()) return '';   // la carpeta de Drive solo la ven y cambian los owners
    if (ctDrive === null) { ctDriveLoad().then(() => { if (view === 'contracts' && !ctOpen && ctTab === 'signed') render(); }); return ''; }
    return `
      <div class="docbox">
        <div class="docbox-head">
          <b>Google Drive</b>
          <input class="drive-url" value="${ctDrive ? esc(`https://drive.google.com/drive/folders/${ctDrive}`) : ''}" placeholder="Link of the Drive folder that holds the year folders" aria-label="Drive folder link" spellcheck="false">
          <span class="docbox-btns">
            ${ctDrive ? `<a class="btn ghost sm" href="https://drive.google.com/drive/folders/${esc(ctDrive)}?authuser=contacthorizonids@gmail.com" target="_blank" rel="noopener">Open ↗</a>` : ''}
            ${ctDrive && pending.length ? `<button type="button" class="btn primary sm" data-ct="drive-all">Save ${pending.length} to Drive</button>` : ''}
          </span>
        </div>
        <p class="info">${!ctDrive ? 'Paste the link of your contracts folder in Drive. Each signed contract goes to <b>Year → Artist - Track</b> (the folders are created if they don’t exist), with the release number of the Calendar.' : pending.length ? `${pending.length} signed contract${pending.length > 1 ? 's are' : ' is'} not in Drive yet.` : 'All signed contracts are in Drive.'}</p>
      </div>`;
  }
  async function ensureSigned(c, orig) {
    if (c.signed_pdf || !c.signers.length || !c.signers.every(x => x.signed)) return;
    if (!c.signers[0].signature) c = (await api('GET', `/api/contracts/${encodeURIComponent(c.id)}`)).contract;
    const bytes = orig || new Uint8Array(await (await authFetch(`/api/contracts/${encodeURIComponent(c.id)}/pdf`)).arrayBuffer());
    const out = await HZPDF.signed(bytes, { title: ctName(c), hash: c.pdf_hash,
      signers: c.signers.map(x => ({ label: x.label, box: x.box, signed: { name: x.name, email: x.signer_email, at: x.signed_at, ip: x.ip, ua: x.ua, signature: x.signature, hash: c.pdf_hash } })) });
    await authFetch(`/api/contracts/${encodeURIComponent(c.id)}/signed`, { method: 'POST', body: out });
    c.signed_pdf = true;
  }
  // en cuanto firman todos, el contrato se guarda solo en Drive (con el panel abierto por alguien que puede editar contratos)
  const AUTO_DRIVE_FROM = Date.parse('2026-11-15T20:00:00Z');   // los firmados antes se guardan a mano
  let autoDriving = false;
  const autoDriveFailed = new Set(), autoDriveWait = new Map();   // sin fecha en el calendario: se vuelve a mirar cada 2 min
  let ctDriveTried = 0;
  async function autoDrive() {
    if (autoDriving || !ctData || !ctCanEdit() || preview) return;
    const todo = ctData.contracts.filter(c => !isTpl(c) && !isDraft(c) && c.status === 'signed' && !c.drive_url && (c.signed_at || 0) >= AUTO_DRIVE_FROM && !autoDriveFailed.has(c.id) && !((autoDriveWait.get(c.id) || 0) > Date.now()));
    if (!todo.length) return;
    autoDriving = true;
    try {
      if (ctDrive === null || (!ctDriveReady && Date.now() - ctDriveTried > 300e3)) { ctDriveTried = Date.now(); await ctDriveLoad(); }
      if (!ctDriveReady) return;
      for (const c of todo) {
        try {
          await ensureSigned(c);
          const r = await api('POST', `/api/contracts/${encodeURIComponent(c.id)}/drive-save`, { auto: true });
          if (r.waiting) { autoDriveWait.set(c.id, Date.now() + 120e3); continue; }   // aún sin fecha en el calendario
          c.drive_url = r.drive_url;
          if (!r.already) toast(`Saved in Drive: ${ctShow(c)}`);
          if (view === 'contracts' && (!ctOpen || ctOpen.id === c.id)) { if (ctOpen) ctRefresh(); else render(); }
        } catch (e) { if (e.status === 409) autoDriveWait.set(c.id, Date.now() + 30e3); else autoDriveFailed.add(c.id); console.warn('Drive', c.id, e.message); }
      }
    } finally { autoDriving = false; }
  }
  // guardar en Drive: lo hace el servidor con la cuenta de Horizon (antes se asegura el PDF firmado oficial)
  async function saveToDrive(list) {
    if (ctDrive === null) await ctDriveLoad();
    if (!ctDriveReady) { toast(isOwnerNow() ? 'Paste the Drive folder link first (Contracts → Signed).' : 'The Drive folder is not set yet. An owner sets it.'); return; }
    busy = true;
    try {
      let ok = 0;
      for (const c of list) {
        if (c.signers.length && c.signers.every(x => x.signed)) await ensureSigned(c);
        const r = await api('POST', `/api/contracts/${encodeURIComponent(c.id)}/drive-save`);
        c.drive_url = r.drive_url; ok++;
      }
      toast(ok === 1 ? 'Saved in Drive' : `${ok} contracts saved in Drive`);
    } catch (e) { toast(e.message); }
    finally { busy = false; }
  }
  /* Google Doc dentro del panel (editor de Google tal cual); si el navegador no lo deja, «Open in a new window» */
  function docEditor(c) {
    $('#doc-ov')?.remove();
    const ed = ctCanEdit() && c.status !== 'signed' && !c.signers.some(x => x.signed);
    document.body.insertAdjacentHTML('beforeend', `
      <div class="doc-ov" id="doc-ov" role="dialog" aria-modal="true" aria-label="Google Doc">
        <div class="doc-ov-bar">
          <b>${esc(ctShow(c))}</b>
          <span class="docbox-btns">
            <a class="btn ghost sm" href="${esc(docEditUrl(c.doc_url))}" target="_blank" rel="noopener">Open in a new window ↗</a>
            ${ed ? '<button type="button" class="btn primary sm" data-doc="done">Done · update PDF</button>' : ''}
            <button type="button" class="btn ghost sm" data-doc="close">Close</button>
          </span>
        </div>
        <iframe src="${esc(docEditUrl(c.doc_url))}" title="Google Doc" allow="clipboard-read; clipboard-write"></iframe>
      </div>`);
    document.body.style.overflow = 'hidden';
  }
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-doc]');
    if (!b) return;
    $('#doc-ov')?.remove(); document.body.style.overflow = '';
    if (b.dataset.doc === 'done') $('[data-ct="doc-pdf"]')?.click();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#doc-ov')) { $('#doc-ov').remove(); document.body.style.overflow = ''; } });
  // opciones que casi no se usan, explicadas
  function ctMoreMenu(c, ed, signed, tpl) {
    if (!isOwnerNow()) return '';   // solo owners (el servidor también lo exige)
    const items = [];
    if (c.pdf && c.signers.some(x => x.signed)) items.push('<button type="button" class="ct-mi" data-ct="dl-orig"><b>Download PDF without signatures</b><span>The document as it was sent to sign.</span></button>');
    if (!tpl && ed && !signed) items.push(`<button type="button" class="ct-mi" data-ct="${c.status === 'void' ? 'unvoid' : 'void'}"><b>${c.status === 'void' ? 'Reactivate contract' : 'Cancel contract'}</b><span>${c.status === 'void' ? 'The signing links work again.' : 'The signing links stop working. You can reactivate it later.'}</span></button>`);
    if (ed) items.push(`<button type="button" class="ct-mi danger" data-ct="del"><b>Delete ${tpl ? 'template' : 'contract'}</b><span>Deletes it and its PDF for good.</span></button>`);
    return items.length ? `<details class="ct-more"><summary class="btn ghost">More ▾</summary><div class="ct-menu">${items.join('')}</div></details>` : '';
  }
  /* El texto del contrato se edita en su pestaña del Google Doc, dentro del panel; el PDF lo genera Google. */
  const docEditUrl = u => { try { const x = new URL(u); x.searchParams.set('authuser', 'contacthorizonids@gmail.com'); x.pathname = x.pathname.replace(/\/(edit|view|preview)?$/, '/edit'); return x.href; } catch { return ''; } };
  function docBlock(c, ed) {
    if (!isOwnerNow()) return '';
    return `
      <div class="docbox">
        <div class="docbox-head">
          <b>Google Doc</b>
          ${ed ? `<input class="doc-url" value="${esc(c.doc_url)}" placeholder="Google Doc tab link (docs.google.com/document/d/…?tab=…)" aria-label="Google Doc tab link" spellcheck="false">` : '<span></span>'}
          <span class="docbox-btns">
            ${c.doc_url ? '<button type="button" class="btn ghost sm" data-ct="doc-open">Edit in Google Docs</button>' : ''}
            ${ed && c.doc_url ? '<button type="button" class="btn primary sm" data-ct="doc-pdf">Update PDF from Doc</button>' : ''}
          </span>
        </div>
      </div>`;
  }

  /* Datos de una plantilla: se reconocen solos en el texto (XXXXXXXX, ____, o lo que ya ponga) y cada contrato los cambia */
  const DATA_NAMES = { 'artist name': 'Artist name', 'legal name': 'Legal name', 'e-mail address': 'Email', 'age': 'Age', 'street address, zip code': 'Address & zip code', 'city, country': 'City & country' };
  const BLANK_RULES = [
    [/(\{\{\s*([^{}]{1,60}?)\s*\}\})/gd, m => [[1, m[2].replace(/\s+/g, ' ').trim()]]],
    [/represented herein by\s+(.+?),\s*and hereinafter referred to as the\s*[“"]Label/gd, () => [[1, 'Label representative']]],
    [/(?:^|\n|\.\s)\s*(?:\d+\.\d+\.\s*)?([^\n:.]+?),\s*also known as\s+(.+?),\s*and hereinafter referred to as the\s*[“"]Artists?[”"]/gd, () => [[1, 'Artist name'], [2, 'Legal name']]],
    [/Artist (\d):\s*(.+?)\s+also known as\s+(.+?)\.(?=\s|$)/gd, m => [[2, `Artist ${m[1]} name`], [3, `Artist ${m[1]} legal name`]]],
    [/musical work titled\s*["“]\s*(.+?)\s*["”]\s*recorded/gd, () => [[1, 'Track']]],
    [/sound recording titled\s*["“](.+?)["”]/gd, () => [[1, 'Track']]],
    [/AUTHORIZATION\s*[–-]\s*["“](.+?)["”]/gd, () => [[1, 'Header title']]],
    [/Title:\s*["“](.+?)["”]/gd, () => [[1, 'Remix title']]],
    [/Remixer:\s*["“](.+?)["”]/gd, () => [[1, 'Remixer']]],
    [/(?:^|\n|\s)Artist:\s*(.+?)(?=\s*(?:\n|This Authorization))/gd, () => [[1, 'Artist name']]],
    [/entered into on\s+(\d\d\.\d\d\.\d{4}|XX\.XX\.XXXX)/gd, () => [[1, 'Date']]],
    [/entered into by the parties on\s+(\d\d\.\d\d\.\d{4}|XX\.XX\.XXXX)/gd, () => [[1, 'Original agreement date']]],
    [/EFFECTIVE DATE\s+(\d\d\.\d\d\.\d{4}|XX\.XX\.XXXX)/gd, () => [[1, 'Date']]],
    [/Signed By HORIZON RCRDS\s*\((.+?)\)/gd, () => [[1, 'Label signatory']]],
    [/(Artist (\d) Name|Artist Name|Legal Name|E-Mail Address|Age|Street Address, Zip Code|City, Country):\s*(_{6,})/gd, (m, ctx) => {
      if (m[2]) { ctx.who = `Artist ${m[2]} `; return [[3, `Artist ${m[2]} name`]]; }
      const n = DATA_NAMES[m[1].toLowerCase()];
      return [[3, ctx.who ? ctx.who + n.toLowerCase().replace(/^email$/, 'email') : n]];
    }],
  ];
  const isBlank = v => /^(X{3,}|XX\.XX\.XXXX|_+)$/.test(v.trim());
  function findBlanks(text) {
    const out = [], ctx = {};
    for (const [re, fn] of BLANK_RULES) for (const m of text.matchAll(re)) for (const [g, name] of fn(m, ctx)) {
      const [start, end] = m.indices[g] || [];
      if (start == null || end <= start || !name || out.some(b => start < b.end && end > b.start)) continue;
      out.push({ name, start, end, value: m[g] });
    }
    return out.sort((a, b) => a.start - b.start);
  }
  // los datos de una plantilla, leídos de su PDF (nombre + lo que pone ahora, si no es un hueco)
  async function pdfFields(bytes) {
    const pdf = await HZPDF.load(bytes);
    let txt = '';
    for (let i = 1; i <= pdf.numPages; i++) txt += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str + (x.hasEOL ? ' ' : '')).join('') + ' ';
    const map = new Map();
    for (const b of findBlanks(txt.replace(/[ \t]+/g, ' '))) {
      const v = b.value.replace(/\s+/g, ' ').trim();
      if (!map.has(b.name)) map.set(b.name, { name: b.name, current: '' });
      if (!map.get(b.name).current && !isBlank(v) && !/^\{\{/.test(v)) map.get(b.name).current = v;
    }
    return [...map.values()];
  }
  // los datos de cada plantilla se leen de su PDF una sola vez: quedan guardados hasta que cambie el PDF (o la forma de leerlo)
  const tplBusy = {};
  const tplSig = () => { let h = 5381; for (const ch of BLANK_RULES.map(([re, fn]) => re.source + fn).join('') + pdfFields + findBlanks) h = (h * 33 + ch.charCodeAt(0)) >>> 0; return h.toString(36); };
  function tplKnown(t) { try { const x = JSON.parse(localStorage.getItem('hz_tpl_' + t.id)); return t.pdf_hash && x?.hash === t.pdf_hash && x.sig === tplSig() ? x.fields : null; } catch { return null; } }
  function tplRead(t, bytes) {
    const known = tplKnown(t), key = t.id + t.pdf_hash;
    if (known) return Promise.resolve(known);
    return tplBusy[key] ||= (async () => {
      const fields = await pdfFields(bytes || new Uint8Array(await (await authFetch(`/api/contracts/${encodeURIComponent(t.id)}/pdf`)).arrayBuffer()));
      if (t.pdf_hash) try { localStorage.setItem('hz_tpl_' + t.id, JSON.stringify({ hash: t.pdf_hash, sig: tplSig(), fields: fields.map(f => ({ ...f, current: fieldDefault(f) ? f.current : '' })) })); } catch { /* sin sitio: se lee otra vez */ }
      return fields;
    })().finally(() => { tplBusy[key] = null; });
  }
  // al entrar en Contracts se va preparando todo, para que el formulario salga completo a la primera
  let ctWarmed = '';
  function ctWarmOnce() {
    if (view !== 'contracts' || !ctData || ctWarmed === auth?.token || !can('contracts', 'edit')) return;
    ctWarmed = auth.token;
    setTimeout(() => { if (!rfKnown()) rfFetch().catch(() => {}); ctWarm(); }, 250);
  }
  // «New contract»: por si ha cambiado alguna plantilla; solo se repinta la lista si es distinta
  async function ctFresh() {
    rfFetch().catch(() => {});
    try {
      const d = await api('GET', '/api/contracts'), key = x => JSON.stringify((x?.contracts || []).filter(isTpl)), diff = key(d) !== key(ctData);
      ctData = d;
      if (diff && ctOpen?.mode === 'new') render();
    } catch { /* se queda la lista que había */ }
    ctWarm();
  }
  async function ctWarm() {
    for (const t of ctSort('templates', (ctData?.contracts || []).filter(c => isTpl(c) && c.pdf && c.doc_url && !isRemixTpl(c) && !isDraftTpl(c)))) { try { await tplRead(t); } catch { return; } }
  }
  const docParts = u => { const m = String(u).match(/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})/), t = String(u).match(/[?&#]tab=(t\.[\w]+)/); return m ? { id: m[1], tab: t ? t[1] : '' } : null; };
  function contractsPage() {
    if (!ctData) {
      if (!ctErr) setTimeout(loadContracts, 0);
      return `<div class="head"><div><p class="eyebrow">Signatures</p><h1>CONTRACTS</h1></div></div>${ctErr ? `<p class="login-error" role="alert">${esc(ctErr)}</p>` : '<p class="info">Loading…</p>'}`;
    }
    if (ctOpen?.mode === 'new') return ctPick();
    if (ctOpen?.mode === 'new-tpl') return ctNewTpl();
    if (ctOpen?.mode === 'use') return ctUse();
    if (ctOpen?.mode === 'contract') { if (ctOpen.contract?.pdf) setTimeout(ctPaint, 0); else if (ctOpen.contract?.pdf_state === 'making') ctPdfWait(); return ctDetail(); }
    return ctList();
  }
  // contrato recién creado: Google hace el PDF después (unos segundos); se mira cada 1,5 s hasta que está
  let pdfWait = null;
  function ctPdfWait() {
    if (pdfWait) return;
    const id = ctOpen.id, t0 = Date.now();
    const tick = async () => {
      pdfWait = null;
      const c = ctOpen?.mode === 'contract' && ctOpen.id === id ? ctOpen.contract : null;
      if (!c || c.pdf || c.pdf_state !== 'making' || Date.now() - t0 > 90e3) return;
      const r = await api('GET', `/api/contracts/${encodeURIComponent(id)}`).catch(() => null);
      if (ctOpen?.mode !== 'contract' || ctOpen.id !== id) return;
      if (r && (r.contract.pdf || r.contract.pdf_state !== 'making')) {
        const keep = ctKeep();   // se guarda lo que se esté escribiendo en la ficha
        ctOpen.contract = r.contract; ctOpen.events = r.events || []; ctPut(keep);
      } else pdfWait = setTimeout(tick, 1500);
    };
    pdfWait = setTimeout(tick, 1500);
  }
  // tras dibujar la ficha, se pinta el PDF (pdf.js) con el recuadro de la firma
  async function ctPaint() {
    const c = ctOpen?.contract, box = $('#pdf-viewer');
    if (!c || !box || !c.pdf) return;
    try {
      if (!ctOpen.bytes) ctOpen.bytes = new Uint8Array(await (await authFetch(`/api/contracts/${encodeURIComponent(c.id)}/pdf`)).arrayBuffer());
      const ed = ctCanEdit() && c.status !== 'signed' && !isDraft(c);
      // antes de enseñarlo: un dato largo que en el PDF real pasa a otra línea se arregla primero (se ve ya bien)
      if (ed && !c.signers.some(x => x.signed) && c.doc_url && !isTpl(c) && !fitSeen.has(c.id + ':' + c.pdf_hash)) {
        box.innerHTML = '<p class="info">Making the PDF… (a few seconds)</p>';
        if (await ctFit(c, ctOpen.bytes)) return;
        if (ctOpen?.contract !== c || !box.isConnected) return;
      }
      ctOpen.view = await HZPDF.render(box, ctOpen.bytes, { marks: ctMarks(), maxWidth: 820, onPage: ed && isOwnerNow() ? (page, x, y) => placeBox(page, x, y) : null });
      if (ctCanEdit() && c.status === 'signed' && !c.signed_pdf) ensureSigned(c, ctOpen.bytes).catch(() => { /* se reintenta la próxima vez */ });
      if (ed && !c.signers.some(x => x.signed)) { autoPlaceFor = null; await autoPlace(c).catch(() => { /* se colocan a mano */ }); }
      if (ctOpen?.contract === c) { ctOpen.placed = true; ctSoftUpdate(); ctJump(); ctSpots(); }
    } catch (e) { box.innerHTML = `<p class="login-error">${esc(e.message)}</p>`; }
  }
  /* Datos que en el PDF que hace Google no caben en su línea (p. ej. una dirección larga tras «Street Address, Zip Code:»):
     se miden en el propio PDF (posición y ancho reales) y el servidor les baja la letra en el Doc y rehace el PDF.
     Como mucho 3 veces por contrato y una por cada PDF distinto. */
  const fitSeen = new Set(), fitRounds = {};
  function pageWraps(items, values) {
    const its = items.map(it => ({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width, fs: Math.hypot(it.transform[2], it.transform[3]) })).filter(it => it.s);
    const ink = its.filter(it => it.s.trim() && it.w > 0);
    if (!ink.length) return [];
    const right = Math.max(...ink.map(it => it.x + it.w)), out = [];
    for (const v of values) {
      const norm = v.replace(/\s+/g, '');
      for (let i = 0; i < its.length; i++) {
        const s0 = its[i].s.replace(/\s+/g, '');
        if (!s0 || !norm.startsWith(s0) || s0.length < Math.min(6, norm.length)) continue;
        // tras una etiqueta («…:») en la misma línea
        let k = i - 1; while (k >= 0 && !its[k].s.trim()) k--;
        if (k < 0 || Math.abs(its[k].y - its[i].y) > 1 || !/:\s*$/.test(its[k].s)) continue;
        let acc = '', j = i; const got = [];
        for (; j < its.length && acc.length < norm.length; j++) { const t = its[j].s.replace(/\s+/g, ''); if (!norm.startsWith(acc + t)) break; acc += t; got.push(its[j]); }
        if (acc !== norm) continue;
        const lines = new Set(got.filter(g => g.s.trim()).map(g => Math.round(g.y)));
        if (lines.size < 2) continue;
        // ancho del dato entero: lo que ocupa en cada línea + un espacio por cada salto
        const byLine = {}; for (const g of got.filter(g => g.s.trim())) { const l = byLine[Math.round(g.y)] ||= [Infinity, 0]; l[0] = Math.min(l[0], g.x); l[1] = Math.max(l[1], g.x + g.w); }
        const total = Object.values(byLine).reduce((a, [x0, x1]) => a + x1 - x0, 0) + (lines.size - 1) * got[0].fs * 0.32;
        const room = right - got[0].x;
        out.push({ text: v, factor: Math.floor(room / total * 0.97 * 1000) / 1000 });
        break;
      }
    }
    return out;
  }
  async function ctFit(c, bytes) {
    const key = c.id + ':' + c.pdf_hash;
    if (fitSeen.has(key) || (fitRounds[c.id] || 0) >= 3) return false;
    fitSeen.add(key);
    const values = [...new Set(Object.values(c.vars || {}).map(v => String(v || '').trim()).filter(v => v.length >= 8))];
    if (!values.length) return false;
    const pdf = await HZPDF.load(bytes), fixes = [];
    for (let i = 1; i <= pdf.numPages; i++) for (const f of pageWraps((await (await pdf.getPage(i)).getTextContent()).items, values)) if (!fixes.some(x => x.text === f.text)) fixes.push(f);
    if (!fixes.length) return false;
    fitRounds[c.id] = (fitRounds[c.id] || 0) + 1;
    try {
      const r = await api('POST', `/api/contracts/${encodeURIComponent(c.id)}/fit`, { fixes });
      if (!r.changed) return false;
      if (ctOpen?.mode === 'contract' && ctOpen.id === c.id) { ctOpen.bytes = null; ctOpen.fields = null; autoPlaceFor = c.id; await ctRefresh(); }
      return true;
    } catch (e) { toast(e.message); return false; }
  }
  /* Dónde firma cada artista: encima de la línea «______» que tiene debajo «Signed By Artist» (o «Artist 1», «Artist 2»…) */
  let autoPlaceFor = null;
  async function signSpots(bytes) {
    const pdf = await HZPDF.load(bytes), spots = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i), vp = page.getViewport({ scale: 1 }), W = vp.width, H = vp.height;
      const items = (await page.getTextContent()).items.map(it => ({ s: it.str, x: it.transform[4], y: H - it.transform[5], w: it.width, h: Math.abs(it.transform[3]) || it.height }));
      const lines = items.filter(it => /^[\s_]*_{8,}[\s_]*$/.test(it.s));
      let ink = null;   // la página dibujada, para encontrar la raya de verdad
      for (const lb of items) {
        // solo la etiqueta de la firma («Signed By Artist 1 (Or legal guardian)»), no frases del contrato
        const m = lb.s.trim().match(/^signed by\s+(?:the\s+)?artist\s*(\d)?\s*(?:\(|$)/i);
        if (!m || lb.s.trim().length > 60) continue;
        const mid = lb.x + lb.w / 2;
        // la línea justo encima de la etiqueta (la más cercana que la cubra)
        const ln = lines.filter(l => l.y < lb.y && lb.y - l.y < 40 && l.x - 20 < mid && l.x + l.w + 20 > mid).sort((a, b) => b.y - a.y)[0];
        let cx = ln ? ln.x + ln.w / 2 : mid, lineW = ln ? ln.w : lb.w, bottom = ln ? ln.y - 1 : lb.y - 14;
        // ajuste fino con los píxeles: la raya horizontal más cercana encima de la etiqueta (borde de arriba y centro exactos)
        try {
          ink = ink || await pageInk(page);
          const r = findRule(ink, mid, lb.y - (lb.h || 8), 40);
          if (r) { cx = (r.x0 + r.x1) / 2; lineW = r.x1 - r.x0; bottom = r.top; }
        } catch { /* se queda con la posición del texto */ }
        const w = Math.max(0.3 * W, lineW), h = 0.07 * H;
        const x = Math.min(Math.max(0, cx - w / 2), W - w);
        spots.push({ n: m[1] ? Number(m[1]) : null, box: { page: i - 1, x: x / W, y: Math.max(0, (bottom - h) / H), w: w / W, h: h / H } });
      }
    }
    for (let i = spots.length - 1; i >= 0; i--) if (spots.slice(i + 1).some(o => o.n === spots[i].n)) spots.splice(i, 1);
    // dos firmas en la misma fila (DUO): que los recuadros no se toquen
    for (const a of spots) {
      const cx = a.box.x + a.box.w / 2;
      for (const b of spots) if (b !== a && b.box.page === a.box.page && Math.abs(b.box.y - a.box.y) < 0.03) {
        const d = Math.abs(b.box.x + b.box.w / 2 - cx) - 0.015;
        if (a.box.w > d) { a.box.w = d; a.box.x = cx - d / 2; }
      }
    }
    return spots;
  }
  // página en píxeles (3 por punto) para medir rayas
  async function pageInk(page) {
    const k = 3, vp = page.getViewport({ scale: k }), c = document.createElement('canvas');
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: x, viewport: vp, intent: 'print' }).promise;
    return { k, w: c.width, h: c.height, d: x.getImageData(0, 0, c.width, c.height).data };
  }
  // la raya horizontal (oscura, ≥ 50 pt) más cercana por encima de «above», que pase por «cx»; en puntos
  function findRule(ink, cx, above, maxUp) {
    const { k, w, d } = ink, dark = (x, y) => { const i = (y * w + x) * 4; return d[i] + d[i + 1] + d[i + 2] < 200; };
    const px = Math.round(cx * k);
    for (let y = Math.round(above * k); y > Math.round((above - maxUp) * k) && y > 0; y--) {
      if (!dark(px, y)) continue;
      let x0 = px, x1 = px;
      while (x0 > 0 && (dark(x0 - 1, y) || dark(x0 - 2, y) || dark(x0 - 3, y))) x0--;
      while (x1 < w - 1 && (dark(x1 + 1, y) || dark(x1 + 2, y) || dark(x1 + 3, y))) x1++;
      if ((x1 - x0) / k < 50) continue;   // no es una raya (letra, etc.)
      let top = y; while (top > 0 && dark(px, top - 1)) top--;   // grosor: borde de arriba
      return { x0: x0 / k, x1: (x1 + 1) / k, top: top / k };
    }
    return null;
  }
  async function autoPlace(c) {
    const spots = await signSpots(ctOpen.bytes);
    if (!spots.length) return;
    const free = spots.filter(x => x.n === null), done = [];
    for (const [i, sg] of c.signers.entries()) {
      const sp = spots.find(x => x.n === i + 1) || (i === 0 ? spots.find(x => x.n === 1) : null) || free.shift();
      if (!sp || sg.signed || sg.box?.manual) continue;
      if (!isOwnerNow() && sg.box?.auto && sg.box.auto === (c.pdf_hash || '').slice(0, 12)) continue;   // ya colocada en este PDF
      const b = sp.box, old = sg.box;
      if (old && Math.abs(old.page - b.page) + Math.abs(old.x - b.x) + Math.abs(old.y - b.y) + Math.abs(old.w - b.w) < 0.005) continue;
      await api('POST', `/api/contracts/${encodeURIComponent(c.id)}/box`, { signer: sg.id, box: b });
      sg.box = b; done.push(sg.label || `Artist ${i + 1}`);
    }
    if (!done.length || ctOpen?.contract !== c || isTpl(c)) return;
    ctOpen.placing = null;
    ctSoftUpdate();
  }
  // actualiza las tarjetas, el estado, los botones y los recuadros sin volver a pintar la página
  function ctSoftUpdate() {
    const c = ctOpen?.contract;
    if (!c) return;
    const ed = ctCanEdit() && c.status !== 'signed', arts = $('.cx-arts');
    if (arts) {
      for (const k of ctSigners()) { const x = c.signers.find(y => y.id === k.id); if (x) { x.label = k.label; x.email = k.email; } }
      const at = document.activeElement, id = at?.closest?.('.cx-art')?.dataset.sg, cls = id && ['sg-label', 'sg-email'].find(x => at.classList.contains(x));
      arts.outerHTML = ctArtists(c, ed);
      if (cls) $(`.cx-art[data-sg="${id}"] .${cls}`)?.focus();
      $('.cx-stat').outerHTML = ctStatus(c, ctCanEdit());
      const send = $('.cx-foot [data-ct=send]'), can = ctCanSend(c, ed);
      if (can && !send) $('.cx-foot').insertAdjacentHTML('beforeend', sendBtn(c)); else if (!can && send) send.remove();
    }
    if (ctOpen.view) HZPDF.drawMarks(ctOpen.view.pages, ctMarks());
    $('#pdf-viewer')?.classList.toggle('placing', ctOpen.placing != null);
  }
  // Start / Signatures: salta a esa parte del contrato (solo si no se ve entero)
  function ctJump() {
    const v = $('#pdf-viewer'), j = $('.cx-jump');
    if (!j) return;
    const box = v.querySelector('.pdf-box');
    j.hidden = !box || v.scrollHeight <= v.clientHeight + 4;
    if (j.hidden) return;
    const paint = () => { const b = v.querySelector('.pdf-box'), on = !!b && b.getBoundingClientRect().top < v.getBoundingClientRect().bottom - 20; j.children[0].classList.toggle('on', !on && v.scrollTop < v.clientHeight * .6); j.children[1].classList.toggle('on', on); };
    v.onscroll = paint; paint();
  }
  /* Flechas del contrato: van de una sección rellenada a la siguiente (quién firma, track, datos de los artistas, fecha…)
     y marcan todo lo rellenado en ella. Una sección = datos seguidos en la misma página.
     Se buscan por su etiqueta o su cláusula, no por lo que ponen: así «U» o «25» no se confunden con el resto del texto. */
  const SPOT_LABELS = 'Artist \\d Name|Artist Name|Legal Name|E-Mail Address|Age|Street Address, ?Zip Code|City, Country';
  const SPOT_DATA = new RegExp(`-\\s*(${SPOT_LABELS})\\s*:\\s*(.+?)(?=\\s+(?:-\\s*(?:${SPOT_LABELS})\\s*:|\\d+\\.\\d+\\.\\s+[A-Z]))`, 'gd');
  // el remix lleva otro texto: sus datos van tras estas cláusulas
  const SPOT_REMIX = [
    /[“"]Original Artist[”"]\s*:\s*(.+?)(?=\s+1\.3\.)/gd, /[“"]Remixer[”"]\s*:\s*(.+?)(?=\s+2\.\s+RECORDINGS)/gd,
    /Original Artist dated\s+(\S+)/gd, /official remix is titled\s*[“"](.+?)[”"]/gd,
    /Third-party recordings\.\s*(.+?)(?=\s+5\.\s+[A-Z]{3})/gd, /shall be divided as follows:\s*(.+?)(?=\s+6\.4\.)/gd, /Other rights holders\.\s*(.+?)(?=\s+5\.5\.)/gd,
  ];
  // el texto del PDF y de dónde sale cada letra
  async function pdfText(bytes) {
    const pdf = await HZPDF.load(bytes), at = [];
    let txt = '';
    const add = (ch, from) => { if (/\s/.test(ch)) { if (txt.endsWith(' ')) return; ch = ' '; } txt += ch; at.push(from); };
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i), vp = page.getViewport({ scale: 1 });
      for (const it of (await page.getTextContent()).items) {
        const s = it.str;
        for (let k = 0; k < s.length; k++) add(s[k], { it, k, page: i - 1, vp });
        if (it.hasEOL) add(' ', null);
      }
      add(' ', null);
    }
    return { txt, at };
  }
  // dónde está un dato en la página: un recuadro por línea (un dato largo puede ocupar dos)
  let spotPen = null;
  function spotLines(at, b) {
    if (!spotPen) { spotPen = document.createElement('canvas').getContext('2d'); spotPen.font = '20px Arial'; }
    const wide = t => spotPen.measureText(t).width, lines = [];
    for (let n = b.start; n < b.end; n++) {
      const c = at[n];
      if (!c || !c.it.str.trim()) continue;
      const { it, vp } = c, all = wide(it.str) || 1, [, , tx, ty, x, y] = it.transform, fs = Math.hypot(tx, ty);
      const x0 = x + it.width * wide(it.str.slice(0, c.k)) / all, x1 = x + it.width * wide(it.str.slice(0, c.k + 1)) / all;
      const [l, t, r, d] = vp.convertToViewportRectangle([x0, y + fs * .95, x1, y - fs * .3]);
      const last = lines.at(-1), y0 = Math.min(t, d) / vp.height;
      if (last && last.page === c.page && Math.abs(last.y0 - y0) < .004) { last.x1 = Math.max(last.x1, r / vp.width); last.px1 = Math.max(last.px1, x1); continue; }
      lines.push({ page: c.page, x0: l / vp.width, x1: r / vp.width, y0, y1: Math.max(t, d) / vp.height, px: x0, px1: x1, py: y, fs });
    }
    return lines;
  }
  async function pdfSpots(bytes) {
    const { txt, at } = await pdfText(bytes);
    const found = findBlanks(txt).filter(b => !/^label /i.test(b.name) && !isBlank(b.value));
    for (const m of txt.matchAll(SPOT_DATA)) if (!isBlank(m[2])) found.push({ start: m.indices[2][0], end: m.indices[2][1] });
    for (const re of SPOT_REMIX) for (const m of txt.matchAll(re)) if (!found.some(b => m.indices[1][0] < b.end && m.indices[1][1] > b.start)) found.push({ start: m.indices[1][0], end: m.indices[1][1] });
    const spots = found.sort((a, b) => a.start - b.start).flatMap(b => spotLines(at, b));
    const parts = [];
    for (const l of spots) {
      const p = parts.at(-1), z = p?.at(-1);
      if (z && z.page === l.page && l.y0 - z.y1 < .09) p.push(l); else parts.push([l]);
    }
    return parts;
  }
  // Previews: la plantilla con «Artist», «Track»… en cada dato (las plantillas pueden traer nombres de un contrato anterior). No se guarda
  async function pdfSample(buf, { artists, track, email }) {
    const bytes = new Uint8Array(buf);
    if (!window.PDFLib) await new Promise((ok, no) => { const x = document.createElement('script'); x.src = '/assets/vendor/pdf/pdf-lib.min.js'; x.onload = ok; x.onerror = () => { x.remove(); no(new Error('The contract could not be loaded. Check your connection.')); }; document.head.append(x); });
    const { txt, at } = await pdfText(bytes), L = window.PDFLib, found = findBlanks(txt).filter(b => !/^label |^header/i.test(b.name));
    let who = 0;
    for (const m of txt.matchAll(SPOT_DATA)) {
      const lb = m[1].toLowerCase(), k = lb.match(/^artist (\d) name/); if (k) who = k[1] - 1;
      const [start, end] = m.indices[2]; if (found.some(b => start < b.end && end > b.start)) continue;
      found.push({ name: k ? lb : `artist ${who + 1} ${lb}`, start, end });
    }
    if (!found.length) return buf;
    const val = name => {
      const n = name.toLowerCase(), i = (n.match(/^artist (\d)/)?.[1] || 1) - 1;
      const all = !/^artist \d/.test(n) && artists.length > 1;   // (plantilla de 4+: todos en el mismo sitio)
      return /legal name/.test(n) ? (all ? artists.map((_, k) => `Legal name ${k + 1}`).join(', ') : 'Legal name') : /artist.* name/.test(n) ? (all ? artists.join(', ') : artists[i] || `Artist ${i + 1}`) : /track|title/.test(n) ? track : /mail/.test(n) ? (i ? email.replace('@', i + 1 + '@') : email)
        : /date/.test(n) ? new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : /\bage\b/.test(n) ? 'Age' : /address/.test(n) ? 'Street address, zip code' : /city/.test(n) ? 'City, country' : '';
    };
    const doc = await L.PDFDocument.load(bytes), font = await doc.embedFont(L.StandardFonts.HelveticaBold), pages = doc.getPages();
    const safe = t => [...t].map(c => { try { font.encodeText(c); return c; } catch { return '?'; } }).join('');
    const spots = found.map(b => ({ b, lines: spotLines(at, b), gap: /^_+$/.test(txt.slice(b.start, b.end).replace(/\s/g, '')) }));
    const gapFs = spots.filter(x => x.gap && x.lines[0]).map(x => x.lines[0].fs).sort((a, b) => a - b), mid = gapFs[gapFs.length >> 1];
    // dato en medio de una frase: lo que sigue en esa línea se corre hasta quedar pegado (copiado del PDF original, con su letra)
    const after = (b, l) => {
      let x = 0, end = 0, n = b.end; while (n < at.length && (!at[n] || !at[n].it.str.trim() || !txt[n].trim())) n++;
      const glued = n === b.end;
      for (const c = at[n]; n < at.length; n++) {
        const a = at[n]; if (!a || !txt[n].trim()) continue;
        const [, , , , ax, ay] = a.it.transform; if (a.page !== l.page || Math.abs(ay - l.py) > l.fs * .3) break;
        if (!x) x = c.k && !glued ? spotLines(at, { start: n, end: n + 1 })[0].px : c.k ? l.px1 : ax;
        end = Math.max(end, ax + a.it.width);
      }
      return x && x - l.px1 < l.fs * 1.5 ? { x, end: end + 2, sp: l.fs * (glued ? .05 : .27), low: glued && /[,.]/.test(txt[b.end]) } : null;
    };
    const src = (await L.PDFDocument.load(bytes)).getPages(), moves = [], rows = new Map(), texts = [...new Set(at.filter(a => a && a.it.str.trim()).map(a => a.it))].map(it => ({ it, page: at.find(a => a?.it === it).page }));
    // tapa lo que había: con ese mismo trozo de una página que ahí no tenga texto (así la H del fondo sigue entera); si no hay, en blanco
    const cover = (l, pg, x, y, width, height) => {
      const free = [...src.keys()].slice(1).reverse().find(n => n !== l.page && !texts.some(t => { const [, , , , tx, ty] = t.it.transform, f = t.it.height || 10; return t.page === n && tx < x + width && tx + t.it.width > x && ty - f * .3 < y + height && ty + f > y; }));
      pg.drawRectangle({ x, y, width, height, color: L.rgb(1, 1, 1) });
      if (free) backs.push({ pg, page: free, box: { left: x, right: x + width, bottom: y, top: y + height }, x, y });
    }, backs = [], words = [];
    for (const { b, lines, gap } of spots) lines.forEach((l, i) => {
      const pg = pages[l.page], w = l.px1 - l.px, t = i ? '' : safe(val(b.name)), fs = gap ? mid : l.fs; if (!pg || w <= 0) return;
      const size = gap ? fs * .95 : Math.min(fs * .95, fs * .95 * Math.max(w, fs * 3) / font.widthOfTextAtSize(t || ' ', fs * .95)), k = l.page + ' ' + Math.round(l.py);
      if (!rows.has(k)) rows.set(k, []);
      rows.get(k).push({ l, pg, w, t, gap, size, tw: t ? font.widthOfTextAtSize(t, size) : 0, rest: i === lines.length - 1 ? after(b, l) : null });
    });
    for (const row of rows.values()) {
      row.sort((a, b) => a.l.px - b.l.px);
      let off = 0;
      row.forEach((r, i) => {
        const { l, pg, t, rest } = r, next = row[i + 1], x = l.px + off, h = l.fs * 1.16, y = l.py - l.fs * .24;
        if (rest) cover(l, pg, x - .5, y, rest.end - x + 1, h);
        else cover(l, pg, x - .5, y, l.px1 - x + 1, l.fs * (r.gap ? .3 : 1.16));   // (en un hueco «____» basta con tapar la raya)
        if (t) words.push(() => pg.drawText(t, { x, y: l.py, font, size: r.size, color: L.rgb(0, 0, 0) }));
        if (!rest) { off = 0; return; }
        const end = next ? Math.min(next.l.px - .2, rest.end) : rest.end;
        off = x + r.tw + (r.tw ? rest.sp : 0) - rest.x;
        // (tras una coma o un punto, la parte de arriba no se copia: ahí asoma el final de la letra que se ha quitado)
        const cut = rest.low ? Math.min(end, rest.x + l.fs * .23) : rest.x + .45, move = (a, z, top) => { if (z > a) moves.push({ pg, page: l.page, box: { left: a, right: z, bottom: y, top }, x: a + off, y, blendMode: L.BlendMode.Darken }); };
        if (rest.low) move(rest.x + .3, cut, l.py + l.fs * .25);
        move(cut, end, y + h);
      });
    }
    const put = [...backs, ...moves];
    if (put.length) (await doc.embedPages(put.map(m => src[m.page]), put.map(m => m.box))).forEach((e, i) => { const { pg, x, y, blendMode } = put[i]; pg.drawPage(e, { x, y, ...(blendMode && { blendMode }) }); });
    for (const w of words) w();
    return (await doc.save()).buffer;
  }
  async function ctSpots() {
    const o = ctOpen, spots = await pdfSpots(o.bytes).catch(() => []), v = $('#pdf-viewer'), nav = $('.cx-nav');
    if (ctOpen !== o || !nav || !v) return;
    o.spots = spots; ctSpotClear();
    v.onwheel = v.ontouchmove = v.onpointerdown = () => { o.moved = true; };
    nav.hidden = !spots.length || v.scrollHeight <= v.clientHeight + 4;
  }
  function ctSpot(step) {
    const o = ctOpen, v = $('#pdf-viewer'), list = o?.spots || [], pages = o?.view?.pages || [];
    if (!list.length || !pages.length) return;
    const top = l => { const p = pages[l[0].page].getBoundingClientRect(); return p.top - v.getBoundingClientRect().top + v.scrollTop + p.height * l[0].y0; };
    const seen = y => y >= v.scrollTop && y <= v.scrollTop + v.clientHeight;
    let i = o.spot + step;
    // si se ha movido a mano por el contrato, sigue desde lo que se está viendo (con la rueda, el dedo o la barra)
    if (o.spot < 0 || (o.moved && !seen(top(list[o.spot])))) i = step > 0 ? list.findIndex(l => top(l) >= v.scrollTop) : list.findLastIndex(l => top(l) <= v.scrollTop + v.clientHeight);
    if (step > 0 && i < 0) i = 0;
    i = (i + list.length) % list.length;
    ctSpotClear();
    o.spot = i;
    for (const l of list[i]) {
      const m = document.createElement('div'); m.className = 'pdf-spot';
      m.style.cssText = `left:${l.x0 * 100}%;top:${l.y0 * 100}%;width:${(l.x1 - l.x0) * 100}%;height:${(l.y1 - l.y0) * 100}%`;
      pages[l.page].append(m);
    }
    o.moved = false;
    const l = list[i], h = pages[l[0].page].clientHeight * (l.at(-1).y1 - l[0].y0);
    v.scrollTo({ top: top(l) - Math.max(40, (v.clientHeight - h) / 2), behavior: 'smooth' });   // la sección, centrada
    $('.cx-nav i').textContent = `${i + 1} / ${list.length}`;
  }
  function ctSpotClear() {
    document.querySelectorAll('.pdf-spot').forEach(m => m.remove());
    if (ctOpen) ctOpen.spot = -1;
    const t = $('.cx-nav i'); if (t) t.textContent = `1 / ${ctOpen?.spots?.length || 1}`;
  }
  function ctMarks() {
    const c = ctOpen.contract, act = ctOpen.placing ?? -1;
    return c.signers.map((x, i) => x.signed
      ? { box: x.box, sign: x.signature, label: `Signed electronically by ${x.name}` }
      : { box: x.box, title: x.label || `Artist ${i + 1}`, active: i === act });
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && view === 'contracts' && ctOpen?.placing != null) { ctOpen.placing = null; ctSoftUpdate(); } });
  document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && view === 'contracts' && $('#ct-ed')) { e.preventDefault(); if (!$('.cx') || ctOpen.dirty) $('#ct-ed').requestSubmit(); } });
  async function placeBox(page, x, y) {
    const c = ctOpen.contract, act = ctOpen.placing ?? -1;
    if (act < 0) return;   // solo después de pulsar «Place signature» (un clic suelto en el documento no mueve nada)
    const sg = c.signers[act];
    if (!sg || sg.signed) return;
    const old = sg.box;
    const w = old?.w || (c.signers.length > 2 ? 0.24 : 0.3), h = old?.h || 0.07;
    const b = { page, x: Math.min(Math.max(0, x - w / 2), 1 - w), y: Math.min(Math.max(0, y - h * 0.75), 1 - h), w, h, manual: 1 };   // movida a mano: no se recoloca sola
    sg.box = b;
    HZPDF.drawMarks(ctOpen.view.pages, ctMarks());
    try {
      await api('POST', `/api/contracts/${encodeURIComponent(c.id)}/box`, { signer: sg.id, box: b });
      toast(`Signature placed for ${sg.label || 'the signer'}`);
      ctOpen.placing = null;
      ctSoftUpdate();   // sin redibujar la página ni el PDF (no se pierde la posición)
    } catch (e) { toast(e.message); sg.box = old; HZPDF.drawMarks(ctOpen.view.pages, ctMarks()); }
  }
  async function openContract(id) {
    ctOpen = { mode: 'contract', id, contract: null };
    render();
    try { const r = await api('GET', `/api/contracts/${encodeURIComponent(id)}`); if (ctOpen?.id === id) { ctOpen.contract = r.contract; ctOpen.events = r.events || []; ctMarkSeen(r.contract); render(); } }
    catch (e) { toast(e.message); ctOpen = null; render(); }
  }
  async function ctRefresh() { const keep = ctOpen?.bytes, was = ctKeep(); const id = ctOpen.id; const r = await api('GET', `/api/contracts/${encodeURIComponent(id)}`); ctOpen = { mode: 'contract', id, contract: r.contract, events: r.events || [], bytes: keep, placing: null, fields: keep ? ctOpen.fields : null }; ctMarkSeen(r.contract); ctPut(was); }
  async function ctAction(fn, ok) {
    busy = true;
    try { const r = await fn(); if (ok) toast(ok); return r; }
    catch (e) { if (e.status === 401) { busy = false; logout(e.message); return; } const b = $('#ed-error'); if (b) { b.textContent = e.message; b.hidden = false; b.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } else toast(e.message); throw e; }
    finally { busy = false; }
  }
  document.addEventListener('click', async e => {
    if (view !== 'contracts') return;
    const t = e.target.closest('[data-ct]');
    if (!t || busy) return;
    const a = t.dataset.ct, c = ctOpen?.contract;
    if (a === 'back') { ctOpen = null; render(); loadContracts(); }
    else if (a === 'new') { ctOpen = { mode: 'new' }; render(); ctFresh(); }
    else if (a === 'new-tpl') { ctOpen = { mode: 'new-tpl' }; render(); $('#tp-title')?.focus(); }
    else if (a === 'copy-add' || a === 'copy-del') { const keep = ctFormValues(); ctOpen.copies = Math.max(tplArtists(ctOpen.tpl), Math.min(8, copiesOf() + (a === 'copy-add' ? 1 : -1))); render(); ctFormRestore(keep); }
    else if (a === 'tab-contracts' || a === 'tab-templates' || a === 'tab-signed' || a === 'tab-activity') { ctTab = a.slice(4); if (a === 'tab-activity') ctAct = null; render(); }
    else if (a === 'act-open') openContract(t.dataset.id);
    else if (a === 'spot-next') ctSpot(1);
    else if (a === 'spot-prev') ctSpot(-1);
    else if (a === 'page-top') ctSpotClear(), $('#pdf-viewer').scrollTo({ top: 0, behavior: 'smooth' });
    else if (a === 'page-sign') { ctSpotClear(); const v = $('#pdf-viewer'), b = v.querySelector('.pdf-box'); if (b) v.scrollTo({ top: v.scrollTop + b.getBoundingClientRect().top - v.getBoundingClientRect().top - v.clientHeight * 0.6, behavior: 'smooth' }); }
    else if (a === 'sg-edit') { const id = t.closest('[data-sg]').dataset.sg, on = !ctOpen.edit.has(id); ctOpen.edit[on ? 'add' : 'delete'](id); ctSoftUpdate(); if (on) $(`.cx-art[data-sg="${id}"] .sg-label`)?.focus(); }
    else if (a === 'drive-all') { const list = ctData.contracts.filter(x => !isTpl(x) && x.status === 'signed' && !x.drive_url); await saveToDrive(list); ctData = null; loadContracts(); }
    else if (a === 'drive-one') { await saveToDrive([c]); ctRefresh(); }
    else if (a === 'finish') { try { const r = await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/finish`)); toast(r?.ok ? 'Signed copy emailed' : r?.error || 'The email could not be sent'); ctRefresh(); } catch { /* aviso ya mostrado */ } }
    else if (a === 'sg-mail') {
      const sg = c.signers[Number(t.closest('[data-i]').dataset.i)];
      try { const r = await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/send`, { signer: sg.id })); toast(r?.ok ? `Email sent to ${sg.email}` : r?.error || 'The email could not be sent'); ctRefresh(); } catch { /* aviso ya mostrado */ }
    }
    else if (a === 'use') {
      const id = t.closest('[data-ctid]')?.dataset.ctid || c?.id;
      const tpl = ctData.contracts.find(x => x.id === id) || c;
      const rx = isRemixTpl(tpl), bytes = c?.id === id ? ctOpen.bytes : null;
      let fields = rx || isDraftTpl(tpl) ? [] : (c?.id === id && ctOpen.fields) || tplKnown(tpl);
      const late = !rfKnown();
      if (!fields || late) {   // aún falta algo: se espera en esta pantalla y el formulario sale ya completo
        const at = () => [view, ctTab, ctOpen?.mode, ctOpen?.id].join('|'), was = at(), txt = t.textContent;
        const slow = setTimeout(() => { t.style.minWidth = t.offsetWidth + 'px'; t.textContent = 'Opening…'; }, 150);
        t.disabled = true;
        try { [fields] = await Promise.all([fields || tplRead(tpl, bytes), late && rfFetch().catch(() => null)]); }
        catch (err) { toast(err.message); t.textContent = txt; return; }
        finally { clearTimeout(slow); t.disabled = false; }
        if (at() !== was) return;   // ya se ha ido a otra pantalla
      }
      ctOpen = { mode: 'use', tpl, fields, rf: rfNow() };
      if (rx) ctOpen.rx = rxNew();
      render(); scrollTo(0, 0);
      if (!late) rfLoad();
    }
    else if (a === 'doc-open') docEditor(c);
    else if (a === 'open') openContract(t.closest('[data-ctid]').dataset.ctid);
    else if (a === 'doc-pdf') {
      try {
        const r = await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/from-doc`, {}), 'PDF updated from the Doc');
        ctOpen.bytes = null; ctOpen.fields = null;
        autoPlaceFor = c.id;
        ctRefresh();
      } catch (err) { toast(err.message); }
    }
    else if (a === 'sg-pick') { ctOpen.placing = Number(t.closest('[data-i]').dataset.i); ctSoftUpdate(); $('#pdf-viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
    else if (a === 'sg-cancel') { ctOpen.placing = null; ctSoftUpdate(); }
    else if (a === 'sg-copy') { const sg = c.signers[Number(t.closest('[data-i]').dataset.i)]; try { await navigator.clipboard.writeText(signerUrl(sg)); toast('Link copied'); } catch { toast(signerUrl(sg)); } }
    else if (a === 'send') {
      // guarda antes lo escrito y luego envía a cada firmante su enlace por correo
      const first = ctSigners()[0]?.email || c.signers[0]?.email || 'the artist';
      try {
        if (ctOpen.dirty) await ctSave('');
        if (!await confirmBox(isDraft(c) ? `Send this draft to ${first}? They can only read it online.` : `Send “${ctShow(c)}” to sign? ${c.signers.length > 1 ? 'Each signer gets' : 'The artist gets'} an email with a private link.`, 'Send')) return;
        const r = await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/send`));
        toast(r?.ok ? `Sent: ${r.sent} email${r.sent === 1 ? '' : 's'}` : r?.error || 'The email could not be sent');
        if (r?.ok) { ctOpen = null; ctTab = 'contracts'; ctData = null; render(); loadContracts(); } else ctRefresh();
      } catch { /* aviso ya mostrado */ }
    }
    else if (a === 'void' || a === 'unvoid') {
      if (a === 'void' && !await confirmBox('Cancel this contract? The signing links will stop working (you can reactivate it).', 'Cancel contract')) return;
      try { await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/${a}`), a === 'void' ? 'Contract cancelled' : 'Contract reactivated'); ctRefresh(); } catch { /* aviso ya mostrado */ }
    } else if (a === 'del') {
      if (!await confirmBox(`Delete “${ctShow(c)}”${c.status === 'signed' ? ' (SIGNED)' : ''}? Its PDF is deleted too. This can’t be undone.`, 'Delete')) return;
      try { await ctAction(() => api('DELETE', `/api/contracts/${encodeURIComponent(c.id)}`), 'Contract deleted'); ctOpen = null; ctData = null; render(); } catch { /* aviso ya mostrado */ }
    } else if (a === 'dl-orig') { if (!ctOpen.bytes) { toast('The PDF is still loading. Try again in a moment.'); return; } HZPDF.download(ctOpen.bytes, pdfName(c, ' (not signed)')); }
    else if (a === 'dl-signed') {
      try {
        if (c.signed_pdf) { const r = await authFetch(`/api/contracts/${encodeURIComponent(c.id)}/signed`); HZPDF.download(new Uint8Array(await r.arrayBuffer()), pdfName(c)); return; }
        if (!ctOpen.bytes) ctOpen.bytes = new Uint8Array(await (await authFetch(`/api/contracts/${encodeURIComponent(c.id)}/pdf`)).arrayBuffer());
        const out = await HZPDF.signed(ctOpen.bytes, { title: ctName(c), hash: c.pdf_hash,
          signers: c.signers.map(x => ({ label: x.label, box: x.box, signed: x.signed ? { name: x.name, email: x.signer_email, at: x.signed_at, ip: x.ip, ua: x.ua, signature: x.signature, hash: c.pdf_hash } : null })) });
        HZPDF.download(out, pdfName(c, c.status === 'signed' ? '' : ' (signatures so far)'));
      } catch (err) { toast('Could not create the signed PDF: ' + err.message); }
    }
  });
  document.addEventListener('change', async e => {
    if (view !== 'contracts' || busy) return;
    if (e.target.classList?.contains('u-from')) { if (e.target.value.startsWith('g:')) rfFillGroup(e.target.value.slice(2)); else rfFill(Number(e.target.dataset.k), e.target.value); return; }
    if (e.target.classList?.contains('drive-url')) {
      const v = e.target.value.trim(), id = driveId(v);
      if (v && !id) { toast('Paste the link of a Drive folder (drive.google.com/drive/folders/…).'); return; }
      try { await ctAction(() => api('POST', '/api/contracts/settings', { drive_folder: id }), id ? 'Drive folder saved' : 'Drive folder removed'); ctDrive = id; ctDriveReady = !!id; render(); } catch { /* aviso ya mostrado */ }
      return;
    }
    if (e.target.classList?.contains('doc-url')) {
      const c = ctOpen?.contract;
      try { await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(c.id)}/doc`, { url: e.target.value.trim() }), 'Doc link saved'); c.doc_url = e.target.value.trim(); const el = $('.docbox'); if (el) el.outerHTML = docBlock(c, true); } catch { /* aviso ya mostrado */ }
      return;
    }
  });
  document.addEventListener('submit', async e => {
    const f = e.target;
    if (!['ct-ed', 'ct-tpl', 'ct-use'].includes(f.id)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy) return;
    try {
      const fail = m => { const b = $('#ed-error', f) || $('#ed-error'); b.textContent = m; b.hidden = false; };
      if (f.id === 'ct-tpl') {
        const doc = f.elements.doc.value.trim();
        if (!f.elements.title.value.trim()) return fail('Give the template a name.');
        if (!docParts(doc)) return fail('Paste the Google Doc tab link.');
        const r = await ctAction(() => api('POST', '/api/contracts', { kind: 'template', title: f.elements.title.value }));
        await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(r.id)}/doc`, { url: doc }));
        try { await ctAction(() => api('POST', `/api/contracts/${encodeURIComponent(r.id)}/from-doc`, {}), 'Template created'); } catch { /* aviso ya mostrado */ }
        ctTab = 'templates'; ctData = null; autoPlaceFor = r.id; openContract(r.id); loadContracts();
      } else if (f.id === 'ct-use') {
        const tpl = ctOpen.tpl, fields = ctOpen.fields || [], btn = $('button[type=submit]', f);
        const stage = t => { btn.textContent = t; };   // en qué va
        if (isDraftTpl(tpl)) {
          const em = f.elements.em0.value.trim(), who = f.elements.cn0.value.trim();
          if (!who) return fail('Write the artist name.');
          if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(em)) return fail('Write the email the draft is sent to.');
          btn.disabled = true; stage('Sending…');
          try {
            const r = await ctAction(() => api('POST', '/api/contracts/make', { template: tpl.id, copies: [{ title: 'Contract Draft', artist: who, signers: [{ email: em }] }], send: true }));
            toast(r.ok ? `Draft sent to ${who} (${em})` : r.error || 'The email could not be sent');
            ctTab = 'contracts'; ctData = null; ctOpen = null; render(); loadContracts();
          } catch (err) { if (!$('#ed-error:not([hidden])')) fail(err.message); btn.disabled = false; stage('Send draft'); }
          return;
        }
        const n = artistsOf(tpl), copiesMode = isCopies(tpl);
        const title = f.elements.title.value.trim().replace(/\d+\+(?=\s*artists)/i, n);   // «4+ Artists» → los que son («5 Artists»)
        const people = Array.from({ length: n }, (_, i) => ({ name: (f.elements['cn' + i]?.value || '').trim(), email: (f.elements['em' + i]?.value || '').trim() }));
        const valuesFor = k => {
          const v = {};
          fields.forEach((x, i) => {
            const who = fieldArtist(x.name, n, copiesMode);
            if (who === 'each' && !k) return;
            const a = who === 'each' ? k : who;
            const raw = isTrackField(x.name) && !a ? f.elements.release_name.value.trim() : a && isDupField(x.name) ? (people[a - 1]?.[/mail/i.test(x.name) ? 'email' : 'name'] || '') : (f.elements[fieldInput(i, who, k)]?.value || '').trim();
            v[x.name] = needsCaps(x.name) ? titleCase(raw) : raw;
          });
          return v;
        };
        if (people.some(p => !p.name)) return fail(`Write the name of ${n > 1 ? 'each artist' : 'the artist'}.`);
        if (!f.elements.release_name.value.trim()) { f.elements.release_name.setAttribute('aria-invalid', 'true'); f.elements.release_name.focus(); return fail('Write the track name.'); }
        if (!title || /—\s*$/.test(title)) return fail('Complete the contract title.');
        const noMail = !isOwnerNow() && people.find(p => !p.email);   // el equipo no puede añadirlo después
        if (noMail) return fail(`Write the email of ${noMail.name}.`);
        const bad = people.find(p => p.email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(p.email));
        if (bad) return fail(`The email of ${bad.name} is not valid.`);
        const artist = people.map(p => p.name).join(' & ');
        // todo obligatorio: un dato vacío dejaría en el contrato lo que ponga la plantilla (rayas o datos de otro contrato)
        // (solo los del sello, ya rellenos, se pueden dejar como están)
        $$('#ct-use [aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
        const empty = [];
        fields.forEach((x, i) => {
          if (/^label /i.test(x.name)) return;
          const who = fieldArtist(x.name, n, copiesMode), ks = who === 'each' ? people.map((_, y) => y + 1) : [who];
          for (const k of ks) {
            const a = who === 'each' ? k : who, nm = x.name.replace(/^Artist \d /i, '') + (n > 1 && a ? ` (artist ${a})` : '');
            if (a && isDupField(x.name)) { const mail = /mail/i.test(x.name); if (!people[a - 1]?.[mail ? 'email' : 'name']) empty.push({ name: nm, el: f.elements[(mail ? 'em' : 'cn') + (a - 1)] }); continue; }
            const el = f.elements[fieldInput(i, who, k)];
            if (el && !el.value.trim()) empty.push({ name: nm, el });
          }
        });
        if (empty.length) {
          empty.forEach(x => x.el?.setAttribute('aria-invalid', 'true'));
          empty[0].el?.focus();
          return fail(`Fill in every detail: ${[...new Set(empty.map(x => x.name))].join(', ')}.`);
        }
        const jobs = copiesMode
          ? people.map((p, x) => ({ values: { ...valuesFor(x + 1), 'Artists clause name': people.map(q => q.name).join(', '), 'Artists clause legal': people.map((q, y) => valuesFor(y + 1)['Legal name'] || '').filter(Boolean).join(', ') }, copies: [{ title: `${title} (${p.name})`, artist, signers: [{ label: p.name, email: p.email }] }] }))
          : [{ values: valuesFor(0), copies: [{ title, artist, signers: people.map(p => ({ label: p.name, email: p.email })) }] }];
        btn.disabled = true; stage('Making the contract…');
        try {
          // una copia por artista: o se crean todas o ninguna (si una falla, las ya creadas se quitan: al repetir no hay duplicados)
          const rs = await ctAction(async () => {
            const res = await Promise.allSettled(jobs.map(jb => api('POST', '/api/contracts/make', { template: tpl.id, ...jb, release_name: f.elements.release_name.value })));
            const bad = res.find(x => x.status === 'rejected');
            if (!bad) return res.map(x => x.value);
            for (const x of res) if (x.status === 'fulfilled') for (const id of x.value.ids || []) await api('DELETE', `/api/contracts/${encodeURIComponent(id)}`).catch(() => null);
            throw bad.reason;
          });
          const r = { ids: rs.flatMap(x => x.ids) };
          toast(r.ids.length > 1 ? `${r.ids.length} contracts created, one per artist` : 'Contract created');
          ctTab = 'contracts'; ctData = null;
          if (r.ids.length > 1) { ctOpen = null; render(); loadContracts(); }
          else { autoPlaceFor = r.ids[0]; openContract(r.ids[0]); loadContracts(); }
        } catch (err) { if (!$('#ed-error:not([hidden])')) fail(err.message); btn.disabled = false; stage('Create contract'); }
      } else {
        const c = ctOpen.contract;
        await ctSave($('.cx') ? '' : 'Saved');   // (la ficha ya dice «All saved»)
        // se queda todo como está; solo se ponen al día los datos y el título
        const r = await api('GET', `/api/contracts/${encodeURIComponent(c.id)}`).catch(() => null);
        if (r && ctOpen?.id === c.id) { ctOpen.contract = r.contract; ctOpen.events = r.events || []; const h = $('#ct-ed .head h1'); if (h) { h.textContent = ctShow(r.contract); h.classList.toggle('long', h.textContent.length > 34); } ctSoftUpdate(); }
      }
    } catch { /* aviso ya mostrado */ }
  }, true);

  /* ---------------- Calendar: releases y mixtapes con su fecha ---------------- */
  let calData = null, calErr = '', calLoading = false, calOpen = null;
  // Release emails: estado de los correos a los artistas de cada release (Content / Pre-save / Release day)
  let calMail = null;
  const calMailEdit = new Set(), calMailMod = new Set();   // abiertos (puntitos) · en «Edit»
  // solo los owners (el resto del equipo no ve nada de los correos; tampoco al probar un rol)
  // (quiet: puesta al día por detrás al abrir el panel; si no ha cambiado nada, no se redibuja)
  const loadCalMail = async () => { calMail = calData && !calData.mixOnly ? await api('GET', '/api/calendar/mails').catch(() => null) : null; };
  const calCanEdit = () => !!calData?.canEdit && can('calendar', 'edit');
  const calMixOnly = () => preview ? !!preview.perms?.calendar?.mixtapes : !!calData?.mixOnly;
  async function loadCalendar(quiet) {
    if (calLoading) return;
    calLoading = true;
    const was = quiet ? JSON.stringify([calData, calMail]) : '';
    try { calData = await api('GET', '/api/calendar'); calErr = ''; await loadCalMail(); }
    catch (e) { calErr = e.message; if (e.status === 401) { calLoading = false; logout(e.message); return; } }
    calLoading = false;
    if (quiet && (calOpen || JSON.stringify([calData, calMail]) === was)) return;
    if (view === 'calendar' || view === 'home') render();
  }
  // mientras miras Calendar, cada 30 s se pone al día (fechas que llegan de Discord, cambios de otros); sin parpadeo
  async function checkCalendar() {
    if (!auth || view !== 'calendar' || calOpen || !calData || calLoading || busy || document.hidden) return;
    if (document.activeElement?.matches?.('.cal-pick, input, select, textarea')) return;   // eligiendo una fecha: no se toca
    try {
      const r = await api('GET', '/api/calendar');
      const m = r.mixOnly || !isOwnerNow() ? null : await api('GET', '/api/calendar/mails').catch(() => calMail);
      const key = (x, y) => JSON.stringify([x.items, x.unscheduled, y?.on, y?.items]);
      if (key(r, m) !== key(calData, calMail)) { calData = r; calMail = m; if (view === 'calendar' && !calOpen) render(); }
      else { calData.discord = r.discord; const n = $('.cal-sync'); if (n) n.outerHTML = calSyncNote(); }
    } catch { /* sin aviso */ }
  }
  setInterval(checkCalendar, 30e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkCalendar(); });
  const CAL_KIND = { release: 'Release', mixtape: 'Mixtape', other: 'Other' };
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const calDay = d => { const [y, m, x] = d.split('-'); return `${x}.${m}.${y.slice(2)}`; };
  const calMonth = d => fmtD(new Date(d + 'T12:00:00'), { month: 'long', year: 'numeric' });
  // días que faltan (según la fecha de hoy en este ordenador)
  const calDaysLeft = d => { const t = new Date(); t.setHours(12, 0, 0, 0); return Math.round((new Date(d + 'T12:00:00') - t) / 864e5); };
  const calLeftTxt = n => n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : n > 1 ? `${n} days` : n === -1 ? 'Yesterday' : `${-n} days ago`;
  const calBits = d => { const x = new Date(d + 'T12:00:00'); return { day: x.getDate(), mon: fmtD(x, { month: 'short' }).toUpperCase(), wd: fmtD(x, { weekday: 'short' }).toUpperCase(), yr: x.getFullYear() }; };
  // portada del pre-save (aún sin color en Releases): el color sale de la propia portada, como al subir un release
  document.addEventListener('load', e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.matches('.cal-hero-cov[data-pick]')) return;
    try { img.closest('.cal-hero')?.style.setProperty('--c', pickColor(img)); } catch {}
  }, true);
  function calendarPage() {
    if (!calData) {
      if (!calErr) setTimeout(loadCalendar, 0);
      return `<div class="head"><div><p class="eyebrow">Schedule</p><h1>CALENDAR</h1></div></div>${calErr ? `<p class="login-error" role="alert">${esc(calErr)}</p>` : '<p class="info">Loading…</p>'}`;
    }
    if (calOpen) return calForm();
    const ed = calCanEdit(), today = todayIso(), mixOnly = calMixOnly();
    const items = mixOnly ? calData.items.filter(x => x.kind === 'mixtape') : calData.items;
    const next = items.filter(x => x.date >= today), past = items.filter(x => x.date < today).reverse();
    const row = x => {
      const b = calBits(x.date), n = calDaysLeft(x.date);
      return `
        <li class="row cal${n === 0 ? ' is-today' : n > 0 && n <= 7 ? ' is-soon' : ''}${n < 0 ? ' is-past' : ''}" data-cal="${esc(x.id)}">
          <span class="cal-day"><small>${b.wd}</small><b>${b.day}</b><small>${b.mon}${b.yr !== new Date().getFullYear() ? ' ' + String(b.yr).slice(2) : ''}</small></span>
          <span class="meta"><span class="cal-kicker">${x.cat ? `<span class="cal-cat">${esc(x.cat)}</span>` : ''}${CAL_KIND[x.kind] || x.kind}${x.programmed ? ' · <span class="cal-prog">Programmed</span>' : ''}</span>
            <b>${x.artist ? esc(x.artist) + ' - ' : ''}${esc(x.title)}</b>${x.note ? `<span>${esc(x.note)}</span>` : ''}</span>
          <span class="cal-left-w">${calMailLine(x)}${calMailDots(x)}<span class="cal-left">${n === 0 ? 'TODAY' : calLeftTxt(n)}</span></span>
          <span class="row-btns">${ed ? '<button type="button" class="btn ghost sm" data-cal-act="edit">Edit</button>' : ''}</span>
        </li>`;
    };
    // lo próximo, en grande arriba
    // el próximo de cada tipo… y todos los que salen ese mismo día (dos releases el mismo día salen los dos)
    const nextOf = k => { const f = next.find(x => x.kind === k); return f ? next.filter(x => x.kind === k && x.date === f.date) : []; };
    // el día que sale: portada (la del release en Releases o, si aún no está, la del pre-save del bot) y su color
    const heroCover = x => {
      const t = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      // mixtape: la de Mixtapes con el mismo número (#012) o, si el título no lo lleva, el mismo artista
      if (x.kind === 'mixtape') {
        const num = s => (String(s || '').match(/#\s*0*(\d+)/) || [])[1];
        const k = num(x.title), m = (repo?.mixtapes || []).find(m => k ? num(m.number || m.title) === k : x.artist && t(m.artist) === t(x.artist));
        return m?.image ? { src: assetSrc(m.image), color: /^#[0-9a-f]{6}$/i.test(m.color || '') ? m.color : '' } : {};
      }
      if (x.kind !== 'release') return {};
      const r = (repo?.releases || []).find(r => (x.cat && normCat(catOf(r)) === normCat(x.cat)) || (t(r.title) === t(x.title) && (!x.artist || t(r.artist) === t(x.artist))));
      if (r?.image) return { src: assetSrc(r.image), color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color : '' };
      return x.cover ? { src: x.cover, color: '' } : {};
    };
    const hero = list => { if (!list.length) return ''; const x = list[0], n = calDaysLeft(x.date), b = calBits(x.date), many = list.length > 1;
      const cv = n === 0 && !many ? heroCover(x) : {};
      // varios el mismo día: sus portadas juntas (hasta 3), un poco giradas; al pasar el ratón se abren en abanico
      const covs = n === 0 && many ? list.map(heroCover).filter(c => c.src).slice(0, 3) : [];
      const col = cv.color || covs[0]?.color || '', col2 = covs[1]?.color || '';
      const style = [col && `--c:${col}`, col2 && `--c2:${col2}`].filter(Boolean).join(';');
      const multi = covs.length > 1;
      return `
        <div class="cal-hero${n === 0 ? ' is-today is-live' : ''}${cv.src || covs.length === 1 ? ' has-cover' : ''}${multi ? ` has-covs has-covs-${covs.length}` : ''}${many ? ' is-many' : ''}"${style ? ` style="${esc(style)}"` : ''}>
          ${cv.src ? `<div class="cal-hero-bg" style="background-image:url('${esc(cv.src)}')"></div><span class="cal-vinyl" style="--lbl:url('${esc(cv.src)}')"><i></i></span><img class="cal-hero-cov" src="${esc(cv.src)}" alt=""${cv.color ? '' : ' data-pick'}>` : ''}
          ${covs.length === 1 ? `<div class="cal-hero-bg" style="background-image:url('${esc(covs[0].src)}')"></div><img class="cal-hero-cov" src="${esc(covs[0].src)}" alt=""${col ? '' : ' data-pick'}>` : ''}
          ${multi ? `<div class="cal-hero-bg" style="background-image:${covs.map(c => `url('${esc(c.src)}')`).join(',')}"></div><div class="cal-hero-covs">${covs.map((c, i) => `<img class="cal-hero-cov" src="${esc(c.src)}" alt=""${i === 0 && !col ? ' data-pick' : ''}>`).join('')}</div>` : ''}
          <p class="mini">Next ${x.kind === 'mixtape' ? 'mixtape' : 'release'}${many ? `s · ${list.length} the same day` : ''}${n === 0 ? '<span class="cal-live"><i></i>OUT NOW</span>' : ''}</p>
          <div class="cal-count"><b>${n <= 0 ? 'TODAY' : n}</b>${n > 0 ? `<small>${n === 1 ? 'day' : 'days'}</small>` : ''}</div>
          ${list.map(y => `<p class="cal-hero-t">${y.cat && many ? `<span class="cal-cat">${esc(y.cat)}</span> ` : ''}${y.artist ? esc(y.artist) + ' - ' : ''}${esc(y.title)}</p>`).join('')}
          <p class="cal-hero-s">${x.cat && !many ? `<span class="cal-cat">${esc(x.cat)}</span>` : ''}${b.wd} ${b.day} ${b.mon} ${b.yr}</p>
        </div>`; };
    const months = {};
    for (const x of next) (months[calMonth(x.date)] ||= []).push(x);
    const todo = ed && !mixOnly ? calData.unscheduled : [];
    return `
      <div class="head"><div><p class="eyebrow">Schedule</p><h1>CALENDAR</h1></div>
        <div class="head-btns">${calMail && isOwnerNow() ? `<span class="demos-sw">Release emails <button type="button" class="pub-sw${calMail.on ? ' on' : ''}" data-cal-act="mails-on" aria-pressed="${!!calMail.on}" title="${calMail.on ? 'On: artists get their release emails automatically. Click to turn off.' : 'Off: no emails are sent to artists. Click to turn on.'}"><span class="pub-knob" aria-hidden="true"></span>${calMail.on ? 'On' : 'Off'}</button></span>` : ''}${ed ? '<button type="button" class="btn primary" data-cal-act="new">+ Add date</button>' : ''}</div></div>
      ${calSyncNote()}
      ${nextOf('release').length || nextOf('mixtape').length ? `<div class="cal-heros">${hero(nextOf('release'))}${hero(nextOf('mixtape'))}</div>` : ''}
      ${todo.length ? `<h2 class="ct-group-h">Signed contracts without a date <span>${todo.length}</span></h2>
        <ol class="list">${todo.map(c => `
          <li class="row cal-todo" data-ctid="${esc(c.id)}">
            <span class="meta"><b>${esc(ctShow(c))}</b><span>${esc('Signed ' + fmtDate(c.signed_at))}</span></span>
            <input type="date" class="cal-pick" aria-label="Release date" min="${today}">
            <span class="row-btns"><button type="button" class="btn primary sm" data-cal-act="schedule">Add to calendar</button></span>
          </li>`).join('')}</ol>` : ''}
      ${Object.keys(months).length ? Object.entries(months).map(([m, l]) => `<h2 class="ct-group-h">${esc(m)} <span>${l.length}</span></h2><ol class="list">${l.map(row).join('')}</ol>`).join('') : '<ol class="list"><li class="empty">Nothing scheduled yet.</li></ol>'}
      ${past.length ? `<details class="cal-past"><summary>Past · ${past.length}</summary><ol class="list">${past.map(row).join('')}</ol></details>` : ''}`;
  }
  /* Release emails: una línea por release con el estado de sus 3 correos y a quién van; si no se encuentra su Release Form,
     un desplegable para elegirlo (hasta entonces no se envía nada) */
  const CM_LABEL = { content: 'Content', presave: 'Pre-save', day: 'Release day' };
  function calMailState(k, st) {
    const d = v => esc(calDay(v).slice(0, 5));
    switch (st.s) {
      case 'sent': return ['ok', 'Sent ' + esc(new Date(st.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))];
      case 'sending': case 'due': return ['ok', 'Sending…'];
      case 'retry': return ['warn', 'Retrying'];
      case 'failed': return ['bad', 'Not sent'];
      case 'scheduled': return ['', d(st.on)];
      case 'blocked': return ['bad', 'Needs emails'];
      case 'wait': return ['', k === 'presave' ? 'When the pre-save is posted' : 'When it’s on SoundCloud'];
      case 'skip': return ['dim', 'Less than 14 days'];
      default: return ['dim', '—'];
    }
  }
  const calMailOf = x => {
    if (!calMail?.on || x.kind !== 'release') return null;
    const m = calMail.items.find(i => i.id === x.id);
    // releases que ya salieron: solo si se les envió algo
    return !m || (m.left < 0 && !Object.values(m.kinds).some(k => k.s === 'sent' || k.s === 'failed')) ? null : m;
  };
  /* junto a «Today / 7 days»: un puntito por correo (Content, Pre-save, Release day): verde enviado, rojo no enviado,
     amarillo reintentando, hueco pendiente. Al pasar el ratón, el detalle; al pulsar, a quién van */
  function calMailDots(x) {
    const m = calMailOf(x);
    if (!m) return '';
    const parts = Object.entries(CM_LABEL).map(([k, l]) => { const st = m.kinds[k] || {}, [c, t] = calMailState(k, st); return { k, c: st.s === 'sent' ? 'sent' : c, tip: `${l}: ${t.replace(/&#39;|&rsquo;/g, '’')}${st.error ? ' (' + st.error + ')' : ''}` }; });
    // falta el Release Form de alguien: un «!» rojo delante de los puntitos (siempre, falten los días que falten)
    const own = isOwnerNow(), pick = own ? ' — click to choose it' : '';
    const miss = m.off ? '' : !m.to.length ? 'No Release Form found' + pick : m.missing?.length ? `No Release Form for ${m.missing.join(', ')}` + pick : '';
    const tip = m.off ? 'Emails off for this release' + (own ? ' — click to turn them on' : '') : (miss ? miss + '\n' : '') + parts.map(p => p.tip).join('\n') + (m.to.length ? '\nTo ' + m.to.map(t => t.name || t.email).join(', ') : '');
    // sin el email de algún artista: los puntitos que aún no se han enviado, en rojo · apagados para este release: grises
    return `<button type="button" class="cm-dots${miss ? ' is-missing' : ''}${m.off ? ' is-off' : ''}" data-cal-act="mail-edit" title="${esc(tip)}" aria-label="Release emails: ${esc(tip.replace(/\n/g, ' · '))}">${parts.map(p => `<i class="${p.c === 'sent' ? 'sent' : m.off ? 'off' : miss ? 'bad' : p.c}"></i>`).join('')}</button>`;
  }
  function calMailLine(x) {
    const m = calMailOf(x);
    if (!m) return '';
    /* sale (en el hueco de la fila, junto a los puntitos) si hay que hacer algo (falta un Release Form, ya a 45 días o menos)
       o al pulsar los puntitos. «Edit»: quitar cualquier Release Form (también los encontrados solos) y elegir los buenos */
    const ed = calCanEdit() && isOwnerNow(), mod = ed && calMailMod.has(x.id);
    const open = calMailEdit.has(x.id) || mod || (!m.off && (!m.to.length || m.missing?.length) && ed && m.left <= 45);
    if (!open) return '';
    // apagados solo para este release: una línea y el botón para encenderlos
    // el interruptor (como el de arriba, en pequeño): encender / apagar los correos solo de este release
    const sw = on => isOwnerNow() ? `<button type="button" class="pub-sw cm-sw${on ? ' on' : ''}" data-cal-act="mail-off" aria-pressed="${on}" title="${on ? 'This release gets its emails. Click to turn them off for this release only.' : 'No emails for this release. Click to turn them on.'}"><span class="pub-knob" aria-hidden="true"></span>${on ? 'On' : 'Off'}</button>` : '';
    if (m.off) return `<span class="cal-mail"><span class="cm-row"><span class="cm-to">Emails off for this release</span>${sw(false)}</span></span>`;
    const chips = Object.entries(CM_LABEL).map(([k, l]) => { const [c, t] = calMailState(k, m.kinds[k] || {}); const err = m.kinds[k]?.error; return `<span class="cm-k ${c}"${err ? ` title="${esc(err)}"` : ''}><i>${l}</i>${t}</span>`; }).join('');
    const HOW = { title: 'found automatically', artist: 'their newest Release Form (other title)', picked: 'chosen by hand' };
    // un Release Form con varios emails sale una vez (los emails, al pasar el ratón)
    const forms = [...new Map(m.to.map(t => [t.resp, { ...t, email: m.to.filter(o => o.resp === t.resp).map(o => o.email).join(', ') }])).values()];
    const who = forms.map(t => `<span class="cm-who" title="${esc(t.email)} · Release Form: ${esc(t.name || '')} — ${esc(t.track || '')} (${HOW[t.how] || ''})">${esc(t.name || t.email)}${t.how === 'artist' ? ` <small>(from “${esc(t.track || '')}”)</small>` : ''}${mod ? ` <button type="button" class="cm-x" data-cal-act="mail-rm" data-resp="${t.resp}" aria-label="Remove ${esc(t.name || t.email)}">×</button>` : ''}</span>`).join(mod ? '' : ', ');
    const to = m.to.length ? `<span class="cm-to">To ${who}</span>` : `<span class="cm-to bad">No Release Form${m.picked ? ' chosen' : ' found'}</span>`;
    const miss = m.to.length && m.missing?.length ? `<span class="cm-to bad">Missing ${esc(m.missing.join(', '))}</span>` : '';
    const used = new Set(m.to.map(t => t.resp));
    // el desplegable: al editar, o si falta alguien
    const pick = ed && calMail.forms?.length && (mod || !m.to.length || miss) ? `<select class="cm-pick" data-cal-mail-pick aria-label="Choose the artist’s Release Form"><option value="">${m.to.length ? 'Add a Release Form…' : 'Choose their Release Form…'}</option>${calMail.forms.filter(r => !used.has(r.id)).map(r => `<option value="${r.id}">${esc(r.artist || '—')} — ${esc(r.track || '(no title)')}</option>`).join('')}</select>` : '';
    const btns = !ed ? '' : mod ? `${m.picked ? '<button type="button" class="cm-link" data-cal-act="mail-auto">Back to automatic</button>' : ''}<button type="button" class="cm-link" data-cal-act="mail-done">Done</button>` : '<button type="button" class="cm-link" data-cal-act="mail-mod">Edit</button>' + sw(true);
    return `<span class="cal-mail"><span class="cm-row">${chips}</span><span class="cm-row">${to}${miss}${pick}${btns}</span></span>`;
  }
  async function calMailSave(calId, ids) {
    busy = true;
    // ids null = volver a automático
    try { await api('POST', '/api/calendar/mails', ids ? { cal_id: calId, resp_ids: ids } : { cal_id: calId, auto: true }); await loadCalMail(); render(); }
    catch (e) { toast(e.message); } finally { busy = false; }
  }
  document.addEventListener('change', async e => {
    const sel = e.target.closest?.('[data-cal-mail-pick]');
    if (!sel || view !== 'calendar' || busy || !sel.value) return;
    const id = sel.closest('[data-cal]')?.dataset.cal, m = calMail?.items.find(i => i.id === id);
    if (!m) return;
    // se añade a los que ya tenía (encontrados solos o elegidos), no los sustituye
    const ids = [...new Set(m.to.map(t => t.resp))].concat(Number(sel.value));
    await calMailSave(id, ids);
  });
  function calSyncNote() {
    const d = calData.discord;
    if (!d) return '<p class="info cal-sync">Dates come from the Discord channel #horizon-calendar (checked every 10 minutes).</p>';
    if (d.noAccess) return '<p class="login-error cal-sync">The Discord bot can’t see #horizon-calendar. In Discord, open the channel settings → Permissions → add the bot and allow <b>View Channel</b> and <b>Read Message History</b>.</p>';
    if (d.noText) return '<p class="login-error cal-sync">The Discord bot can’t read the text of #horizon-calendar. In the Discord Developer Portal → your bot → Bot, turn on <b>Message Content Intent</b>.</p>';
    const mins = Math.max(0, Math.round((Date.now() - d.at) / 60000));
    // líneas de #horizon-calendar que no se entienden (sin fecha clara): se enseñan para corregirlas en Discord
    const sk = (d.skipped || []).length ? `<div class="cal-skip" role="alert"><b>Not understood in #horizon-calendar</b> — write them like <code>16.04.27 - Artist - Title</code>:<ul>${d.skipped.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
    return `<p class="info cal-sync">Synced with Discord #horizon-calendar ${mins < 1 ? 'just now' : mins < 60 ? (mins === 1 ? '1 minute ago' : mins + ' minutes ago') : mins < 1440 ? (Math.round(mins / 60) === 1 ? '1 hour ago' : Math.round(mins / 60) + ' hours ago') : (Math.round(mins / 1440) === 1 ? '1 day ago' : Math.round(mins / 1440) + ' days ago')} · edit the dates there and they change here.</p>${sk}`;
  }
  function calForm() {
    const mixOnly = calMixOnly();
    const x = calOpen.item || { date: '', kind: mixOnly ? 'mixtape' : 'release', artist: '', title: '', cat: '', note: '', programmed: 0 };
    return `
      <form id="cal-ed" class="editor ct-ed cal-ed" novalidate>
        <button type="button" class="back" data-cal-act="back">← Calendar</button>
        <h1>${calOpen.item ? 'EDIT DATE' : 'NEW DATE'}</h1>
        <div class="row2 wide"><div class="field"><label for="cl-date">Date</label><input id="cl-date" name="date" type="date" value="${esc(x.date)}"></div>
          <div class="field"><label for="cl-kind">Type</label><select id="cl-kind" name="kind">${Object.entries(mixOnly ? { mixtape: 'Mixtape' } : CAL_KIND).map(([k, v]) => `<option value="${k}"${x.kind === k ? ' selected' : ''}>${v}</option>`).join('')}</select></div></div>
        <div class="row2 wide"><div class="field"><label for="cl-artist">Artist</label><input id="cl-artist" name="artist" maxlength="160" value="${esc(x.artist || '')}" autocomplete="off"></div>
          <div class="field"><label for="cl-title">Title</label><input id="cl-title" name="title" maxlength="160" value="${esc(x.title)}" autocomplete="off"></div></div>
        <div class="row2 wide"><div class="field"><label for="cl-cat">Release number</label><input id="cl-cat" name="cat" maxlength="40" value="${esc(x.cat || '')}" autocomplete="off" placeholder="HRZ#092"></div>
          <div class="field"><label for="cl-note">Note</label><input id="cl-note" name="note" maxlength="500" value="${esc(x.note || '')}" autocomplete="off"></div></div>
        <label class="check"><input type="checkbox" name="programmed"${x.programmed ? ' checked' : ''}> <span>Programmed (already scheduled in the distributor)</span></label>
        <p class="ed-error" id="ed-error" role="alert" hidden></p>
        <div class="ed-actions"><button type="submit" class="btn primary">Save</button><button type="button" class="btn ghost" data-cal-act="back">Cancel</button>${calOpen.item ? '<button type="button" class="btn ghost danger-txt" data-cal-act="del">Delete</button>' : ''}</div>
      </form>`;
  }
  async function calSave(body, ok) {
    busy = true;
    try { await api('POST', '/api/calendar', body); toast(ok); calOpen = null; calData = null; await loadCalendar(); }
    catch (e) { const b = $('#ed-error'); if (b) { b.textContent = e.message; b.hidden = false; } else toast(e.message); }
    finally { busy = false; }
  }
  document.addEventListener('click', async e => {
    if (view !== 'calendar') return;
    const t = e.target.closest('[data-cal-act]');
    if (!t || busy) return;
    const a = t.dataset.calAct, id = t.closest('[data-cal]')?.dataset.cal;
    if (a === 'mails-on') {
      if (!isOwnerNow()) return;
      const on = !calMail.on;
      if (!await confirmBox(on ? 'Turn on the release emails? Artists will get them automatically (2 weeks before, when the pre-save is posted and on release day).' : 'Turn off the release emails? Nothing will be sent to artists until you turn them on again.', on ? 'Turn on' : 'Turn off')) return;
      busy = true;
      try { await api('POST', '/api/calendar/mails', { on }); await loadCalMail(); toast(on ? 'Release emails on' : 'Release emails off'); render(); }
      catch (err) { toast(err.message); } finally { busy = false; }
      return;
    }
    if (a === 'mail-edit') { if (t.matches('.cm-dots') && calMailEdit.has(id)) { calMailEdit.delete(id); calMailMod.delete(id); } else calMailEdit.add(id); render(); return; }
    if (a === 'mail-mod') { calMailMod.add(id); calMailEdit.add(id); render(); return; }
    if (a === 'mail-done') { calMailMod.delete(id); render(); return; }
    if (a === 'mail-auto') { await calMailSave(id, null); return; }
    if (a === 'mail-off') {
      const m = calMail?.items.find(i => i.id === id); if (!m || !isOwnerNow()) return;
      const off = !m.off;
      if (off && !await confirmBox('Turn off the release emails for this release only? Its artists won’t get them until you turn them on again.', 'Turn off')) return;
      busy = true;
      try { await api('POST', '/api/calendar/mails', { cal_id: id, off }); await loadCalMail(); calMailMod.delete(id); toast(off ? 'Emails off for this release' : 'Emails on for this release'); render(); }
      catch (err) { toast(err.message); } finally { busy = false; }
      return;
    }
    if (a === 'mail-rm') {
      const m = calMail?.items.find(i => i.id === id); if (!m) return;
      await calMailSave(id, [...new Set(m.to.map(t => t.resp))].filter(r => r !== Number(t.dataset.resp)));
      return;
    }
    if (a === 'new') { calOpen = { item: null }; render(); $('#cl-date')?.focus(); }
    else if (a === 'edit') { calOpen = { item: calData.items.find(x => x.id === id) }; render(); }
    else if (a === 'back') { calOpen = null; render(); }
    else if (a === 'del') {
      const x = calOpen.item;
      if (!await confirmBox(`Remove “${x.artist ? x.artist + ' - ' : ''}${x.title}” (${calDay(x.date)}) from the calendar?`, 'Remove')) return;
      busy = true;
      try { await api('DELETE', `/api/calendar/${encodeURIComponent(x.id)}`); toast('Removed'); calOpen = null; calData = null; await loadCalendar(); }
      catch (err) { toast(err.message); } finally { busy = false; }
    }
    else if (a === 'schedule') {
      // un contrato firmado → su fecha de salida
      const li = t.closest('[data-ctid]'), c = calData.unscheduled.find(x => x.id === li.dataset.ctid), date = $('.cal-pick', li).value;
      if (!date) { toast('Choose the release date first.'); $('.cal-pick', li).focus(); return; }
      await calSave({ date, kind: 'release', artist: c.artist, title: c.release_name || c.title, contract_id: c.id }, 'Added to the calendar');
    }
  });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'cal-ed') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy) return;
    const f = e.target;
    await calSave({ id: calOpen.item?.id, date: f.elements.date.value, kind: f.elements.kind.value, artist: f.elements.artist.value, title: f.elements.title.value, cat: f.elements.cat.value, note: f.elements.note.value, programmed: f.elements.programmed.checked }, 'Saved');
  }, true);

  /* ---------------- Mail: el Gmail de Horizon (owners + la persona a la que un owner le dé acceso) ----------------
     Como Gmail: carpetas y etiquetas a la izquierda, pestañas Primary/Promotions/Social/Updates, casillas y acciones en lote,
     redactar con formato, firma de Gmail y plantillas. */
  // list = correos ya pedidos (de 25 en 25); off = desde cuál se ven; fit = cuántos caben en la pantalla
  const MAIL0 = () => ({ info: null, box: 'inbox', cat: 'primary', q: '', off: 0, fit: 0, list: null, next: '', err: '', loading: false, more: false, open: null, thread: null, threadErr: '', sel: new Set(), pre: {} });
  const mail = MAIL0();
  // en «Test» se ve Mail si alguien con ese rol tiene acceso, tal cual lo ve esa persona (sin cambiar nada)
  const canMail = () => preview ? !!preview.mail : !!auth?.user?.mail;
  const mq = (sep = '&') => preview ? `${sep}peek=1` : '';
  const mailReset = () => Object.assign(mail, MAIL0());
  const mailTest = () => { if (!preview) return false; toast(`You are testing ${preview.name}: nothing is sent or changed.`); return true; };
  const MAIL_BOXES = [['inbox', 'Inbox'], ['starred', 'Starred'], ['important', 'Important'], ['sent', 'Sent'], ['drafts', 'Drafts'], ['spam', 'Spam'], ['trash', 'Trash'], ['all', 'All mail']];
  const MAIL_CATS = [['primary', 'Primary'], ['promotions', 'Promotions'], ['social', 'Social'], ['updates', 'Updates']];
  // iconos (como en Gmail)
  const MAIL_ICO = {
    inbox: '<path d="M3.5 13.5h4.2l1.6 2.5h5.4l1.6-2.5h4.2"/><path d="M5.2 6.2 3.5 13.5v4.3a1.7 1.7 0 0 0 1.7 1.7h13.6a1.7 1.7 0 0 0 1.7-1.7v-4.3l-1.7-7.3a1.7 1.7 0 0 0-1.7-1.3H6.9a1.7 1.7 0 0 0-1.7 1.3z"/>',
    starred: '<path d="m12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/>',
    important: '<path d="M3.5 6.5h12l5 5.5-5 5.5h-12l4-5.5z"/>',
    sent: '<path d="M20.5 3.5 10 14"/><path d="m20.5 3.5-6.6 17-3.9-7.5-7.5-3.9z"/>',
    drafts: '<path d="M14 3.5H6.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V9z"/><path d="M14 3.5V9h5.5"/><path d="M8.5 13.5h7M8.5 17h4"/>',
    spam: '<path d="M8.3 3.5h7.4l5.3 5.3v7.4l-5.3 5.3H8.3L3 16.2V8.8z"/><path d="M12 8v5"/><path d="M12 16.3v.2"/>',
    trash: '<path d="M4.5 6.5h15"/><path d="M9.5 6.5V4.5h5v2"/><path d="M6.5 6.5 7.4 19a1.6 1.6 0 0 0 1.6 1.5h6a1.6 1.6 0 0 0 1.6-1.5l.9-12.5"/><path d="M10 10.5v6M14 10.5v6"/>',
    all: '<rect x="3.5" y="6.5" width="17" height="12" rx="1.8"/><path d="m3.8 7.2 8.2 6 8.2-6"/><path d="M6.5 3.5h11"/>',
    label: '<path d="M3.5 5.5h11l5.5 6.5-5.5 6.5h-11z"/>',
    compose: '<path d="M4 20h4L19.3 8.7a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="m14.5 7.5 3 3"/>',
    refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4.2h-4.2"/>',
    archive: '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1"/><path d="M5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
    unread: '<rect x="3.5" y="5.5" width="17" height="13" rx="1.8"/><path d="m3.8 6.2 8.2 6.3 8.2-6.3"/>',
    read: '<path d="M3.5 10 12 4.5 20.5 10v8.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5z"/><path d="m3.8 10.3 8.2 5.5 8.2-5.5"/>',
    restore: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4.2h4.2"/>',
    notspam: '<path d="M8.3 3.5h7.4l5.3 5.3v7.4l-5.3 5.3H8.3L3 16.2V8.8z"/><path d="m8.5 12.3 2.4 2.4 4.6-4.9"/>',
    primary: '<path d="M3.5 13.5h4.2l1.6 2.5h5.4l1.6-2.5h4.2"/><path d="M5.2 6.2 3.5 13.5v4.3a1.7 1.7 0 0 0 1.7 1.7h13.6a1.7 1.7 0 0 0 1.7-1.7v-4.3l-1.7-7.3a1.7 1.7 0 0 0-1.7-1.3H6.9a1.7 1.7 0 0 0-1.7 1.3z"/>',
    promotions: '<path d="M12.5 3.5h7.5v7.5l-9 9-7.5-7.5z"/><path d="M16.3 7.3v.1"/>',
    social: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9.5" r="2.4"/><path d="M15.8 14.6a4.6 4.6 0 0 1 4.7 4.9"/>',
    updates: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><path d="M12 7.6v.2"/>',
    reply: '<path d="M9.5 7.5 4.5 12l5 4.5"/><path d="M4.8 12h9.2a5.5 5.5 0 0 1 5.5 5.5v1"/>',
    replyall: '<path d="M8 7.5 3.5 12 8 16.5"/><path d="M12.5 7.5 8 12l4.5 4.5"/><path d="M8.3 12h6.2a5 5 0 0 1 5 5v1.5"/>',
    forward: '<path d="m14.5 7.5 5 4.5-5 4.5"/><path d="M19.2 12H10a5.5 5.5 0 0 0-5.5 5.5v1"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
    back: '<path d="M14.5 6 8.5 12l6 6"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12"/><circle cx="12" cy="12" r="2.8"/>',
    download: '<path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/>',
    link: '<path d="M10 13.5a4.5 4.5 0 0 0 6.8.5l2.7-2.7a4.5 4.5 0 0 0-6.4-6.4l-1.5 1.5"/><path d="M14 10.5a4.5 4.5 0 0 0-6.8-.5l-2.7 2.7a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5"/>',
    move: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M10 13.5h5.5M13.3 11.2l2.3 2.3-2.3 2.3"/>',
    template: '<rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  };
  const mico = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${MAIL_ICO[k] || MAIL_ICO.label}</svg>`;
  const mailCats = () => mail.box === 'inbox' && !mail.q;
  // «leído» de cada persona (como en Demo Submission): desde mine_since, un correo sigue en negrita para ti hasta que lo abras tú,
  // aunque otro del team ya lo haya abierto (Gmail solo tiene un «leído» para todos). En «Test», el de esa persona.
  const mailMe = () => preview ? [String(preview.who?.email || '').toLowerCase()] : [String(auth?.user?.email || '').toLowerCase()];
  function mailNew(t) {
    if (t.unread) return true;
    if (t.draft || mail.box === 'sent' || mail.box === 'drafts') return false;
    const since = mail.info?.mine_since, at = t.in_at || t.at;
    if (!since || !at || at < since) return false;
    const me = mailMe();
    return !(t.seen_by || []).some(x => me.includes(String(x.email).toLowerCase()) && x.at >= at);
  }
  // abierto / marcado como leído por ti: tu «visto» al momento (sin esperar al servidor)
  function mailSeenMine(t, on) {
    const me = mailMe()[0]; if (!t || !me || preview) return;
    t.seen_by = (t.seen_by || []).filter(x => String(x.email).toLowerCase() !== me);
    if (on) t.seen_by.push({ email: me, name: auth.user.name || me.split('@')[0], picture: auth.user.picture || '', color: auth.user.color || '', at: Date.now(), replied: 0 });
  }
  const mailListSize = () => { const w = $('#m-wrap'); return Math.max(5, Math.min(25, Math.floor(((w ? w.clientHeight : innerHeight - 216) - 52 - (mailCats() ? 44 : 0)) / 41))); };
  // Se piden 25 correos y se enseñan los que caben en la pantalla (se calcula al pintar, antes de que se vea: sin saltos);
  // las filas se estiran lo que sobre para llenar la caja. «Older» enseña los siguientes ya pedidos y solo pide más al acabarse.
  const savedFit = () => { try { return +localStorage.getItem('hz_mail_fit') || 0; } catch { return 0; } };
  const mailShown = () => (mail.list || []).slice(mail.off, mail.off + (mail.fit || 25));
  function fitMail() {
    const l = $('.m-list'); if (!l || !mail.list || mail.open) return;
    const fit = mail.fit = mailListSize();
    if (fit !== savedFit()) try { localStorage.setItem('hz_mail_fit', String(fit)); } catch { /* nada */ }
    const rows = [...l.querySelectorAll('.mrow')];
    rows.forEach((r, i) => { r.hidden = i >= fit; });
    const n = Math.min(rows.length, fit);
    l.style.setProperty('--mrow-h', n && n >= fit ? Math.max(41, Math.floor(l.clientHeight / n)) + 'px' : '41px');
    const rg = $('#m-range'); if (rg) rg.textContent = n ? `${mail.off + 1}–${mail.off + n}` : '';
    const nx = $('[data-mail="next"]'); if (nx) nx.disabled = !(mail.off + fit < mail.list.length || mail.next);
    const ca = $('[data-mselall]'); if (ca) { const ids = mailShown().map(x => x.id), k = ids.filter(id => mail.sel.has(id)).length; ca.checked = !!ids.length && k === ids.length; ca.nextElementSibling?.classList.toggle('part', k > 0 && k < ids.length); }
    // la última página se ha quedado corta y hay más en Gmail: se piden
    if (rows.length < fit && mail.next && !mail.loading && !mail.err) loadMail(true);
  }
  // correos ya cargados (clave = id.historyId.tipo): el servidor no los vuelve a pedir a Google mientras no cambien
  const mailMeta = new Map();
  const knownKeys = () => [...mailMeta.keys()].slice(-200).join(',');
  const remember = rows => { for (const x of rows) if (x.k && !x.same) { mailMeta.delete(x.k); mailMeta.set(x.k, x); } while (mailMeta.size > 600) mailMeta.delete(mailMeta.keys().next().value); };
  // cuántos pedir: los que caben en esta carpeta (medido si ya se ve); al rellenar, solo los que faltan
  function mailWant(more) {
    const fit = $('#m-wrap') ? mailListSize() : (mail.fit || savedFit() || 18);
    return Math.max(5, Math.min(25, more ? fit - Math.max(0, (mail.list?.length || 0) - mail.off) : fit));
  }
  async function loadMail(more) {
    // si ya está cargando (p. ej. se busca o se borra la búsqueda a mitad), se repite al acabar con lo último pedido
    if (mail.loading) { if (!more) mail.redo = true; return; }
    mail.loading = true; mail.redo = false; mail.more = !!more; mail.err = '';
    const had = !!mail.list;
    try {
      // la cabecera (carpetas, firma) y la lista se piden a la vez
      const [info, r] = await Promise.all([mail.info || api('GET', '/api/mail/info' + mq('?')),
        api('GET', `/api/mail/threads?box=${encodeURIComponent(mail.box)}&cat=${mailCats() ? mail.cat : ''}&n=${mailWant(more)}&q=${encodeURIComponent(mail.q)}&page=${encodeURIComponent(more ? mail.next : '')}&known=${encodeURIComponent(knownKeys())}${mq()}`)]);
      if (mail.redo) { mail.loading = false; mail.more = false; return loadMail(); }   // ya no es lo que se pidió
      const rows = r.threads.map(x => x.same ? mailMeta.get(x.k) : x).filter(Boolean); remember(r.threads);
      for (const x of rows) x.seen_by = r.seen?.[x.id] || [];
      mail.info = info; if (r.unread != null) { mail.info.unread = r.unread; if (mail.info.counts) mail.info.counts.inbox = r.unread; }
      if (more && mail.list) { const have = new Set(mail.list.map(x => x.id)); mail.list = mail.list.concat(rows.filter(x => !have.has(x.id))); }
      else { const keep = mail.list && had; mail.list = rows; if (!keep) { mail.off = 0; mail.sel = new Set(); } else { const ids = new Set(rows.map(x => x.id)); mail.sel = new Set([...mail.sel].filter(id => ids.has(id))); if (mail.off >= rows.length) mail.off = 0; } }
      mail.next = r.next;
    } catch (e) {
      if (e.status === 401) { mail.loading = false; logout(e.message); return; }
      if (mail.redo) { mail.loading = false; mail.more = false; return loadMail(); }
      // con correos ya en pantalla no se bloquea nada: aviso pequeño y se reintenta solo
      if (mail.list?.length) toast(e.status === 429 ? 'Gmail is busy for a moment — trying again…' : e.message);
      else mail.err = e.message;
      if (e.status === 429 || e.status >= 500 || e.status === 0) { clearTimeout(mail.retryT); mail.retryT = setTimeout(() => { mail.err = ''; if (view === 'mail' && !mail.loading) loadMail(more); }, 6000); }
    }
    mail.loading = false; mail.more = false;
    if (view === 'home' && !editing) render();
    if (view === 'mail') { mailRender(); if (mail.open && !mail.thread) openThread(mail.open); }
  }
  // contadores de las carpetas al día después de una acción (sin esperar)
  let infoT = 0, infoAt = 0;
  const refreshMailInfo = () => {
    clearTimeout(infoT);
    infoT = setTimeout(() => {
      infoAt = Date.now();
      api('GET', '/api/mail/info?fresh=1' + mq()).then(i => { mail.info = i; if (view === 'mail') { const n = $('.m-nav'); if (n) { n.outerHTML = mailNav(); sizeMail(); } } else if (view === 'home' && !editing && !$('#sheet')?.open) render(); }).catch(() => {});
    }, Math.max(1500, 10000 - (Date.now() - infoAt)));
  };
  // como Gmail: el nombre; si el correo viene sin nombre, lo de antes de la @ («psprojectofficial@gmail.com» → «psprojectofficial»)
  const mailWho = s => { const m = String(s || '').match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/), a = m ? m[2] : String(s || '').trim(); return (m && m[1].trim()) || (/^[^\s@,]+@[^\s@,]+$/.test(a) ? a.split('@')[0] : a); };
  const mailAddr = s => (String(s || '').match(/<([^>]+)>/) || [, String(s || '')])[1].trim();
  function mailDate(t, long) {
    const d = new Date(t), today = new Date();
    if (long) return fmtD(d, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === today.toDateString()) return fmtD(d, { hour: '2-digit', minute: '2-digit' });
    return fmtD(d, { day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
  }
  const boxLabel = id => (MAIL_BOXES.find(x => x[0] === id) || [])[1] || (mail.info?.labels || []).find(l => 'L:' + l.id === id)?.name || 'Inbox';
  const mnum = n => n > 9999 ? '9999+' : n;
  // sin abrir = los de Primary (lo que se ve al entrar, como el contador de Gmail y el de la Home), no Promotions/Social/Updates
  function mailCount() { const c = mail.info?.counts; return c?.primary ?? mail.info?.unread ?? 0; }
  function mailNav() {
    const c = mail.info?.counts || {};
    const folder = (id, label, icon, n, color) => `<button type="button" class="m-fold${mail.box === id ? ' on' : ''}" data-mbox="${esc(id)}" ${mail.box === id ? 'aria-current="page"' : ''} title="${esc(label)}">${color ? `<i class="m-ldot" style="--c:${esc(color)}"></i>` : mico(icon)}<span>${esc(label)}</span>${n ? `<b>${mnum(n)}</b>` : ''}</button>`;
    const labs = mail.info?.labels || [];
    return `<nav class="m-nav" aria-label="Mail folders"><button type="button" class="m-compose-btn" data-mail="compose">${mico('compose')}<span>Compose</span></button>
      ${MAIL_BOXES.map(([id, l]) => folder(id, l, id, id === 'inbox' ? mailCount() : id === 'drafts' ? c.drafts : id === 'spam' ? c.spam : 0)).join('')}
      ${mail.info ? `<p class="m-nav-h">Labels<button type="button" class="m-labadd" data-mlabnew title="Create new label" aria-label="Create new label">+</button></p>${labelTree(labs)}` : ''}</nav>`;
  }
  // etiquetas como en Gmail: subetiquetas dentro de la suya (plegables), las ocultas en «More», y ⋮ con sus opciones
  const labFold = new Set((() => { try { return JSON.parse(localStorage.getItem('hz-labfold') || '[]'); } catch { return []; } })());
  function labelTree(labs) {
    const shown = l => l.list === 'labelShow' || !l.list || (l.list === 'labelShowIfUnread' && l.unread > 0);
    const byName = new Map(labs.map(l => [l.name, l]));
    const parentOf = l => { const i = l.name.lastIndexOf('/'); return i > 0 ? byName.get(l.name.slice(0, i)) || null : null; };
    const row = (l, lvl, kids) => {
      const p = parentOf(l), short = p && lvl ? l.name.slice(p.name.length + 1) : l.name, on = mail.box === 'L:' + l.id;
      return `<div class="m-lrow${on ? ' on' : ''}" style="--lv:${lvl}">${kids ? `<button type="button" class="m-lcaret${labFold.has(l.name) ? ' shut' : ''}" data-mlabfold="${esc(l.name)}" aria-label="${labFold.has(l.name) ? 'Expand' : 'Collapse'} ${esc(l.name)}" aria-expanded="${!labFold.has(l.name)}">▾</button>` : ''}`
        + `<button type="button" class="m-fold${on ? ' on' : ''}" data-mbox="L:${esc(l.id)}" ${on ? 'aria-current="page"' : ''} title="${esc(l.name)}">${l.color ? `<i class="m-ldot" style="--c:${esc(l.color)}"></i>` : mico('label')}<span>${esc(short)}</span>${l.unread ? `<b>${mnum(l.unread)}</b>` : ''}</button>`
        + `<button type="button" class="m-lmenu" data-mlabmenu="${esc(l.id)}" title="Label options" aria-label="Options for ${esc(l.name)}">⋮</button></div>`;
    };
    const tree = list => {
      const inList = new Set(list.map(l => l.id)), out = [];
      const kidsOf = l => list.filter(k => parentOf(k)?.id === l.id);
      const walk = (l, lvl) => { const ks = kidsOf(l); out.push(row(l, lvl, ks.length)); if (!labFold.has(l.name)) ks.forEach(k => walk(k, lvl + 1)); };
      list.filter(l => !parentOf(l) || !inList.has(parentOf(l).id)).forEach(l => walk(l, 0));
      return out.join('');
    };
    const vis = l => shown(l) && (!parentOf(l) || vis(parentOf(l)));   // si el padre está oculto, toda su rama va a «More»
    const main = labs.filter(vis), rest = labs.filter(l => !vis(l));
    return tree(main) + (rest.length ? `<button type="button" class="m-fold m-more" data-mlabmore aria-expanded="${!!mail.labMore}"><span class="m-morei${mail.labMore ? ' up' : ''}" aria-hidden="true">▾</span><span>${mail.labMore ? 'Less' : 'More'}</span></button>${mail.labMore ? tree(rest) : ''}` : '');
  }
  const LABEL_COLORS = ['#000000', '#434343', '#666666', '#999999', '#cccccc', '#efefef', '#f3f3f3', '#ffffff',
    '#fb4c2f', '#ffad47', '#fad165', '#16a766', '#43d692', '#4a86e8', '#a479e2', '#f691b3',
    '#f6c5be', '#ffe6c7', '#fef1d1', '#b9e4d0', '#c6f3de', '#c9daf8', '#e4d7f5', '#fcdee8',
    '#efa093', '#ffd6a2', '#fce8b3', '#89d3b2', '#a0eac9', '#a4c2f4', '#d0bcf1', '#fbc8d9',
    '#e66550', '#ffbc6b', '#fcda83', '#44b984', '#68dfa9', '#6d9eeb', '#b694e8', '#f7a7c0',
    '#cc3a21', '#eaa041', '#f2c960', '#149e60', '#3dc789', '#3c78d8', '#8e63ce', '#e07798',
    '#ac2b16', '#cf8933', '#d5ae49', '#0b804b', '#2a9c68', '#285bac', '#653e9b', '#b65775',
    '#822111', '#a46a21', '#aa8831', '#076239', '#1a764d', '#1c4587', '#41236d', '#83334c'];
  const navRefresh = () => { const n = $('.m-nav'); if (n && view === 'mail') { n.outerHTML = mailNav(); sizeMail(); } };
  async function labelsReload() { try { mail.info = { ...mail.info, ...(await api('GET', '/api/mail/info?fresh=1' + mq())) }; } catch { /* se queda lo de antes */ } navRefresh(); if (view === 'mail') mailRender(); }
  // ventana para crear / cambiar el nombre de una etiqueta (con «dentro de»)
  function labelSheet(l, parentName) {
    const labs = mail.info?.labels || [];
    const cur = l ? l.name : '', i = cur.lastIndexOf('/'), par = l ? (i > 0 ? cur.slice(0, i) : '') : (parentName || ''), short = l ? (i > 0 ? cur.slice(i + 1) : cur) : '';
    const opts = labs.filter(x => !l || (x.id !== l.id && !x.name.startsWith(l.name + '/'))).map(x => `<option value="${esc(x.name)}"${x.name === par ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    sheet(`<form id="lab-form" data-id="${esc(l?.id || '')}">
      <div class="sheet-head"><h2>${l ? 'Edit label' : parentName ? 'New sublabel' : 'New label'}</h2><button type="button" class="btn ghost sm" data-lab-x>Close</button></div>
      <div class="field"><label for="lab-n">Label name</label><input id="lab-n" name="name" maxlength="120" value="${esc(short)}" required autocomplete="off"></div>
      <div class="field"><label for="lab-p">Nest label under</label><select id="lab-p" name="parent"><option value="">— None —</option>${opts}</select></div>
      <p class="ed-error" role="alert" hidden></p>
      <div class="confirm-actions"><button type="submit" class="btn primary">${l ? 'Save' : 'Create'}</button></div>
    </form>`);
  }
  document.addEventListener('click', e => { if (e.target.closest('[data-lab-x]')) closeSheet(); });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'lab-form') return;
    e.preventDefault();
    const fm = e.target, id = fm.dataset.id, nm = fm.elements.name.value.replace(/\//g, '-').trim(), par = fm.elements.parent.value, err = fm.querySelector('.ed-error');
    if (!nm) return;
    const name = par ? par + '/' + nm : nm, btn = fm.querySelector('[type=submit]');
    btn.disabled = true; err.hidden = true;
    try {
      if (id) await api('PATCH', '/api/mail/labels/' + id, { name }); else await api('POST', '/api/mail/labels', { name });
      if (par) { labFold.delete(par); try { localStorage.setItem('hz-labfold', JSON.stringify([...labFold])); } catch {} }
      closeSheet(); toast(id ? 'Label saved' : `Label “${nm}” created`); labelsReload();
    } catch (er) { err.textContent = er.message; err.hidden = false; btn.disabled = false; }
  });
  // menú ⋮ de una etiqueta (las mismas opciones que Gmail)
  function labelMenu(btn, l) {
    ctxClose();
    const chk = on => `<i class="mx-chk" aria-hidden="true">${on ? '✓' : ''}</i>`;
    const it = (act, val, label, on) => `<button type="button" role="menuitemradio" aria-checked="${!!on}" data-mlabact="${act}" data-v="${esc(val)}">${chk(on)}<span>${label}</span></button>`;
    const pal = `<div class="m-pal">${LABEL_COLORS.map(c => `<button type="button" class="${l.color === c ? 'on' : ''}" data-mlabact="color" data-v="${c}" style="--c:${c}" aria-label="Colour ${c}" title="${c}"></button>`).join('')}</div>`
      + (l.color ? `<button type="button" role="menuitem" data-mlabact="color" data-v=""><i class="mx-chk" aria-hidden="true"></i><span>Remove colour</span></button>` : '');
    const m = document.createElement('div');
    m.id = 'm-ctx'; m.className = 'mx-menu m-labmenu'; m.setAttribute('role', 'menu');
    m.innerHTML = `<div class="mx-sub" role="none"><button type="button" role="menuitem" aria-haspopup="menu"><i class="m-ldot" style="--c:${esc(l.color || '#8b8f98')}"></i><span>Label colour</span><i aria-hidden="true">›</i></button><div class="mx-menu mx-side" role="menu">${pal}</div></div><hr>
      <p class="mx-h">In label list</p>${it('list', 'labelShow', 'Show', l.list === 'labelShow' || !l.list)}${it('list', 'labelShowIfUnread', 'Show if unread', l.list === 'labelShowIfUnread')}${it('list', 'labelHide', 'Hide', l.list === 'labelHide')}<hr>
      <p class="mx-h">In message list</p>${it('msg', 'show', 'Show', l.msg !== 'hide')}${it('msg', 'hide', 'Hide', l.msg === 'hide')}<hr>
      <button type="button" role="menuitem" data-mlabact="edit">${mico('compose')}<span>Edit</span></button>
      <button type="button" role="menuitem" data-mlabact="delete">${mico('trash')}<span>Delete label</span></button>
      <button type="button" role="menuitem" data-mlabact="sub">${mico('label')}<span>Add sublabel</span></button>`;
    document.body.appendChild(m);
    const r = btn.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(r.right + 4, innerWidth - w - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(r.top, innerHeight - h - 8)) + 'px';
    if (r.right + 4 + w * 2 > innerWidth) m.classList.add('mx-left');
    m.addEventListener('mouseover', ev => { const sd = ev.target.closest('.mx-sub')?.querySelector('.mx-side'); if (!sd || sd.dataset.ok) return; sd.dataset.ok = '1'; const q = sd.getBoundingClientRect(); if (q.bottom > innerHeight - 8) sd.style.top = (innerHeight - 8 - q.bottom - 6) + 'px'; });
    m.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-mlabact]'); if (!b) return;
      const act = b.dataset.mlabact, v = b.dataset.v; ctxClose();
      if (act === 'edit') { labelSheet(l); return; }
      if (act === 'sub') { labelSheet(null, l.name); return; }
      if (act === 'delete') {
        const kids = (mail.info?.labels || []).filter(x => x.name.startsWith(l.name + '/'));
        if (!await confirmBox(`Delete the label “${l.name}”${kids.length ? ` and its ${kids.length} sublabel${kids.length > 1 ? 's' : ''}` : ''}? Only the label${kids.length ? 's are' : ' is'} removed: the emails stay in Gmail.`, 'Delete label')) return;
        try { await api('DELETE', '/api/mail/labels/' + l.id); toast('Label deleted'); if (mail.box === 'L:' + l.id || kids.some(x => mail.box === 'L:' + x.id)) { mail.box = 'inbox'; mail.list = null; loadMail(); } labelsReload(); } catch (er) { toast(er.message); }
        return;
      }
      // color / dónde se ve: al momento en el panel, y se guarda en Gmail
      const key = act === 'color' ? 'color' : act, old = l[key];
      l[key] = v; if (act === 'color') l.text = ''; navRefresh(); if (act !== 'list' && view === 'mail') mailRender();
      try { await api('PATCH', '/api/mail/labels/' + l.id, { [key]: v }); } catch (er) { l[key] = old; navRefresh(); if (view === 'mail') mailRender(); toast(er.message); }
    });
  }
  document.addEventListener('click', e => {
    if (view !== 'mail') return;
    const mb = e.target.closest('[data-mlabmenu]');
    if (mb) { e.preventDefault(); e.stopPropagation(); const l = (mail.info?.labels || []).find(x => x.id === mb.dataset.mlabmenu); if (l) { if ($('#m-ctx') && mb.classList.contains('open')) { ctxClose(); return; } labelMenu(mb, l); mb.classList.add('open'); } return; }
    const fd = e.target.closest('[data-mlabfold]');
    if (fd) { const n = fd.dataset.mlabfold; labFold.has(n) ? labFold.delete(n) : labFold.add(n); try { localStorage.setItem('hz-labfold', JSON.stringify([...labFold])); } catch {} navRefresh(); return; }
    if (e.target.closest('[data-mlabmore]')) { mail.labMore = !mail.labMore; navRefresh(); return; }
    if (e.target.closest('[data-mlabnew]')) { labelSheet(null); return; }
  }, true);
  // acciones según la carpeta (como Gmail: en la papelera «Restore», en spam «Not spam»)
  function mailBulkBtns(cls = '') {
    const b = (act, label) => `<button type="button" class="ic m-act${cls}" data-mbulk="${act}" title="${label}" aria-label="${label}">${mico(act)}</button>`;
    const labs = mail.info?.labels || [];
    const move = `<span class="m-sel">${mico('move')}<select class="m-move" data-mmove aria-label="Move to"><option value="">Move to</option>${mail.box !== 'inbox' ? '<option value="INBOX">Inbox</option>' : ''}${labs.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('')}</select></span>`;
    const label = labs.length ? `<span class="m-sel">${mico('label')}<select class="m-move" data-mlabel aria-label="Label as"><option value="">Label</option>${labs.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('')}</select></span>` : '';
    if (mail.box === 'trash') return b('restore', 'Restore') + b('read', 'Mark as read') + b('unread', 'Mark as unread');
    if (mail.box === 'spam') return b('notspam', 'Not spam') + b('trash', 'Delete');
    return (mail.box === 'inbox' || mail.box.startsWith('L:') ? b('archive', 'Archive') : '') + b('spam', 'Report spam') + b('trash', 'Delete') + b('read', 'Mark as read') + b('unread', 'Mark as unread') + '<i class="m-div" aria-hidden="true"></i>' + move + label;
  }
  function mailPage() {
    const info = mail.info;
    if (!mail.list && !mail.err && !mail.loading) setTimeout(loadMail, 0);
    const lab = id => (info?.labels || []).find(l => l.id === id);
    const rows = !mail.list || (mail.more && !mail.list.slice(mail.off).length) ? `<li class="empty">${mail.err ? '' : 'Loading…'}</li>` : !mail.list.length ? `<li class="empty">${mail.q ? `Nothing matches “${esc(mail.q)}”.` : mail.box === 'inbox' ? 'Nothing here.' : 'No emails here.'}</li>`
      : mail.list.slice(mail.off, mail.off + 25).map(t => `<li class="mrow${mailNew(t) ? ' unread' : ''}${mail.sel.has(t.id) ? ' sel' : ''}" data-mth="${esc(t.id)}" tabindex="0">
          <label class="m-ck" title="Select"><input type="checkbox" data-msel="${esc(t.id)}" ${mail.sel.has(t.id) ? 'checked' : ''} aria-label="Select"><span></span></label>
          <button type="button" class="m-star${t.starred ? ' on' : ''}" data-mstar="${esc(t.id)}" title="${t.starred ? 'Unstar' : 'Star'}" aria-label="${t.starred ? 'Unstar' : 'Star'}" aria-pressed="${!!t.starred}">${t.starred ? '★' : '☆'}</button>
          <span class="m-from">${t.draft && mail.box !== 'sent' ? '<em>Draft</em> ' : ''}${esc(mailWho(t.from) || (t.draft ? '(no recipient)' : '(no sender)'))}${t.count > 1 ? ` <i>${t.count}</i>` : ''}</span>
          <span class="m-subj">${(t.labels || []).map(lab).filter(l => l && l.msg !== 'hide').slice(0, 3).map(l => `<span class="m-ltag" style="--c:${esc(l.color || '#8b8f98')}">${esc(l.name)}</span>`).join('')}<b>${esc(t.subject || '(no subject)')}</b><span> — ${esc(t.snippet.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'))}</span></span>
          <span class="m-clip" aria-label="${t.files ? 'Has attachments' : ''}">${t.files ? '⎘' : ''}</span>
          <span class="m-rowseen">${mail.box === 'sent' || mail.box === 'drafts' ? '' : mailSeenAvs(t, t.at)}</span>
          <span class="m-date">${esc(mailDate(t.at))}</span>
        </li>`).join('');
    const nSel = mail.sel.size;
    const cats = mailCats() ? `<div class="m-cats" role="tablist">${MAIL_CATS.map(([id, l]) => `<button type="button" role="tab" class="${mail.cat === id ? 'on' : ''}" data-mcat="${id}" aria-selected="${mail.cat === id}">${mico(id)}<span>${l}</span></button>`).join('')}</div>` : '';
    const inner = mail.open ? `
        <div class="m-tool"><span class="m-tl"><button type="button" class="m-back" data-mail="close" title="Back to ${esc(boxLabel(mail.box))}" aria-label="Back to ${esc(boxLabel(mail.box))}">${mico('back')}<span>${esc(boxLabel(mail.box))}</span></button>${mail.thread ? '<i class="m-div" aria-hidden="true"></i>' + mailBulkBtns(' one') : ''}</span>${mailActions()}</div>
        <section class="m-read" id="m-read" aria-live="polite" data-tid="${esc(mail.thread?.id || '')}">${mailReader()}</section>` : `
        <div class="m-tool"><span class="m-tl"><label class="m-ck all" title="Select all"><input type="checkbox" data-mselall aria-label="Select all"><span></span></label>
          ${nSel ? `<span class="m-nsel">${nSel} selected</span>${mailBulkBtns()}` : `<button type="button" class="ic m-act" data-mail="refresh" title="Refresh" aria-label="Refresh">${mico('refresh')}</button>`}</span>
          <span class="m-pager"><span class="muted sm-txt" id="m-range"></span><button type="button" class="ic" data-mail="prev" title="Newer" aria-label="Newer" ${mail.off ? '' : 'disabled'}>‹</button><button type="button" class="ic" data-mail="next" title="Older" aria-label="Older" ${mail.more ? 'disabled' : ''}>›</button></span></div>
        ${cats}<ol class="m-list" aria-busy="${mail.loading && !mail.more}">${rows}</ol>`;
    return `
      <div class="head m-head"><div><p class="eyebrow">Gmail</p><h1>MAIL${mailCount() ? ` <span class="count">${mailCount()}</span>` : ''}</h1></div>
        <div class="head-btns m-hbtns"><form class="m-search" id="m-search" role="search"><input type="search" name="q" placeholder="Search mail" aria-label="Search mail" value="${esc(mail.q)}" autocomplete="off"></form></div></div>
      <div class="m-top">${mail.err ? `<p class="login-error" role="alert">${esc(mail.err)}</p>` : ''}${info && !info.contact ? `<p class="info m-warn">Replies go out as <b>${esc(info.from)}</b> until contact@horizonrcrds.com is set up in Gmail (“Send mail as”).</p>` : ''}</div>
      <div class="m-layout">${mailNav()}<div class="m-wrap${mail.open ? ' reading' : ''}" id="m-wrap">${inner}</div></div>`;
  }
  function mailRender() {
    const wrap = $('#m-wrap');
    if (view !== 'mail' || !wrap) { render(); return; }
    const tmp = document.createElement('div'); tmp.innerHTML = mailPage();
    const swap = (sel, all) => { const o = $(sel), n = tmp.querySelector(sel); if (o && n && o.outerHTML !== n.outerHTML) { if (all) o.outerHTML = n.outerHTML; else o.innerHTML = n.innerHTML; } };
    swap('.m-head h1', true); swap('.m-top'); swap('.m-nav', true);
    const nw = tmp.querySelector('#m-wrap'), read = $('#m-read');
    // el mismo correo abierto: solo la barra y la cabecera (los mensajes y sus recuadros no se recargan)
    if (mail.open && mail.thread && read && read.dataset.tid === mail.thread.id && nw.querySelector('#m-read')) {
      swap('#m-wrap > .m-tool', true);
      const oh = read.querySelector('.m-rhead'), nh = nw.querySelector('.m-rhead');
      if (oh && nh && oh.outerHTML !== nh.outerHTML) oh.outerHTML = nh.outerHTML;
    } else if (wrap.innerHTML !== nw.innerHTML || wrap.className !== nw.className) { wrap.className = nw.className; wrap.innerHTML = nw.innerHTML; }
    sizeMail(); fitMail(); fillFrames();
  }
  function mailActions() {
    const t = mail.thread; if (!t) return '<span></span>';
    const starred = t.messages.some(m => m.labels.includes('STARRED')), imp = t.messages.some(m => m.labels.includes('IMPORTANT'));
    return `<span class="m-ract"><button type="button" class="ic m-act${imp ? ' imp' : ''}" data-mail="important" title="${imp ? 'Mark as not important' : 'Mark as important'}" aria-label="${imp ? 'Mark as not important' : 'Mark as important'}">${mico('important')}</button>
      <button type="button" class="ic m-act m-star${starred ? ' on' : ''}" data-mail="star" title="${starred ? 'Unstar' : 'Star'}" aria-label="${starred ? 'Unstar' : 'Star'}">${starred ? '★' : '☆'}</button></span>`;
  }
  // ---- leer: el navegador descodifica el correo (el servidor lo pasa tal cual) ----
  function b64uText(s) { try { const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/')); return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))); } catch { return ''; } }
  function walkParts(p, out = { html: '', text: '', files: [], cids: {} }) {
    if (!p) return out;
    // QQ Mail y otros mandan las fotos como application/octet-stream: el tipo sale del nombre del archivo
    const ext = (p.filename || '').toLowerCase().match(/\.(png|jpe?g|gif|webp|bmp)$/)?.[1];
    let type = (p.mimeType || '').toLowerCase();
    if (ext && !/^image\//.test(type) && /octet-stream|^$/.test(type)) type = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    const h = n => (p.headers || []).find(x => x.name.toLowerCase() === n)?.value || '';
    if (p.parts?.length) { p.parts.forEach(x => walkParts(x, out)); return out; }
    const cid = h('content-id').replace(/[<>]/g, '');
    if (p.filename || p.body?.attachmentId) {
      if (cid && /^image\//.test(type)) out.cids[cid] = { id: p.body?.attachmentId, data: p.body?.data, type, name: p.filename || '', size: p.body?.size || 0 };
      if (p.filename && !(cid && /inline/i.test(h('content-disposition')))) out.files.push({ name: p.filename, size: p.body?.size || 0, id: p.body?.attachmentId, data: p.body?.data, type, cid });
      return out;
    }
    if (type === 'text/html' && !out.html) out.html = b64uText(p.body?.data || '');
    else if (type === 'text/plain' && !out.text) out.text = b64uText(p.body?.data || '');
    return out;
  }
  const textHtml = t => {
    const fmt = x => esc(x).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
    const m = String(t).match(/\n[^\n]*(?:\bOn\b[^\n]{4,200}\bwrote:|\bEl\b[^\n]{4,200}\bescribió:|-----Original Message-----)[^\n]*\n|\n>[^\n]*\n/);
    const head = m ? t.slice(0, m.index) : t, quote = m ? t.slice(m.index) : '';
    return `<div style="white-space:pre-wrap;font:14px/1.55 Arial,sans-serif">${fmt(head)}${quote ? `<div class="hz-q">${fmt(quote)}</div>` : ''}</div>`;
  };
  const fmtSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  // HTML de fuera (firma, plantillas, borradores): sin scripts ni eventos antes de meterlo en el editor
  function cleanHtml(html) {
    const d = new DOMParser().parseFromString(String(html || ''), 'text/html');
    d.querySelectorAll('script, style, iframe, object, embed, form, link, meta, base, input, button, textarea, select').forEach(x => x.remove());
    d.querySelectorAll('*').forEach(el => { for (const a of [...el.attributes]) if (/^on/i.test(a.name) || (/^(href|src|xlink:href|action)$/i.test(a.name) && /^\s*(javascript|vbscript|data:text)/i.test(a.value))) el.removeAttribute(a.name); });
    return d.body.innerHTML;
  }
  // quién del team ha visto / contestado el correo (solo cuenta si fue después del último mensaje: si llega uno nuevo, se vuelve a mirar)
  const mailSeenList = (t, last) => (t.seen_by || []).filter(x => x.at >= (last || 0) - 1000 || x.replied >= (last || 0) - 120e3).map(x => ({ ...x, rep: x.replied && x.replied >= (last || 0) - 120e3 }));
  const seenTip = list => list.map(x => `${x.rep ? 'Replied' : 'Seen'} by ${x.name} · ${fmtDate(x.rep ? x.replied : x.at)}`).join('\n');
  function mailSeenAvs(t, last) {
    const list = mailSeenList(t, last); if (!list.length) return '';
    const shown = list.slice(-3), more = list.length - shown.length;
    return `<span class="m-seen" title="${esc(seenTip(list))}" aria-label="${esc(seenTip(list))}">${shown.map(x => `<span class="sb-one${x.rep ? ' rep' : ''}">${avatar(x.picture, x.name, x.color)}</span>`).join('')}${more > 0 ? `<span class="sb-more">+${more}</span>` : ''}</span>`;
  }
  function mailSeenLine(t, end) {
    const last = Math.max(0, ...(t.messages || []).map(m => m.at || 0)), list = mailSeenList(t, last);
    const reps = list.filter(x => x.rep), seen = list.filter(x => !x.rep);
    const names = a => a.map(x => esc(x.name)).join(', ');
    return `<div class="m-seenline${end ? ' m-seenend' : ''}">${list.length ? `${mailSeenAvs(t, last)}<span>${reps.length ? `<b class="rep">Replied by ${names(reps)}</b>` : ''}${reps.length && seen.length ? ' · ' : ''}${seen.length ? `Seen by ${names(seen)}` : ''}</span>` : ''}</div>`;
  }
  function mailReader() {
    if (mail.threadErr) return `<div class="m-empty"><p class="login-error" role="alert">${esc(mail.threadErr)}</p></div>`;
    const t0 = mail.thread;
    if (!t0) return `<div class="m-empty"><p class="muted">Loading…</p></div>`;
    const t = { ...t0, messages: visMsgs(t0) };
    const first = t.messages[0], hd = (m, n) => (m.payload?.headers || []).find(x => x.name.toLowerCase() === n)?.value || '';
    const last = t.messages.length - 1;
    const labs = [...new Set(t.messages.flatMap(m => m.labels))].map(id => (mail.info?.labels || []).find(l => l.id === id)).filter(Boolean);
    const sys = [...new Set(t.messages.flatMap(m => m.labels))].filter(x => ['INBOX', 'SPAM', 'TRASH'].includes(x)).map(x => ({ INBOX: 'Inbox', SPAM: 'Spam', TRASH: 'Trash' })[x]);
    return `
      <div class="m-rhead"><h2>${esc(hd(first, 'subject') || '(no subject)')}</h2>${sys.map(x => `<span class="m-ltag sys">${x}</span>`).join('')}${labs.map(l => `<span class="m-ltag" style="--c:${esc(l.color || '#8b8f98')}">${esc(l.name)}<button type="button" data-munlabel="${esc(l.id)}" aria-label="Remove label">✕</button></span>`).join('')}</div>${mailSeenLine(t0)}
      <div class="m-msgs${t0.ready ? ' ready' : ''}">${t.messages.map((m, i) => {
        const b = mailParsed(m), mine = m.labels.includes('SENT') || m.labels.includes('DRAFT');
        // todos abiertos (se pueden plegar con un clic en la cabecera, sin recargar nada)
        const open = !m.closedUi;
        const files = b.files.map((f, j) => mailInline(b, f) ? '' : `<button type="button" class="m-file" data-mail="file" data-mfile="${i}:${j}"${mailPreviewable(f) ? ' title="Preview (nothing is downloaded)"' : ''}>${mico(mailPreviewable(f) ? 'eye' : 'download')}${esc(f.name)} <span class="muted">${fmtSize(f.size)}</span></button>`).join('')
          + b.links.map(l => `<a class="m-file" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" title="Opens the QQ Mail download page${l.exp ? ' (available until ' + esc(l.exp) + ')' : ''}">${mico('download')}${esc(l.name)} <span class="muted">${esc(l.size)}</span> ↗</a>`).join('');
        return `<article class="m-msg${open ? ' open' : ''}${mine ? ' mine' : ''}${m.labels.includes('DRAFT') ? ' draft' : ''}" data-mmsg="${i}">
          <header data-mail="toggle"><span class="m-who"><b>${m.labels.includes('DRAFT') ? '<em>Draft</em> ' : ''}${esc(mailWho(hd(m, 'from')))}</b>${mine ? '<span class="m-me">You</span>' : ''} <span class="muted">&lt;${esc(mailAddr(hd(m, 'from')))}&gt;</span></span><time>${esc(mailDate(m.at, true))}</time>
            <small class="muted m-to">to ${esc(hd(m, 'to'))}${hd(m, 'cc') ? ' · cc ' + esc(hd(m, 'cc')) : ''}</small><small class="muted m-snip">${esc((b.text || b.html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').slice(0, 140))}</small></header>
          <iframe class="m-body" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="Email" data-mframe="${i}"></iframe>
          <div class="m-files" data-mfiles="${i}">${files}</div>
        </article>`;
      }).join('')}</div>
      ${mailSeenLine(t0, true)}
      <div class="m-reply"><button type="button" class="m-rbtn" data-mail="reply">${mico('reply')}Reply</button><button type="button" class="m-rbtn" data-mail="replyall">${mico('replyall')}Reply all</button><button type="button" class="m-rbtn" data-mail="forward">${mico('forward')}Forward</button></div>`;
  }
  // una foto que ya se ve dentro del correo no va en la lista de adjuntos (va en «N images»)
  const mailInline = (b, f) => !!f.cid && /^image\//.test(f.type) && b.html.includes('cid:' + f.cid);
  // el correo ya leído + los adjuntos grandes de QQ Mail («超大附件»: enlaces a su web, no van dentro del correo)
  function mailParsed(m) {
    if (m.parsed) return m.parsed;
    const b = walkParts(m.payload);
    b.links = [];
    if (/bigatt_bt/.test(b.html)) {
      const d = new DOMParser().parseFromString(b.html, 'text/html');
      d.querySelectorAll('#QQMailBigAttach .bigatt_bt, .bigatt_bt').forEach(x => {
        const [name, size, exp] = (x.getAttribute('title') || '').split(/[\r\n]+/).map(s => s.trim());
        const url = [...x.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).find(u => /^https:\/\/([\w-]+\.)*qq\.com\//i.test(u));
        const dt = (exp || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
        if (name && url && !b.links.some(l => l.url === url)) b.links.push({ name, url, size: (size || '').split(/[：:]/).pop().trim(), exp: dt ? new Date(+dt[1], dt[2] - 1, +dt[3]).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '' });
      });
    }
    return (m.parsed = b);
  }
  // fotos del hilo: cada una se pide una sola vez aunque venga copiada en varios mensajes
  // (una respuesta, p. ej. de QQ Mail, cita fotos que solo vienen en un mensaje anterior;
  //  se reconocen por el nombre del archivo: lo de antes de la @ es igual en todas las copias)
  const cidStem = v => (String(v).match(/^([^@]{4,})@/) || [])[1] || '';
  function threadImg(t, b, id) {
    try { id = decodeURIComponent(id); } catch { /* tal cual */ }
    const own = b.cids[id], k = cidStem(own?.name || id);
    const c = own || (k ? t.messages.flatMap(x => Object.values(mailParsed(x).cids)).find(x => cidStem(x.name) === k) : null);
    if (!c) return null;
    const key = k || `${c.mid}:${id}`;
    t.img = t.img || {};
    if (!t.img[key]) t.img[key] = { c, name: c.name, p: (async () => {
      const bytes = c.data ? b64uBytes(c.data) : c.id ? b64uBytes((await api('GET', `/api/mail/attachment/${t.id}/${c.mid}/${c.id}`)).data) : null;
      return bytes ? { bytes, url: URL.createObjectURL(new Blob([bytes], { type: c.type })) } : null;
    })().catch(() => null) };
    return t.img[key];
  }
  // vigilantes de tamaño de los correos: al quitar el correo de la pantalla Chrome ya no los avisa (no se pueden apagar desde dentro)
  // y da un error «ResizeObserver loop» cada fotograma: se apagan aquí en cuanto su recuadro ya no está
  let frameRos = [];
  const dropFrameRos = () => { frameRos = frameRos.filter(([fr, ro]) => fr.isConnected || (ro.disconnect(), false)); };
  new MutationObserver(() => { if (frameRos.length) dropFrameRos(); }).observe(document.getElementById('app') || document.body, { childList: true, subtree: true });
  const PIX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  // el cuerpo va en un iframe aislado (sin scripts): el correo no puede tocar el panel.
  // Se pinta UNA vez; las fotos se ponen después en su sitio (sin recargar el recuadro: no parpadea)
  // al abrir un correo se ve la última respuesta (su cabecera arriba; si es corta, el final del hilo con Reply)
  // y se vuelve a colocar si algo de arriba crece al cargar (fotos), mientras no lo hayas movido tú
  function mailScrollLast() {
    const box = $('#m-read'), arts = box ? box.querySelectorAll('.m-msg') : [];
    if (!box || arts.length < 2) return;
    const put = () => { const last = arts[arts.length - 1]; if (!last.isConnected) return -1; box.style.scrollBehavior = 'auto';
      box.scrollTop = last.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 8; box.style.scrollBehavior = ''; return box.scrollTop; };
    let at = put();
    [250, 700, 1500].forEach(ms => setTimeout(() => { if (at >= 0 && box.isConnected && Math.abs(box.scrollTop - at) < 2) at = put(); }, ms));
  }
  function fillFrames() {
    const t = mail.thread; if (!t || view !== 'mail') return;
    t.messages.forEach(x => Object.values(mailParsed(x).cids).forEach(c => { c.mid = x.id; }));
    const frames = $$('[data-mframe]'), wrap = $('.m-msgs');
    let pending = frames.filter(fr => fr.dataset.done !== visMsgs(t)[+fr.dataset.mframe]?.id).length;
    const ready = () => {
      if (--pending > 0 || !wrap || wrap.classList.contains('ready')) return;
      // el último mensaje arriba del todo, y luego se enseña todo de golpe (sin saltos)
      if (t.scrollLast) mailScrollLast();
      t.scrollLast = false; t.ready = true; wrap.classList.add('ready');
    };
    if (!pending) { if (t.scrollLast) mailScrollLast(); t.scrollLast = false; if (wrap) wrap.classList.add('ready'); return; }
    setTimeout(() => { pending = 1; ready(); }, 2500);   // por si un recuadro tarda: no se queda en blanco
    frames.forEach(fr => {
      const m = visMsgs(t)[+fr.dataset.mframe], b = mailParsed(m);
      if (fr.dataset.done === m.id) return;
      fr.dataset.done = m.id;
      let html = b.html || textHtml(b.text || '');
      // (seguridad) un correo no puede redirigir su recuadro a otra web ni cambiar adónde abren los enlaces
      html = html.replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, '').replace(/<base\b[^>]*>/gi, '');
      const imgs = [];
      html = html.replace(/cid:([^"' )>]+)/g, (x, id) => { const r = threadImg(t, b, id); if (!r) return x; imgs.push(r); return PIX.replace(';base64', `;hz=${imgs.length - 1};base64`); });
      fr.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data: blob:; style-src 'unsafe-inline' https:; font-src https: data:"><base target="_blank"><style>html,body{margin:0;background:#fafafa;color:#111}${mailInvert()}body{padding:16px;font:14px/1.5 Arial,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto!important}blockquote{margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex;color:#555}#QQMailBigAttach{display:none!important}</style>${html}`;
      // se prepara en cuanto está el texto (DOMContentLoaded), sin esperar a las fotos de internet del correo:
      // con «load» un newsletter con muchas fotos tardaba 2-5 s en enseñarse
      const setup = () => { if (fr.dataset.setup === m.id) return; fr.dataset.setup = m.id; try {
        const doc = fr.contentDocument, fit = () => { fr.style.height = Math.min(Math.max(doc.body.scrollHeight, doc.body.offsetHeight) + 4, 30000) + 'px'; };
        // hueco de cada foto con su forma desde el principio (no salta al llegar)
        const ph = [...doc.querySelectorAll('img')].filter(im => /;hz=\d+;/.test(im.getAttribute('src') || ''));
        ph.forEach(im => { const w = +im.getAttribute('width'), h = +im.getAttribute('height'); if (w && h) im.style.aspectRatio = `${w} / ${h}`; im.style.width = w ? `${w}px` : ''; });
        hideQuotes(doc, fit, b.files.length + b.links.length > 0);
        // líneas vacías al principio y al final (QQ Mail pone varias): fuera, sin huecos
        const shownEl = el => el.ownerDocument.defaultView.getComputedStyle(el).display !== 'none';
        const blank = el => shownEl(el) && !el.matches('.hz-more') && !el.textContent.trim() && !el.querySelector('img, video, table, hr, iframe, svg, button');
        for (const dir of ['firstElementChild', 'lastElementChild']) {
          const kids = [...doc.body.children].filter(el => shownEl(el) && el.tagName !== 'STYLE');
          if (dir === 'lastElementChild') kids.reverse();
          for (const el of kids) { if (!blank(el)) break; el.style.display = 'none'; }
        }
        // solo las fotos que se ven (lo citado y oculto se carga al abrirlo con «•••»)
        const shown = new Set();
        const load = () => ph.forEach(im => {
          if (im.dataset.hzOn || !im.getClientRects().length) return;
          im.dataset.hzOn = '1';
          const r = imgs[+im.getAttribute('src').match(/;hz=(\d+);/)[1]]; shown.add(r);
          r.p.then(x => { if (x) { im.src = x.url; im.addEventListener('load', fit, { once: true }); } });
        });
        // (el vigilante se apaga cuando el correo deja de estar en pantalla: antes seguían vivos, se acumulaban
        // y se disparaban cientos de veces por segundo en cualquier sección hasta recargar)
        load(); fit();
        const ro = new ResizeObserver(() => { if (!fr.isConnected || fr.contentDocument !== doc) { ro.disconnect(); return; } fit(); load(); });
        ro.observe(doc.body); frameRos.push([fr, ro]); dropFrameRos();
        mailImgBar(t, fr.closest('.m-msg'), [...shown], m);
      } catch { /* nada */ } ready(); };
      fr.onload = setup;
      const t0 = Date.now(), early = () => {
        if (fr.dataset.setup === m.id || !fr.isConnected) return;
        const d = fr.contentDocument;
        if (d && d.URL === 'about:srcdoc' && d.readyState !== 'loading' && d.body) setup();
        else if (Date.now() - t0 < 3000) setTimeout(early, 16);
      };
      early();
    });
  }
  // barra de adjuntos: «N images» (las fotos de dentro del correo, en un .zip) y «Download all»
  /* Vista previa de adjuntos: el PDF se dibuja como imagen con pdf.js (sin ejecutar nada del archivo) y las imágenes tal cual */
  const mailKind = f => /pdf/i.test(f.type || '') || /\.pdf$/i.test(f.name || '') ? 'pdf' : /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(f.type || '') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || '') ? 'img' : '';
  const mailPreviewable = f => !!mailKind(f) && (mailKind(f) !== 'pdf' || !!window.HZPDF);
  function saveBytes(bytes, name, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type: type || 'application/octet-stream' }));
    const a = document.createElement('a'); a.href = url; a.download = name || 'file'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30e3);
  }
  async function mailPreview(t, m, f) {
    const d = sheet(`<div class="sheet-head"><h2 class="mp-name">${esc(f.name)}</h2><span class="mp-btns"><button type="button" class="btn ghost sm" data-mp-dl disabled>⤓ Download</button><button type="button" class="btn ghost sm" data-mp-x>Close</button></span></div>
      <p class="muted sm-txt mp-info">${mailKind(f) === 'pdf' ? 'PDF' : 'Image'} · ${fmtSize(f.size)} · preview only, nothing is downloaded</p><div class="mp-body"><p class="muted">Loading…</p></div>`);
    d.classList.add('mp-sheet');
    d.addEventListener('close', () => d.classList.remove('mp-sheet'), { once: true });
    const bytes = b64uBytes(f.data || (await api('GET', `/api/mail/attachment/${t.id}/${m.id}/${f.id}`)).data);
    const body = d.querySelector('.mp-body'), dl = d.querySelector('[data-mp-dl]');
    if (!body) return;
    dl.disabled = false; dl.onclick = () => saveBytes(bytes, f.name, f.type);
    d.querySelector('[data-mp-x]').onclick = () => d.close();
    try {
      if (mailKind(f) === 'pdf') await window.HZPDF.render(body, bytes, { noNumbers: true, maxWidth: 820 });
      else { const url = URL.createObjectURL(new Blob([bytes], { type: f.type || 'image/png' })); body.innerHTML = `<img class="mp-img" src="${url}" alt="">`; d.addEventListener('close', () => URL.revokeObjectURL(url), { once: true }); }
    } catch (er) { body.innerHTML = `<p class="login-error">This file can’t be previewed (${esc(er.message || 'unknown format')}). You can still download it.</p>`; }
  }
  function mailImgBar(t, art, imgs, m) {
    const bar = art?.querySelector('.m-files'); if (!bar) return;
    bar.querySelectorAll('[data-mzip]').forEach(x => x.remove());
    const b = mailParsed(m), files = b.files.filter(f => !mailInline(b, f));
    m.zipImgs = imgs;
    const n = imgs.length, size = imgs.reduce((s, r) => s + (r.c.size || 0), 0);
    if (n) bar.insertAdjacentHTML('afterbegin', `<button type="button" class="m-file" data-mail="zip" data-mzip="img" title="Download the ${n === 1 ? 'image' : n + ' images'} in this email">⤓ ${n === 1 ? '1 image' : n + ' images'}${size ? ` <span class="muted">${fmtSize(size)}</span>` : ''}</button>`);
    if ((n ? 1 : 0) + files.length > 1) bar.insertAdjacentHTML('beforeend', `<button type="button" class="m-file m-all" data-mail="zip" data-mzip="all">⤓ Download all</button>`);
  }
  // .zip sin comprimir (las fotos y audios ya van comprimidos): un solo archivo con todo
  const CRC = (() => { const T = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; T[n] = c >>> 0; } return T; })();
  function makeZip(files) {
    const enc = new TextEncoder(), out = [], dir = [], d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name), by = f.bytes;
      let crc = -1; for (let i = 0; i < by.length; i++) crc = CRC[(crc ^ by[i]) & 255] ^ (crc >>> 8); crc = (crc ^ -1) >>> 0;
      const h = new DataView(new ArrayBuffer(30));
      [[0, 0x04034b50, 4], [4, 20], [6, 0x0800], [10, time], [12, date], [14, crc, 4], [18, by.length, 4], [22, by.length, 4], [26, name.length]].forEach(([o, v, s]) => s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
      const c = new DataView(new ArrayBuffer(46));
      [[0, 0x02014b50, 4], [4, 20], [6, 20], [8, 0x0800], [12, time], [14, date], [16, crc, 4], [20, by.length, 4], [24, by.length, 4], [28, name.length], [42, off, 4]].forEach(([o, v, s]) => s === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true));
      out.push(h.buffer, name, by); dir.push(c.buffer, name);
      off += 30 + name.length + by.length;
    }
    const size = dir.reduce((s, x) => s + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
    [[0, 0x06054b50, 4], [8, files.length], [10, files.length], [12, size, 4], [16, off, 4]].forEach(([o, v, s]) => s === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true));
    return new Blob([...out, ...dir, e.buffer], { type: 'application/zip' });
  }
  function saveBlob(blob, name) { const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60e3); }
  async function mailZip(t, m, all) {
    const b = mailParsed(m), names = new Set(), uniq = n => { let x = n, k = 2; while (names.has(x.toLowerCase())) x = n.replace(/(\.[^.]*)?$/, ` (${k++})$1`); names.add(x.toLowerCase()); return x; };
    const list = [];
    (m.zipImgs || []).forEach((r, i) => list.push({ name: /^[0-9a-f]{6,}@|^ii_|^image\d*\./i.test(r.name || '') || !r.name ? `Image ${String(i + 1).padStart(2, '0')}.${(r.c.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}` : r.name, get: async () => (await r.p)?.bytes }));
    if (all) b.files.filter(f => !mailInline(b, f)).forEach(f => list.push({ name: f.name, get: async () => b64uBytes(f.data || (await api('GET', `/api/mail/attachment/${t.id}/${m.id}/${f.id}`)).data) }));
    const files = [];
    for (const x of list) { const bytes = await x.get(); if (bytes) files.push({ name: uniq(x.name.replace(/[\\/:*?"<>|]/g, '_')), bytes }); }
    if (!files.length) throw new Error('Nothing to download.');
    const subj = ((m.payload?.headers || []).find(x => x.name.toLowerCase() === 'subject')?.value || 'Email').replace(/^(re|fwd?|回复|答复)\s*[:：]\s*/i, '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60);
    if (files.length === 1 && !all) saveBlob(new Blob([files[0].bytes]), files[0].name);
    else saveBlob(makeZip(files), `${subj} - ${all ? 'attachments' : 'images'}.zip`);
  }
  /* Lo citado de mensajes anteriores (Gmail, Outlook, Apple Mail, Yahoo, texto «On … wrote:») se oculta tras un botón «•••»
     que lo enseña. No se oculta si el correo no tiene nada más, ni un reenvío (Forwarded message). */
  function hideQuotes(doc, fit, hasAtt) {
    if (doc.body.dataset.hzq) return;
    doc.body.dataset.hzq = '1';
    let qs = [...doc.querySelectorAll('.gmail_quote, blockquote[type="cite"], .yahoo_quoted, .moz-cite-prefix, .hz-q, #divRplyFwdMsg, #appendonsend')];
    // QQ Mail: <article> que empieza por «原始邮件», o una línea «------ Original ------» y todo lo de debajo
    const qqLine = /^\s*-{4,}\s*(原始邮件|Original)\s*-{4,}\s*$/i;
    doc.querySelectorAll('article').forEach(a => { if (/^\s*(原始邮件|Original)/i.test(a.textContent)) qs.push(a); });
    const qqTail = [...doc.querySelectorAll('div, p')].find(d => qqLine.test(d.textContent.replace(/\u00a0/g, ' ')) && d.textContent.length < 80);
    if (qqTail) qs.push(qqTail);
    const WROTE = /(wrote|escribió|写道)\s*[:：]?\s*$/i;
    doc.querySelectorAll('blockquote').forEach(b => {
      const p = b.parentElement;
      // <div>On … wrote:<br><blockquote>…</blockquote></div> → todo el div
      if (p && p !== doc.body && /^\s*(?:(?:On|El)\b|在)/.test(p.textContent) && p.textContent.length - b.textContent.length < 300 && WROTE.test(p.textContent.slice(0, p.textContent.length - b.textContent.length).trim())) { qs.push(p); return; }
      // texto «On … wrote:» suelto justo antes del blockquote
      let n = b.previousSibling, att = null;
      while (n && (n.nodeName === 'BR' || !n.textContent.trim())) n = n.previousSibling;
      if (n && n.textContent.length < 300 && WROTE.test(n.textContent.trim())) {
        if (n.nodeType === 3) { const sp = doc.createElement('span'); n.before(sp); sp.appendChild(n); att = sp; } else att = n;
        qs.push(att);
      }
      if (att || b.matches('[type="cite"]')) qs.push(b);
    });
    qs = [...new Set(qs)].filter(q => !qs.some(o => o !== q && o.contains(q)));
    qs.sort((a, b) => a.compareDocumentPosition(b) & 4 ? -1 : 1);
    // Outlook: lo de debajo de «From: … Sent: …» también es citado
    const hidden = [];
    for (const q of qs) {
      if (/Forwarded message|Mensaje reenviado|Begin forwarded message/i.test(q.textContent.slice(0, 300))) continue;
      hidden.push(q);
      if (q.id === 'divRplyFwdMsg' || q.id === 'appendonsend' || q === qqTail) for (let n = q.nextElementSibling; n; n = n.nextElementSibling) hidden.push(n);
    }
    if (!hidden.length) return;
    // (la línea «On … wrote:» de Apple Mail va justo antes de su blockquote)
    for (const q of [...hidden]) { const pv = q.previousElementSibling; if (q.matches('blockquote[type="cite"]') && pv && /wrote:\s*$|escribió:\s*$/i.test(pv.textContent) && pv.textContent.length < 300) hidden.push(pv); }
    hidden.forEach(q => { q.dataset.hzHid = q.style.display || ''; q.style.display = 'none'; });
    if (!doc.body.innerText.trim() && !hasAtt) { hidden.forEach(q => { q.style.display = q.dataset.hzHid; }); return; }
    const st = doc.createElement('style');
    st.textContent = '.hz-more{display:inline-block;margin:8px 0;padding:0 8px;height:14px;line-height:6px;border:0;border-radius:7px;background:#e8eaed;color:#5f6368;font:bold 14px Arial,sans-serif;letter-spacing:1px;cursor:pointer}.hz-more:hover{background:#dadce0}';
    doc.head.appendChild(st);
    const btn = doc.createElement('button');
    btn.type = 'button'; btn.className = 'hz-more'; btn.textContent = '•••'; btn.title = 'Show quoted text'; btn.setAttribute('aria-label', 'Show quoted text');
    btn.addEventListener('click', () => { const show = hidden[0].style.display === 'none'; hidden.forEach(q => { q.style.display = show ? q.dataset.hzHid : 'none'; }); btn.title = show ? 'Hide quoted text' : 'Show quoted text'; fit(); });
    hidden[0].before(btn);
  }
  const visMsgs = t => { const v = mail.box === 'trash' ? t.messages : t.messages.filter(m => !m.labels.includes('TRASH')); return v.length ? v : t.messages; };
  const lastReal = t => [...t.messages].reverse().find(m => !m.labels.includes('DRAFT') && !m.labels.includes('TRASH')) || t.messages[t.messages.length - 1];
  // separar direcciones respetando comillas ("Doe, John" <x@y.com>)
  const splitAddrs = s => String(s || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(x => x.trim()).filter(Boolean);
  const b64uBytes = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  // el correo se empieza a pedir al pasar el ratón por encima (sin marcarlo como leído): al pulsar ya está
  function fetchThread(id) {
    const pre = mail.pre ||= {}, k = mail.list?.find(x => x.id === id)?.k || id;
    if (pre[id]?.k === k) return pre[id].p;
    const ks = Object.keys(pre); if (ks.length > 60) ks.slice(0, 20).forEach(x => delete pre[x]);
    const p = api('GET', `/api/mail/thread/${id}?peek=1`).catch(e => { if (pre[id]?.p === p) delete pre[id]; throw e; });
    pre[id] = { k, p };
    return p;
  }
  async function openThread(id) {
    mail.open = id; mail.thread = null; mail.threadErr = '';
    const row = mail.list?.find(x => x.id === id);
    const wasNew = !!row && mailNew(row);
    // «visto» (y leído en Gmail) en cuanto lo abres, no al acabar de cargar: si volvías atrás antes o cerrabas la app
    // (en el iPhone pasa mucho), no llegaba nunca y el correo salía otra vez como no abierto y sumaba en el contador
    if (row && !preview) {
      const wasUnread = !!row.unread;
      mailSeenMine(row, true); row.unread = false;
      if (wasNew) (wasUnread ? api('POST', '/api/mail/bulk', { ids: [id], act: 'read' }, true) : api('POST', `/api/mail/thread/${id}/seen`, null, true)).catch(() => {});
      if (wasNew && mail.info?.unread && mail.box === 'inbox') { mail.info.unread--; if (mail.info.counts) { mail.info.counts.inbox = mail.info.unread; if (mail.cat === 'primary' && mail.info.counts.primary > 0) mail.info.counts.primary--; } }
    }
    if (view === 'mail') { mailRender(); mailToTop(); }
    try {
      const t = structuredClone(await fetchThread(id));
      if (mail.open !== id) return;
      t.scrollLast = true; mail.thread = t;
      // leído: se marca aparte, sin esperar (en «Test» no)
      if (!preview && t.messages.some(m => m.labels.includes('UNREAD'))) { // (con las partes que Gmail dejó en otra conversación: así la respuesta separada tampoco se queda sin leer)
        const all = [id, ...(t.also || [])];
        api('POST', '/api/mail/bulk', { ids: all, act: 'read' }).catch(() => {}); t.messages.forEach(m => { m.labels = m.labels.filter(x => x !== 'UNREAD'); }); all.forEach(x => { delete mail.pre[x]; const r = mail.list?.find(y => y.id === x); if (r) r.unread = false; }); }
      // queda que lo has visto (los demás ven tu foto en ese correo)
      (t.also || []).forEach(x => api('POST', `/api/mail/thread/${x}/seen${mq('?')}`).then(r => { const o = mail.list?.find(y => y.id === x); if (o) o.seen_by = r.seen_by || []; }).catch(() => {}));   // y la parte separada
      api('POST', `/api/mail/thread/${id}/seen${mq('?')}`).then(r => { if (row) row.seen_by = r.seen_by || []; if (mail.thread?.id === id) { mail.thread.seen_by = r.seen_by || []; $$('.m-seenline').forEach(el => { el.outerHTML = mailSeenLine(mail.thread, el.classList.contains('m-seenend')); }); } }).catch(() => {});
      t.seen_by = row?.seen_by || [];
    } catch (e) {
      if (mail.open !== id) return;
      // Gmail ocupado un momento: se sigue cargando y se reintenta solo
      if (e.status === 429 || e.status >= 500 || e.status === 0) { setTimeout(() => { if (mail.open === id && !mail.thread) openThread(id); }, 4000); return; }
      mail.threadErr = e.message;
    }
    if (view === 'mail') { mailRender(); }
  }
  async function openDraft(id) {
    if (mailTest()) return;
    if ($('#m-composer') && !await askCloseComposer()) return;
    try {
      if (!mail.info) mail.info = await api('GET', '/api/mail/info' + mq('?'));
      const t = await fetchThread(id), d = [...t.messages].reverse().find(m => m.labels.includes('DRAFT'));
      if (!d) { openThread(id); return; }
      const hd = n => (d.payload?.headers || []).find(x => x.name.toLowerCase() === n)?.value || '', p = walkParts(d.payload);
      const real = t.messages.some(m => !m.labels.includes('DRAFT'));
      composeSheet(null, { row: id, to: hd('to'), cc: hd('cc'), subject: hd('subject'), html: p.html || textHtml(p.text || ''), draft: d.id, thread: real ? t.id : '', irt: hd('in-reply-to'), refs: hd('references'),
        files: p.files.map(f => ({ ...f, tid: t.id, mid: d.id })) });
    } catch (e) { toast(e.message); }
  }
  // acción sobre uno o varios correos
  const boxLab = () => mail.box.startsWith('L:') ? mail.box.slice(2) : '';
  // ¿el correo deja de estar en la carpeta que se ve?
  const mailLeaves = (act, label) => act === 'trash' || act === 'restore' || act === 'spam' || act === 'notspam'
    || (act === 'archive' && mail.box === 'inbox')
    || (act === 'move' && ((mail.box === 'inbox' && label !== 'INBOX') || (boxLab() && label !== boxLab())))
    || (act === 'unlabel' && boxLab() === label);
  async function mailBulk(ids, act, label) {
    if (!ids.length || busy || mailTest()) return;
    if (act === 'trash' && mail.box === 'trash') return;
    // lo abierto incluye partes de otra conversación (respuesta separada por Gmail): la acción va también a ellas
    if (mail.open && ids.includes(mail.open) && mail.thread?.also?.length) ids = [...new Set([...ids, ...mail.thread.also])];
    const api_act = act === 'restore' ? 'untrash' : act;
    try {
      busy = true;
      const r = await api('POST', '/api/mail/bulk', { ids, act: api_act, label, from: act === 'move' ? boxLab() : '' });
      ids.forEach(id => { if (mail.pre) delete mail.pre[id]; });
      const leaves = mailLeaves(act, label);
      if (leaves && mail.list) { mail.list = mail.list.filter(x => !ids.includes(x.id)); if (mail.off >= mail.list.length) mail.off = Math.max(0, mail.off - (mail.fit || 25)); }
      else if (mail.list) for (const x of mail.list) if (ids.includes(x.id)) { if (act === 'read') { x.unread = false; mailSeenMine(x, true); } if (act === 'unread') { x.unread = true; mailSeenMine(x, false); } if (act === 'label') x.labels = [...new Set([...(x.labels || []), label])]; if (act === 'unlabel') x.labels = (x.labels || []).filter(l => l !== label); if (act === 'move') x.labels = [...new Set([...(x.labels || []).filter(l => l !== boxLab()), label])].filter(l => /^Label_/.test(l)); }
      if (mail.open && ids.includes(mail.open)) {
        if (leaves || act === 'unread') { mail.open = null; mail.thread = null; }
        else if (mail.thread) mail.thread.messages.forEach(m => { if (act === 'label') m.labels = [...new Set([...m.labels, label])]; if (act === 'unlabel') m.labels = m.labels.filter(l => l !== label); if (act === 'read') m.labels = m.labels.filter(l => l !== 'UNREAD'); if (act === 'archive') m.labels = m.labels.filter(l => l !== 'INBOX'); if (act === 'move') m.labels = [...new Set([...m.labels.filter(l => l !== boxLab() && (label === 'INBOX' || l !== 'INBOX')), label])]; });
      }
      if (leaves) mail.sel = new Set([...mail.sel].filter(id => !ids.includes(id)));
      const word = { archive: 'Archived', trash: 'Moved to trash', restore: 'Restored', spam: 'Reported as spam', notspam: 'Moved to Inbox', read: 'Marked as read', unread: 'Marked as unread', move: 'Moved', label: 'Label added', unlabel: 'Label removed' }[act] || 'Done';
      toast(`${word}${r.done > 1 ? ` (${r.done})` : ''}`);
      const y = $('#m-read')?.scrollTop || 0;
      busy = false; mailRender(); refreshMailInfo();
      if (y && $('#m-read')) $('#m-read').scrollTop = y;
    } catch (e) { busy = false; toast(e.message); }
  }
  // ---- escribir: editor con formato, firma de Gmail, plantillas; el navegador monta el correo (RFC 822) ----
  function composeSheet(kind, preset) {
    const t = mail.thread, info = mail.info || {};
    let to = '', cc = '', subject = '', quote = '', files = [];
    if (kind && t) {
      const m = lastReal(t), hd = n => (m.payload?.headers || []).find(x => x.name.toLowerCase() === n)?.value || '';
      const subj = hd('subject');
      const ours = a => /@horizonrcrds\.com$/i.test(a) || (info.me && a.toLowerCase() === info.me.toLowerCase());
      if (kind === 'forward') subject = /^fwd?:/i.test(subj) ? subj : 'Fwd: ' + subj;
      else {
        subject = /^re:/i.test(subj) ? subj : 'Re: ' + subj;
        const sentByUs = m.labels.includes('SENT') || ours(mailAddr(hd('from')));
        to = sentByUs ? hd('to') : (hd('reply-to') || hd('from'));
        if (kind === 'replyall') {
          const all = [hd('to'), hd('cc')].join(',').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(x => x.trim()).filter(Boolean);
          cc = all.filter(a => !ours(mailAddr(a)) && mailAddr(a).toLowerCase() !== mailAddr(to).toLowerCase()).join(', ');
        }
      }
      quote = kind; files = kind === 'forward' ? (m.parsed || walkParts(m.payload)).files.map(f => ({ ...f, tid: t.id, mid: m.id })) : [];
    }
    if (preset) { to = preset.to ?? to; subject = preset.subject ?? subject; cc = preset.cc ?? cc; if (preset.files) files = preset.files; }
    mail.compose = { kind, t: kind ? t : null, preset: preset || null, files: files.map(f => ({ ...f, fromMail: true })) };
    const sig = info.signature ? cleanHtml(info.signature) : '';
    const tb = (cmd, label, html) => `<button type="button" class="m-tb" data-mfmt="${cmd}" title="${label}" aria-label="${label}">${html}</button>`;
    const title = kind === 'forward' ? 'Forward' : kind ? 'Reply' : 'New Message';
    let d = $('#m-composer');
    if (!d) { d = document.createElement('section'); d.id = 'm-composer'; d.className = 'm-composer'; d.setAttribute('aria-label', 'Compose email'); document.body.appendChild(d); }
    d.className = 'm-composer';
    d.innerHTML = `
      <header class="m-chead" data-mail="cbar"><b>${esc(title)}${subject && kind ? ` <span>· ${esc(subject)}</span>` : ''}</b>
        <span class="m-cbtns"><button type="button" data-mail="cmin" title="Minimize" aria-label="Minimize">▁</button><button type="button" data-mail="cmax" title="Full screen" aria-label="Full screen">⤢</button><button type="button" data-mail="cclose" title="Close" aria-label="Close">✕</button></span></header>
      <form class="m-compose" id="m-compose" novalidate>
        <div class="m-crow"><span>From</span><b>${esc(info.name || 'HORIZON RCRDS')} <span class="muted">&lt;${esc(info.from || '')}&gt;</span></b></div>
        <label class="m-crow"><span>To</span><input id="mc-to" name="to" value="${esc(to)}" autocomplete="off" spellcheck="false" placeholder="name@email.com"></label>
        ${cc ? `<label class="m-crow"><span>Cc</span><input id="mc-cc" name="cc" value="${esc(cc)}" autocomplete="off" spellcheck="false"></label>` : '<input type="hidden" name="cc" value="">'}
        <label class="m-crow"><span>Subject</span><input id="mc-subj" name="subject" value="${esc(subject)}" maxlength="200" autocomplete="off"></label>
        <div class="m-cbody">
          <div class="m-editor" id="mc-body" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message">${preset?.html ? cleanHtml(preset.html) : ''}</div>
          ${sig ? `<label class="m-sigsw"><input type="checkbox" id="mc-sig" checked> Signature</label><div class="m-sig" id="mc-sigbox">${sig}</div>` : ''}
          <div class="m-attach" id="mc-files">${composeFiles()}</div>
        </div>
        <p class="ed-error" role="alert" hidden></p>
        <div class="m-toolbar">${tb('bold', 'Bold', '<b>B</b>')}${tb('italic', 'Italic', '<i>I</i>')}${tb('underline', 'Underline', '<u>U</u>')}${tb('strikeThrough', 'Strikethrough', '<s>S</s>')}<span class="m-tbsep"></span>${tb('insertUnorderedList', 'Bulleted list', '•≡')}${tb('insertOrderedList', 'Numbered list', '1≡')}${tb('createLink', 'Link', mico('link'))}${tb('removeFormat', 'Clear formatting', 'T̸')}</div>
        <div class="m-cfoot"><button type="submit" class="btn primary m-send">Send</button><label class="m-tb" for="mc-file" title="Attach files">⎘ <span>Attach</span></label><input type="file" id="mc-file" class="sr-only" multiple>
          <div class="m-tplwrap"><button type="button" class="m-tb m-tplbtn" data-mail="tpl" aria-haspopup="true" aria-expanded="false">${mico('template')}<span>Templates</span></button><div class="m-tplmenu" id="mc-tplmenu" hidden></div></div>
          <button type="button" class="m-tb m-discard" data-mail="cclose" title="Discard" aria-label="Discard">${mico('trash')}</button></div>
      </form>`;
    setTimeout(() => (to ? $('#mc-body') : $('#mc-to'))?.focus(), 0);
  }
  const composerDirty = () => { const d = $('#m-composer'); return !!d && (!!$('#mc-body')?.textContent.trim() || (mail.compose?.files || []).some(f => f.file)); };
  function closeComposer() { $('#m-composer')?.remove(); mail.compose = null; }
  async function askCloseComposer() { if (composerDirty() && !await confirmBox('Discard this email?', 'Discard')) return false; closeComposer(); return true; }
  const composeFiles = () => (mail.compose?.files || []).map((f, i) => `<span class="m-chip">${esc(f.name)} <span class="muted">${fmtSize(f.size)}</span><button type="button" data-mail="unattach" data-i="${i}" aria-label="Remove">✕</button></span>`).join('');
  // plantillas
  let mailTpls = null;
  async function tplMenu(mode = 'list') {
    const menu = $('#mc-tplmenu'); if (!menu) return;
    menu.hidden = false; $('.m-tplbtn')?.setAttribute('aria-expanded', 'true');
    if (mode === 'save') {
      menu.innerHTML = `<div class="m-tplsave"><input id="mc-tplname" placeholder="Template name" maxlength="80" value="${esc($('#mc-subj')?.value || '')}" autocomplete="off"><button type="button" class="btn primary sm" data-mtpl="dosave">Save</button></div><p class="muted sm-txt">Saves the subject and message (not the signature). Same name = replaces it.</p>`;
      setTimeout(() => $('#mc-tplname')?.select(), 0); return;
    }
    if (mode === 'gmail') {
      menu.innerHTML = '<p class="muted sm-txt">Loading your Gmail drafts…</p>';
      try {
        const r = await api('GET', '/api/mail/drafts'); mail.drafts = r.drafts;
        menu.innerHTML = `<p class="m-tplh">Gmail drafts <span class="muted">· click one to save it as a template</span></p>${r.drafts.length ? r.drafts.map((d, i) => `<button type="button" class="m-tplit" data-mtplimp="${i}"><b>${esc(d.subject || '(no subject)')}</b><span class="muted">${esc(d.snippet.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').slice(0, 70))}</span></button>`).join('') : '<p class="muted sm-txt">No drafts in Gmail. Open a template in Gmail, save it as a draft, then try again.</p>'}<button type="button" class="m-tplit back" data-mtpl="list">← Templates</button>`;
      } catch (e) { menu.innerHTML = `<p class="login-error">${esc(e.message)}</p><button type="button" class="m-tplit back" data-mtpl="list">← Templates</button>`; }
      return;
    }
    if (!mailTpls) { menu.innerHTML = '<p class="muted sm-txt">Loading…</p>'; try { mailTpls = (await api('GET', '/api/mail/templates')).templates; } catch (e) { menu.innerHTML = `<p class="login-error">${esc(e.message)}</p>`; return; } }
    menu.innerHTML = `${mailTpls.length ? mailTpls.map(t => `<div class="m-tplrow"><button type="button" class="m-tplit" data-mtpluse="${esc(t.id)}"><b>${esc(t.name)}</b>${t.subject ? `<span class="muted">${esc(t.subject)}</span>` : ''}</button><button type="button" class="m-tpldel" data-mtpldel="${esc(t.id)}" title="Delete template" aria-label="Delete template">✕</button></div>`).join('') : '<p class="muted sm-txt">No templates yet.</p>'}
      <div class="m-tplfoot"><button type="button" class="m-tplit" data-mtpl="save">＋ Save this email as a template</button><button type="button" class="m-tplit" data-mtpl="gmail">⇩ Import from Gmail</button></div>`;
  }
  const closeTpl = () => { const m = $('#mc-tplmenu'); if (m) m.hidden = true; $('.m-tplbtn')?.setAttribute('aria-expanded', 'false'); };
  function useTpl(t) {
    const ed = $('#mc-body'), subj = $('#mc-subj');
    if (subj && !subj.value.trim() && t.subject) subj.value = t.subject;
    const html = cleanHtml(t.html);
    if (!ed.textContent.trim()) ed.innerHTML = html; else ed.insertAdjacentHTML('beforeend', html);
    closeTpl(); ed.focus();
  }
  const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s).replace(/.{76}/g, '$&\r\n'); };
  const utf8 = s => new TextEncoder().encode(s);
  const encWord = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...utf8(s)))}?=`;
  // nombre del destinatario: entre comillas si lleva comas u otros signos (si no, «Doe, John» serían dos direcciones)
  const qName = n => /^[\x20-\x7e]*$/.test(n) ? (/[(),.:;<>@\[\]\\"]/.test(n) ? `"${n.replace(/[\\"]/g, '\\$&')}"` : n) : encWord(n);
  const encAddrs = s => String(s || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(x => x.trim()).filter(Boolean).map(a => { const m = a.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>$/); return m && m[1] ? `${qName(m[1])} <${m[2]}>` : a; }).join(', ');
  async function sendMail(form) {
    const box = form.querySelector('.ed-error'); box.hidden = true;
    const v = n => form.elements[n].value.trim(), c = mail.compose, t = c.kind ? c.t : null, info = mail.info;
    const bad = [...splitAddrs(v('to')), ...splitAddrs(v('cc'))].map(x => mailAddr(x)).filter(Boolean).find(a => !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(a));
    if (!v('to')) { box.textContent = 'Add who it goes to.'; box.hidden = false; form.elements.to.focus(); return; }
    if (bad) { box.textContent = `“${bad}” is not a valid email.`; box.hidden = false; return; }
    // sin asunto, el servidor que envía como contact@ lo devuelve («550 Missing subject»): Gmail lo daba por enviado y no llegaba
    if (!v('subject')) { box.textContent = 'Add a subject: emails without one are bounced and never arrive.'; box.hidden = false; form.elements.subject.focus(); return; }
    const total = c.files.reduce((a, f) => a + (f.size || 0), 0);
    if (total > 12 * 1048576) { box.textContent = 'Attachments can be up to 12 MB in total.'; box.hidden = false; return; }
    const btn = form.querySelector('[type=submit]'); busyOn(form, btn, 'Sending…');
    try {
      const last = t ? lastReal(t) : null, hd = n => (last?.payload?.headers || []).find(x => x.name.toLowerCase() === n)?.value || '';
      const ed = $('#mc-body'), sigOn = $('#mc-sig')?.checked, sigBox = $('#mc-sigbox');
      let html = `<div style="font:14px/1.55 Arial,sans-serif">${cleanHtml(ed.innerHTML)}${sigOn && sigBox ? `<br><div class="gmail_signature">-- <br>${sigBox.innerHTML}</div>` : ''}</div>`;
      let text = ed.innerText.trim() + (sigOn && sigBox ? `\n\n-- \n${sigBox.innerText.trim()}` : '');
      if (last) {
        const p = last.parsed || walkParts(last.payload), orig = p.html || textHtml(p.text || ''), when = new Date(last.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
        if (c.kind === 'forward') { html += `<br><div>---------- Forwarded message ---------<br>From: ${esc(hd('from'))}<br>Date: ${esc(when)}<br>Subject: ${esc(hd('subject'))}<br>To: ${esc(hd('to'))}<br><br>${orig}</div>`; text += `\n\n---------- Forwarded message ---------\nFrom: ${hd('from')}\nDate: ${when}\nSubject: ${hd('subject')}\n\n${p.text || ''}`; }
        else { html += `<br><div class="gmail_quote">On ${esc(when)}, ${esc(hd('from'))} wrote:<br><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${orig}</blockquote></div>`; text += `\n\nOn ${when}, ${hd('from')} wrote:\n` + (p.text || '').split('\n').map(l => '> ' + l).join('\n'); }
      }
      const B = 'hzm' + Math.random().toString(36).slice(2), A = 'hza' + Math.random().toString(36).slice(2), L = [];
      L.push(`From: ${encWord(info.name || 'HORIZON RCRDS')} <${info.from}>`, `To: ${encAddrs(v('to'))}`);
      if (v('cc')) L.push(`Cc: ${encAddrs(v('cc'))}`);
      L.push(`Subject: ${encWord(v('subject'))}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomUUID()}@horizonrcrds.com>`);
      if (last && c.kind !== 'forward') { const mid = hd('message-id'); if (mid) { L.push(`In-Reply-To: ${mid}`, `References: ${[hd('references'), mid].filter(Boolean).join(' ')}`); } }
      else if (c.preset?.irt) L.push(`In-Reply-To: ${c.preset.irt.replace(/[\r\n]/g, '')}`, `References: ${(c.preset.refs || c.preset.irt).replace(/[\r\n]/g, '')}`);
      L.push('MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${B}"`, '', `--${B}`, `Content-Type: multipart/alternative; boundary="${A}"`, '',
        `--${A}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(utf8(text)),
        `--${A}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(utf8(html)), `--${A}--`);
      for (const f of c.files) {
        const bytes = f.file ? new Uint8Array(await f.file.arrayBuffer()) : f.data ? b64uBytes(f.data) : b64uBytes((await api('GET', `/api/mail/attachment/${f.tid}/${f.mid}/${f.id}`)).data);
        const nm = encWord(f.name).replace(/"/g, '');
        L.push(`--${B}`, `Content-Type: ${f.type || 'application/octet-stream'}; name="${nm}"`, `Content-Disposition: attachment; filename="${nm}"`, 'Content-Transfer-Encoding: base64', '', b64(bytes));
      }
      L.push(`--${B}--`, '');
      const tid = t ? t.id : c.preset?.thread || '';
      await authFetch(`/api/mail/send${tid ? '?thread=' + encodeURIComponent(tid) : ''}`, { method: 'POST', headers: { 'Content-Type': 'message/rfc822' }, body: L.join('\r\n') });
      busyOff(form); closeComposer(); toast('Email sent');
      if (c.preset?.draft) { await api('POST', '/api/mail/draft-delete', { msg: c.preset.draft }).catch(() => {}); if (mail.box === 'drafts') { if (mail.list) mail.list = mail.list.filter(x => x.id !== c.preset.row); mailRender(); loadMail(); } refreshMailInfo(); }
      if (t && mail.pre) delete mail.pre[t.id];
      if (t && mail.open === t.id) openThread(t.id);
      if (mail.box === 'sent' || !t) { mail.list = null; loadMail(); }
    } catch (e) { busyOff(form); if (e.status === 401) { logout(e.message); return; } box.textContent = e.message; box.hidden = false; }
  }
  function mailPhone() { return matchMedia('(max-width: 760px)').matches; }
  // teléfono: al abrir un correo la página baja hasta la caja para que se lea a pantalla completa
  function mailToTop() { const w = $('#m-wrap'); if (!w || !mailPhone()) return; const y = w.getBoundingClientRect().top + scrollY - ($('.top')?.offsetHeight || 0) - 6; if (Math.abs(scrollY - y) > 4) scrollTo({ top: y, behavior: 'smooth' }); }
  function sizeMail() {
    const w = $('#m-wrap'); if (!w || view !== 'mail') return;
    // en el teléfono la caja ocupa toda la pantalla bajo la barra de arriba (el título y el buscador se quedan encima al bajar)
    const bar = mailPhone() ? $('.top')?.offsetHeight || 0 : -1;
    const h = bar >= 0 ? Math.max(360, innerHeight - bar - 12) : Math.max(360, innerHeight - (w.getBoundingClientRect().top + scrollY) - 26);   // mismo margen abajo que arriba
    w.style.height = h + 'px';
    const n = $('.m-nav'); if (n) n.style.maxHeight = h + 'px';
  }
  setInterval(() => { if (view === 'mail' && !document.hidden && mail.list && !mail.loading && !mail.open && !mail.off && !mail.sel.size && !mail.err && canMail()) loadMail(); }, 60e3);
  let fitT = 0;
  addEventListener('resize', () => { sizeMail(); clearTimeout(fitT); fitT = setTimeout(fitMail, 100); });
  document.addEventListener('click', async e => {
    if (view !== 'mail' && !e.target.closest('#m-composer')) return;
    // formato del editor
    const fmt = e.target.closest('[data-mfmt]');
    if (fmt) {
      e.preventDefault(); const cmd = fmt.dataset.mfmt; $('#mc-body').focus();
      if (cmd === 'createLink') { const u = prompt('Link (https://…)', 'https://'); if (u && /^(https?:\/\/|mailto:)/i.test(u.trim())) document.execCommand('createLink', false, u.trim()); }
      else document.execCommand(cmd, false, null);
      return;
    }
    // plantillas
    if (e.target.closest('[data-mail="tpl"]')) { const m = $('#mc-tplmenu'); if (m && !m.hidden) closeTpl(); else tplMenu(); return; }
    const tp = e.target.closest('[data-mtpl]');
    if (tp) {
      const mode = tp.dataset.mtpl;
      if (mode === 'dosave') {
        if (mailTest()) return;
        const name = $('#mc-tplname').value.trim(); if (!name) { $('#mc-tplname').focus(); return; }
        try { mailTpls = (await api('POST', '/api/mail/templates', { name, subject: $('#mc-subj').value.trim(), html: cleanHtml($('#mc-body').innerHTML) })).templates; toast('Template saved'); tplMenu(); } catch (er) { toast(er.message); }
      } else tplMenu(mode);
      return;
    }
    const tu = e.target.closest('[data-mtpluse]');
    if (tu) { const t = mailTpls?.find(x => x.id === tu.dataset.mtpluse); if (t) useTpl(t); return; }
    const td = e.target.closest('[data-mtpldel]');
    if (td) {
      if (mailTest()) return;
      const t = mailTpls?.find(x => x.id === td.dataset.mtpldel); if (!t) return;
      if (!await confirmBox(`Delete the template “${t.name}”?`, 'Delete')) return;
      try { mailTpls = (await api('DELETE', `/api/mail/templates?id=${encodeURIComponent(t.id)}`)).templates; tplMenu(); } catch (er) { toast(er.message); }
      return;
    }
    const ti = e.target.closest('[data-mtplimp]');
    if (ti) {
      if (mailTest()) return;
      const d = mail.drafts?.[+ti.dataset.mtplimp]; if (!d) return;
      const p = walkParts(d.payload), html = p.html || textHtml(p.text || '');
      const base = (d.subject || 'Template').slice(0, 70), taken = new Set((mailTpls || []).map(x => x.name.toLowerCase()));
      let name = base; for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i})`;
      try { mailTpls = (await api('POST', '/api/mail/templates', { name, subject: d.subject, html: cleanHtml(html) })).templates; toast(`“${name}” saved as a template`); useTpl(mailTpls.find(x => x.name === name) || mailTpls[mailTpls.length - 1]); } catch (er) { toast(er.message); }
      return;
    }
    if (!e.target.closest('.m-tplwrap')) closeTpl();
    if (view !== 'mail') return;
    // casillas
    const ck = e.target.closest('[data-msel]');
    if (ck) { if (ck.checked) mail.sel.add(ck.dataset.msel); else mail.sel.delete(ck.dataset.msel); mailRender(); return; }
    const ca = e.target.closest('[data-mselall]');
    if (ca) { mail.sel = ca.checked ? new Set(mailShown().map(x => x.id)) : new Set(); mailRender(); return; }
    if (e.target.closest('.m-ck, .m-move')) return;
    const bk = e.target.closest('[data-mbulk]');
    if (bk) {
      const ids = mail.open ? [mail.open] : [...mail.sel], act = bk.dataset.mbulk;
      if (act === 'trash' && ids.length > 1 && !await confirmBox(`Move ${ids.length} emails to the Gmail trash? (They can be restored for 30 days.)`, 'Move to trash')) return;
      mailBulk(ids, act); return;
    }
    const ul = e.target.closest('[data-munlabel]');
    if (ul && mail.thread) { mailBulk([mail.thread.id], 'unlabel', ul.dataset.munlabel); return; }
    // estrella en la lista: marcar / desmarcar sin abrir el correo
    const st = e.target.closest('[data-mstar]');
    if (st) {
      if (mailTest()) return;
      const row = mail.list?.find(x => x.id === st.dataset.mstar); if (!row) return;
      const on = !row.starred; row.starred = on;
      st.classList.toggle('on', on); st.textContent = on ? '★' : '☆'; st.title = on ? 'Unstar' : 'Star'; st.setAttribute('aria-label', st.title); st.setAttribute('aria-pressed', String(on));
      try {
        await api('POST', `/api/mail/thread/${row.id}/${on ? 'star' : 'unstar'}`); if (mail.pre) delete mail.pre[row.id];
        if (!on && mail.box === 'starred') { mail.list = mail.list.filter(x => x.id !== row.id); if (mail.off >= mail.list.length) mail.off = Math.max(0, mail.off - (mail.fit || 25)); mailRender(); }
      } catch (er) { row.starred = !on; mailRender(); toast(er.message); }
      return;
    }
    const cat = e.target.closest('[data-mcat]');
    if (cat) { mail.cat = cat.dataset.mcat; mail.off = 0; mail.list = null; mailRender(); loadMail(); return; }
    const bx = e.target.closest('[data-mbox]');
    if (bx) { mail.box = bx.dataset.mbox; mail.off = 0; mail.list = null; mail.open = null; mail.thread = null; mail.sel = new Set(); mailRender(); loadMail(); return; }
    const row = e.target.closest('[data-mth]');
    if (row) { if (mail.box === 'drafts') { openDraft(row.dataset.mth); return; } if (mail.open !== row.dataset.mth) openThread(row.dataset.mth); return; }
    const b = e.target.closest('[data-mail]');
    if (!b) return;
    const act = b.dataset.mail, t = mail.thread;
    if (['compose', 'reply', 'replyall', 'forward', 'star', 'important'].includes(act) && mailTest()) return;
    if (act === 'refresh') { if (mail.loading) return; loadMail(); refreshMailInfo(); mailRender(); return; }
    if (act === 'cmin' || (act === 'cbar' && $('#m-composer')?.classList.contains('min') && !e.target.closest('button'))) { const d = $('#m-composer'); d?.classList.toggle('min'); d?.classList.remove('max'); return; }
    if (act === 'cmax') { const d = $('#m-composer'); d?.classList.toggle('max'); d?.classList.remove('min'); return; }
    if (act === 'cclose') { askCloseComposer(); return; }
    if ((act === 'compose' || act === 'reply' || act === 'replyall' || act === 'forward') && $('#m-composer') && !await askCloseComposer()) return;
    if ((act === 'compose' || act === 'reply' || act === 'replyall' || act === 'forward') && !mail.info) { try { mail.info = await api('GET', '/api/mail/info' + mq('?')); } catch (er) { toast(er.message); return; } }
    if (act === 'compose') return composeSheet(null);
    if (act === 'reply' || act === 'replyall' || act === 'forward') return t && composeSheet(act);
    if (act === 'close') { mail.open = null; mail.thread = null; mail.threadErr = ''; mailRender(); return; }
    if (act === 'prev' || act === 'next') {
      const fit = mail.fit || 25; mail.sel = new Set();
      if (act === 'prev') { mail.off = Math.max(0, mail.off - fit); mailRender(); return; }
      if (mail.off + fit < mail.list.length) { mail.off += fit; mailRender(); return; }
      if (mail.next && !mail.loading) { mail.off += fit; loadMail(true); mailRender(); }
      return;
    }
    if (act === 'toggle') { if (e.target.closest('a, button')) return; const art = b.closest('[data-mmsg]'), m = visMsgs(t)[+art.dataset.mmsg]; m.closedUi = !m.closedUi; art.classList.toggle('open', !m.closedUi); return; }
    if (act === 'zip') { const m = visMsgs(t)[+b.closest('[data-mmsg]').dataset.mmsg], old = b.innerHTML; b.disabled = true; b.textContent = 'Preparing…'; try { await mailZip(t, m, b.dataset.mzip === 'all'); } catch (er) { toast(er.message); } b.disabled = false; b.innerHTML = old; return; }
    if (act === 'unattach') { mail.compose.files.splice(+b.dataset.i, 1); $('#mc-files').innerHTML = composeFiles(); return; }
    if (act === 'file') {
      const [i, j] = b.dataset.mfile.split(':').map(Number), m = visMsgs(t)[i], f = m.parsed.files[j];
      try {
        // PDF e imágenes: vista previa dentro del panel (nada se descarga); lo demás, se descarga como siempre
        if (mailPreviewable(f)) { await mailPreview(t, m, f); return; }
        const data = f.data || (await api('GET', `/api/mail/attachment/${t.id}/${m.id}/${f.id}`)).data;
        saveBytes(b64uBytes(data), f.name, f.type);
      } catch (er) { toast(er.message); }
      return;
    }
    if (!t) return;
    if (act === 'star' || act === 'important') {
      const lab = act === 'star' ? 'STARRED' : 'IMPORTANT', on = !t.messages.some(m => m.labels.includes(lab));
      const op = act === 'star' ? (on ? 'star' : 'unstar') : (on ? 'important' : 'unimportant');
      try {
        await api('POST', `/api/mail/thread/${t.id}/${op}`); if (mail.pre) delete mail.pre[t.id];
        t.messages.forEach(m => { m.labels = on ? [...m.labels, lab] : m.labels.filter(x => x !== lab); });
        const row = mail.list?.find(x => x.id === t.id); if (row && act === 'star') row.starred = on;
        const ra = $('.m-ract'); if (ra) ra.outerHTML = mailActions();
      } catch (er) { toast(er.message); }
    }
  });
  // ---- menú de clic derecho en la lista de correos (como Gmail); Shift + clic derecho = el del navegador ----
  // ---- correo nuevo (Primary, sin leer): la lista y el número se ponen al día solos (sin tarjeta en pantalla) ----
  let mailKnown = null;
  async function checkNewMail() {
    if (!auth || preview || !canMail() || document.hidden) return;
    try {
      const r = await api('GET', '/api/mail/new'), list = (r.threads || []).filter(t => !t.mine);
      if (!mailKnown) { mailKnown = new Set(list.map(t => t.k)); return; }
      const fresh = list.filter(t => !mailKnown.has(t.k) && Date.now() - t.at < 30 * 60e3);
      list.forEach(t => mailKnown.add(t.k));
      if (!fresh.length) return;
      if (view === 'mail' && mail.list && !mail.open && !mail.off && !mail.sel.size && !mail.loading) loadMail();
      refreshMailInfo();
    } catch { /* sin aviso */ }
  }
  setInterval(checkNewMail, 30e3); setTimeout(checkNewMail, 4000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkNewMail(); });
  const ctxClose = () => { $('#m-ctx')?.remove(); $$('.mrow.ctx').forEach(r => r.classList.remove('ctx')); $$('.m-lmenu.open').forEach(b => b.classList.remove('open')); };
  document.addEventListener('contextmenu', e => {
    const row = view === 'mail' && !e.shiftKey && e.target.closest?.('.mrow[data-mth]');
    ctxClose();
    if (!row) return;
    const id = row.dataset.mth, t = mail.list?.find(x => x.id === id); if (!t) return;
    e.preventDefault();
    const ids = mail.sel.has(id) && mail.sel.size > 1 ? [...mail.sel] : [id], many = ids.length > 1, box = mail.box;
    const labs = mail.info?.labels || [], who = mailWho(t.from), addr = mailAddr(t.from);
    const it = (act, icon, label, l = '') => `<button type="button" role="menuitem" data-mctx="${act}"${l ? ` data-l="${esc(l)}"` : ''}>${icon}<span>${esc(label)}</span></button>`;
    const sub = (icon, label, items) => items ? `<div class="mx-sub" role="none"><button type="button" role="menuitem" aria-haspopup="menu">${mico(icon)}<span>${label}</span><i aria-hidden="true">›</i></button><div class="mx-menu mx-side" role="menu">${items}</div></div>` : '';
    const dot = l => `<i class="m-ldot" style="--c:${esc(l.color || '#8b8f98')}"></i>`;
    const parts = [];
    if (!many && box !== 'drafts') parts.push(it('reply', mico('reply'), 'Reply') + it('replyall', mico('replyall'), 'Reply all') + it('forward', mico('forward'), 'Forward'));
    let acts = box === 'trash' ? it('restore', mico('restore'), 'Restore')
      : box === 'spam' ? it('notspam', mico('notspam'), 'Not spam') + it('trash', mico('trash'), 'Delete')
      : (box === 'inbox' || box.startsWith('L:') ? it('archive', mico('archive'), 'Archive') : '') + it('trash', mico('trash'), 'Delete') + it('spam', mico('spam'), 'Report spam');
    acts += ids.some(x => { const r = mail.list.find(y => y.id === x); return r && mailNew(r); }) ? it('read', mico('read'), 'Mark as read') : it('unread', mico('unread'), 'Mark as unread');
    if (!many) acts += it('star', mico('starred'), t.starred ? 'Remove star' : 'Add star');
    parts.push(acts);
    if (box !== 'trash' && box !== 'spam') parts.push(sub('move', 'Move to', (box !== 'inbox' ? it('move', mico('inbox'), 'Inbox', 'INBOX') : '') + labs.map(l => it('move', dot(l), l.name, l.id)).join(''))
      + sub('label', 'Label as', labs.map(l => it('label', dot(l), l.name, l.id)).join('')));
    const toBox = box === 'sent' || box === 'drafts';
    if (!many && addr) parts.push(it('from', mico('search'), `Find emails ${toBox ? 'to' : 'from'} ${who}`));
    const m = document.createElement('div');
    m.id = 'm-ctx'; m.className = 'mx-menu'; m.setAttribute('role', 'menu');
    m.innerHTML = parts.filter(Boolean).join('<hr>');
    document.body.appendChild(m); row.classList.add('ctx');
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(e.clientX, innerWidth - w - 8)) + 'px';
    m.style.top = Math.max(8, e.clientY + h > innerHeight - 8 ? innerHeight - h - 8 : e.clientY) + 'px';
    if (e.clientX + w * 2 > innerWidth) m.classList.add('mx-left');
    // submenú: que no se salga por abajo
    m.addEventListener('mouseover', ev => { const sd = ev.target.closest('.mx-sub')?.querySelector('.mx-side'); if (!sd || sd.dataset.ok) return; sd.dataset.ok = '1'; const r = sd.getBoundingClientRect(); if (r.bottom > innerHeight - 8) sd.style.top = (innerHeight - 8 - r.bottom - 6) + 'px'; });
    m.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-mctx]'); if (!b) return;
      const act = b.dataset.mctx; ctxClose();
      if (act === 'reply' || act === 'replyall' || act === 'forward') {
        if (mailTest()) return;
        if ($('#m-composer') && !await askCloseComposer()) return;
        if (!mail.info) { try { mail.info = await api('GET', '/api/mail/info' + mq('?')); } catch (er) { toast(er.message); return; } }
        if (mail.open !== id || !mail.thread) await openThread(id);
        if (mail.thread?.id === id) composeSheet(act);
        return;
      }
      if (act === 'star') { $(`.mrow[data-mth="${CSS.escape(id)}"] [data-mstar]`)?.click(); return; }
      if (act === 'from') { mail.q = (toBox ? 'to:' : 'from:') + addr; mail.off = 0; mail.list = null; mail.open = null; mail.thread = null; mail.sel = new Set(); mailRender(); loadMail(); return; }
      if (act === 'trash' && ids.length > 1 && !await confirmBox(`Move ${ids.length} emails to the Gmail trash? (They can be restored for 30 days.)`, 'Move to trash')) return;
      mailBulk(ids, act, b.dataset.l);
    });
  });
  document.addEventListener('mousedown', e => { if (!e.target.closest?.('#m-ctx')) ctxClose(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') ctxClose(); });
  addEventListener('resize', ctxClose); addEventListener('wheel', e => { if (!e.target.closest?.('#m-ctx')) ctxClose(); }, { passive: true });
  document.addEventListener('change', e => {
    if (view === 'mail' && e.target.matches?.('[data-mmove], [data-mlabel]')) {
      const label = e.target.value, act = e.target.matches('[data-mmove]') ? 'move' : 'label'; e.target.value = '';
      if (label) mailBulk(mail.open ? [mail.open] : [...mail.sel], act, label);
      return;
    }
    if (e.target.id === 'mc-sig') { const s = $('#mc-sigbox'); if (s) s.classList.toggle('off', !e.target.checked); return; }
    if (e.target.id !== 'mc-file' || !mail.compose) return;
    for (const f of e.target.files) mail.compose.files.push({ name: f.name, size: f.size, type: f.type, file: f });
    e.target.value = ''; $('#mc-files').innerHTML = composeFiles();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.matches?.('.mrow')) e.target.click();
    if (e.key === 'Enter' && e.target.id === 'mc-tplname') { e.preventDefault(); $('[data-mtpl="dosave"]')?.click(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.closest?.('#m-compose')) { e.preventDefault(); $('#m-compose')?.requestSubmit(); }
  });
  let hoverT = 0, hoverId = '';
  document.addEventListener('mouseover', e => {
    const r = e.target.closest?.('[data-mth]'), id = r && view === 'mail' ? r.dataset.mth : '';
    if (id === hoverId) return;
    hoverId = id; clearTimeout(hoverT);
    if (id) hoverT = setTimeout(() => fetchThread(id).catch(() => {}), 250);
  });
  document.addEventListener('submit', e => {
    if (e.target.id === 'm-search') { e.preventDefault(); clearTimeout(mailQT); const q = e.target.elements.q.value.trim(); if (q === mail.q) { mail.list = null; mailRender(); loadMail(); } else mailSearch(q); return; }
    if (e.target.id === 'm-compose') { e.preventDefault(); if (!busy && !mailTest()) sendMail(e.target); }
  });

  /* ---------------- Chain: download gates + cadena de SoundCloud (solo owners) ---------------- */
  let chainData = null, chainErr = '', chainLoading = false, chainOpen = null;   // chainOpen = release cuyos desbloqueos se ven
  let chainTab = 'gates', chainGateQ = '';   // pestaña dentro de Chain y búsqueda de releases en Gates
  // nivel en cada pestaña de Gates (owner: todo; rol: lo que eligió el owner; en Test, lo del rol probado)
  const chLv = k => preview ? (preview.perms?.chain?.tabs?.[k] || '') : auth?.user?.owner ? 'edit' : (auth?.user?.perms?.chain?.tabs?.[k] || '');
  const chEdit = k => chLv(k) === 'edit';
  async function loadChain() {
    if (chainLoading) return;
    chainLoading = true;
    try { const none = { actions: [], counts: {} }, [d, q] = await Promise.all([api('GET', '/api/chain'), chLv('support') ? api('GET', '/api/chain/queue').catch(() => none) : none]); d.queue = q; chainData = d; chainErr = ''; }
    catch (e) { chainErr = e.message; if (e.status === 401) { chainLoading = false; logout(e.message); return; } }
    chainLoading = false;
    if (view === 'chain') render();
  }
  const scProfile = m => m.permalink || (m.name ? 'https://soundcloud.com/' + m.name : '#');
  function chainPage() {
    if (chainTab === 'support') setTimeout(() => chainCatRefresh(), 0);
    if (chainTab === 'gates') setTimeout(() => { spFit(); gateSheetRefresh(); }, 0);
    if (!chainData) { if (!chainErr) setTimeout(loadChain, 0); return `<div class="head"><div><p class="eyebrow">SoundCloud</p><h1>GATES</h1></div></div>${chainErr ? `<p class="login-error" role="alert">${esc(chainErr)}</p>` : '<p class="info">Loading…</p>'}`; }
    const st = chainData.settings;
    const warn = !st.connected ? '<p class="login-error" role="alert">The SoundCloud app is not connected (missing keys). Downloads can’t run yet.</p>' : '';
    const onN = chainData.gates.filter(g => g.active).length, memN = chainData.members.filter(m => !m.revoked).length, qN = chainData.queue?.counts?.queued || 0;
    const mine = CHAIN_TABS.map(([k]) => k).filter(k => chLv(k));
    if (!mine.includes(chainTab)) chainTab = mine[0] || 'gates';
    const tab = (id, label, count) => mine.includes(id) ? `<button type="button" role="tab" class="${chainTab === id ? 'on' : ''}" data-chtab="${id}">${label}${count != null ? `<span>${count}</span>` : ''}</button>` : '';
    return `
      <div class="head"><div><p class="eyebrow">SoundCloud</p><h1>GATES</h1></div></div>
      ${warn}
      <div class="ct-tabs" role="tablist">
        ${tab('gates', 'Downloads', onN)}${tab('stats', 'Stats', null)}${tab('support', 'Support', null)}${tab('members', 'Members', chainData.members.length)}${tab('settings', 'Settings', null)}
      </div>
      ${chainTab === 'settings' ? chainSettingsHtml() : chainTab === 'gates' ? chainGatesHtml() : chainTab === 'members' ? chainMembersHtml() : chainTab === 'stats' ? chainStatsHtml() : chainSupportHtml()}
      <input type="file" id="ch-file" class="sr-only" accept="audio/mpeg,.mp3">`;
  }
  function chainSettingsHtml() {
    const st = chainData.settings, A = st.actions || {};
    return `
      <form id="ch-settings" class="editor ch-set"><fieldset class="ch-fs"${chEdit('settings') ? '' : ' disabled'}>
        <div class="field"><label for="ch-hz">Horizon SoundCloud profile <span class="muted">(the account fans will follow)</span></label>
          <input id="ch-hz" name="horizon_url" value="${esc(st.horizon_url || '')}" placeholder="https://soundcloud.com/horizonrcrds" autocomplete="off" spellcheck="false">
          ${st.horizon_id ? '<span class="muted sm-txt">Connected ✓</span>' : ''}</div>
        <div class="field"><span>What happens on the fan’s account when they accept the download</span>
          <div class="ch-acts">
            <label class="check"><input type="checkbox" name="follow" ${A.follow ? 'checked' : ''}> <span>Follow Horizon</span></label>
            <label class="check"><input type="checkbox" name="like" ${A.like ? 'checked' : ''}> <span>Like the track</span></label>
            <label class="check"><input type="checkbox" name="repost" ${A.repost ? 'checked' : ''}> <span>Repost the track</span></label>
          </div></div>
        <div class="field"><label for="ch-notice">Consent notice <span class="muted">(shown to the fan before connecting — it must say what you do on their account)</span></label>
          <textarea id="ch-notice" name="notice" rows="4" maxlength="2000">${esc(st.notice || '')}</textarea></div>
        ${chEdit('settings') ? '<div class="ed-actions"><button type="submit" class="btn primary">Save settings</button></div>' : ''}
      </fieldset></form>`;
  }
  // Downloads (opción A, de prueba): el mismo marco que Support. Portadas en el orden del catálogo (con LIVE);
  // al pulsar una se abre su ficha con el interruptor, el MP3, el link y quién conectó.
  let chainGateF = 'all';
  const chGateOf = id => chainData.gates.find(g => g.release_id === id) || {};
  const chPl = (n, w) => `${nfmt(n)} ${w}${n === 1 ? '' : 's'}`;
  function chainGatesHtml() {
    const rels = repo?.releases || [], liveN = rels.filter(r => chGateOf(r.id).active).length;
    const totalDl = chainData.gates.reduce((a, g) => a + (g.downloads || 0), 0), totalUn = chainData.gates.reduce((a, g) => a + (g.unlocks || 0), 0);
    const f = (v, l) => `<label class="sp-chip"><input type="radio" name="ch-gf" value="${v}" ${chainGateF === v ? 'checked' : ''}><span>${l}</span></label>`;
    return `
      <div class="spf sp-grid gt">
        <div class="sp-top">
          <div class="sp-h"><b>Download gates</b><span>${chPl(liveN, 'live gate')} · ${chPl(totalDl, 'download')} · ${chPl(totalUn, 'connect')}</span></div>
          ${f('all', 'All')}${f('live', 'Live')}${f('off', 'Off')}
          <input id="ch-gq" class="sp-q" placeholder="Search…" value="${esc(chainGateQ)}" autocomplete="off">
        </div>
        <div class="sp-body ch-gates">${chainGateCards()}</div>
      </div>`;
  }
  function chainGateCards() {
    const q = chainGateQ.trim().toLowerCase();
    const list = (repo?.releases || []).filter(r => {
      const on = !!chGateOf(r.id).active;
      if (chainGateF === 'live' && !on) return false;
      if (chainGateF === 'off' && on) return false;
      return !q || `${r.artist || ''} ${r.title || ''} ${catOf(r)} ${r.id}`.toLowerCase().includes(q);
    });   // en el orden del catálogo, como Support (el usuario no quiere las activas delante)
    return list.map(r => { const g = chGateOf(r.id), on = !!g.active; return `
      <button type="button" class="sp-it gt-it${on ? ' is-on' : ''}" data-ch="gate-open" data-gid="${esc(r.id)}">
        <span class="sp-cv">${imgTag(r.image, 'sp-img')}${on ? '<span class="gt-live">LIVE</span>' : ''}${g.file ? '<span class="gt-mp3" title="MP3 uploaded"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/></svg>MP3</span>' : ''}</span>
        <span class="sp-t"><b>${esc(r.title || '')}</b><span>${esc(r.artist || '')}</span></span>
        <span class="sp-m"><span>${esc(catOf(r))}</span>${on ? `<span class="yes">${chPl(g.downloads || 0, 'download')}</span>` : g.file ? '<span class="mp3">MP3 uploaded · off</span>' : '<span>No MP3</span>'}</span>
      </button>`; }).join('') || `<p class="sp-empty">${q ? 'No releases match.' : chainGateF === 'live' ? 'No gate is on.' : 'No releases.'}</p>`;
  }
  // ficha de un gate
  let chainGateSheet = null;
  function gateSheetHtml(rid) {
    const r = (repo?.releases || []).find(x => x.id === rid); if (!r) return '';
    const g = chGateOf(rid), on = !!g.active, ed = chEdit('gates'), noLink = !r.soundcloud_link;
    const link = chainEditLink === rid
      ? `<div class="gs-edit ch-link"><span class="gs-pre">/download/</span><input data-ch="link" value="${esc(rid)}" maxlength="40" autocomplete="off" spellcheck="false"><button type="button" class="btn primary sm" data-ch="link-save">Save</button><button type="button" class="btn ghost sm" data-ch="link-cancel">Cancel</button></div>
        <p class="muted sm-txt">Letters, numbers and “-”. It also changes the release page link. Old links keep working.</p>`
      : `<span class="gs-v">${esc(location.host)}/download/<b>${esc(rid)}</b></span><button type="button" class="link" data-ch="link-copy">Copy</button>${can('releases', 'edit') ? '<button type="button" class="link" data-ch="link-edit">Edit</button>' : ''}`;
    return `<div class="gs ch-gate" data-rid="${esc(rid)}">
      <div class="sheet-head"><h2>Download gate</h2><button type="button" class="ic" data-ch="sheet-close" aria-label="Close">✕</button></div>
      <div class="gs-hero">
        <span class="gs-cv">${imgTag(r.image, 'sp-img')}</span>
        <div class="gs-hi">
          <span class="gs-cat">${esc(catOf(r))}</span>
          <b>${esc(r.title || '')}</b><span class="gs-ar">${esc(r.artist || '')}</span>
          ${ed ? `<label class="pub-sw gs-sw${on ? ' on' : ''}"><input type="checkbox" data-ch="toggle" ${on ? 'checked' : ''} hidden><span class="pub-knob"></span>${on ? 'On' : 'Off'}</label>` : `<span class="tag ${on ? 'ok' : 'off'}">${on ? 'On' : 'Off'}</span>`}
        </div>
      </div>
      <div class="gs-nums">
        <div><b>${nfmt(g.downloads || 0)}</b><span>Downloads</span></div>
        ${g.unlocks ? `<button type="button" data-ch="unlocks" title="See who connected"><b>${nfmt(g.unlocks)}</b><span>Connects ›</span></button>` : '<div><b>0</b><span>Connects</span></div>'}
      </div>
      <div class="gs-rows">
        <div class="gs-row"><span class="gs-k">MP3</span>
          <span class="gs-v">${g.file ? `<span class="ok-txt">${esc(g.file_name || 'Uploaded')}</span>${g.file_size ? ' · ' + (g.file_size / 1048576).toFixed(1) + ' MB' : ''}` : '<span class="muted">No file yet</span>'}</span>
          ${ed ? `<button type="button" class="btn ghost sm" data-ch="file">${g.file ? 'Replace' : 'Upload MP3'}</button>${g.file ? '<button type="button" class="btn ghost sm danger-txt" data-ch="file-del">Delete</button>' : ''}<input type="file" class="sr-only" data-chfile accept="audio/mpeg,.mp3">` : ''}
        </div>
        <div class="gs-row"><span class="gs-k">Link</span>${link}</div>
        ${ed && noLink ? `<div class="gs-row"><span class="gs-k">Track</span><input data-ch="track" value="${esc(g.track_url || '')}" placeholder="No SoundCloud link on this release — paste the track link" autocomplete="off" spellcheck="false"><button type="button" class="btn ghost sm" data-ch="track-save">Save</button></div>` : ''}
      </div>
      ${on ? `<a class="btn primary gs-open" href="${SITE}download/${encodeURIComponent(rid)}" target="_blank" rel="noopener">Open the download page ↗</a>` : ''}
    </div>`;
  }
  function openGateSheet(rid) { chainGateSheet = rid; sheet(gateSheetHtml(rid)); }
  // repinta la ficha si sigue abierta (tras encender, subir el MP3, cambiar el link…)
  function gateSheetRefresh() {
    const d = $('#sheet'), box = d?.open && d.querySelector('.gs'); if (!box || !chainGateSheet || !chainData) return;
    const html = gateSheetHtml(chainGateSheet);
    if (!html) { closeSheet(); return; }
    const tmp = document.createElement('div'); tmp.innerHTML = html; box.replaceWith(tmp.firstElementChild);
  }
  function renderGatesList() {
    const el = document.querySelector('.ch-gates'); if (el) el.innerHTML = chainGateCards();
    const h = document.querySelector('.gt .sp-h span'); if (h) { const tmp = document.createElement('div'); tmp.innerHTML = chainGatesHtml(); h.replaceWith(tmp.querySelector('.sp-h span')); }
    const cnt = document.querySelector('[data-chtab=gates] span'); if (cnt) cnt.textContent = chainData.gates.filter(x => x.active).length;
    gateSheetRefresh();
  }
  document.addEventListener('change', e => { if (e.target.name === 'ch-gf') { chainGateF = e.target.value; renderGatesList(); } });
  // Support: el catálogo de Horizon (sale de Releases: un release nuevo con link de SoundCloud aparece solo),
  // se marcan los tracks y abajo una barra con qué hacer. Sin historial de acciones (solo un aviso si hay cola).
  let chainCatQ = '';
  const chainCatSel = new Set();
  const supAgo = t => { const d = Math.floor((Date.now() - t) / 864e5); return d < 1 ? 'today' : d === 1 ? 'yesterday' : d < 30 ? d + 'd ago' : new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); };
  const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  function chainCatalogRows() {
    const sup = Object.fromEntries((chainData.queue?.support || []).map(x => [x.release_id, x]));
    const q = chainCatQ.trim().toLowerCase(), ed = chEdit('support');
    const list = (repo?.releases || []).filter(r => r.soundcloud_link && (!q || `${r.artist || ''} ${r.title || ''} ${catOf(r)} ${r.id}`.toLowerCase().includes(q)));
    return list.map(r => { const x = sup[r.id]; return `
      <label class="sp-it${ed ? '' : ' ro'}">
        ${ed ? `<input type="checkbox" data-ch="cat" value="${esc(r.id)}" ${chainCatSel.has(r.id) ? 'checked' : ''}>` : ''}
        <span class="sp-cv">${imgTag(r.image, 'sp-img')}<span class="sp-ck">${CHECK_SVG}</span></span>
        <span class="sp-t"><b>${esc(r.title || '')}</b><span>${esc(r.artist || '')}</span></span>
        <span class="sp-m"><span>${esc(catOf(r))}</span><span class="${x ? 'yes' : 'no'}">${x ? 'Supported ' + esc(supAgo(x.at)) : 'Never supported'}</span></span>
      </label>`; }).join('') || `<p class="sp-empty">${q ? 'No tracks match.' : 'No releases with a SoundCloud link yet.'}</p>`;
  }
  function chainSupportHtml() {
    const memN = chainData.member_count ?? chainData.members.filter(m => !m.revoked).length, ed = chEdit('support');
    const pend = chainData.queue?.counts?.queued || 0;
    const all = (repo?.releases || []).filter(r => r.soundcloud_link), sup = new Set((chainData.queue?.support || []).map(x => x.release_id)), never = all.filter(r => !sup.has(r.id)).length;
    return `
      <div class="spf ${chainSupView}">
        <div class="sp-top">
          <div class="sp-h"><b>Horizon catalogue</b><span>${all.length} tracks · ${never} never supported · ${memN} connected account${memN === 1 ? '' : 's'}</span></div>
          <input id="ch-catq" class="sp-q" placeholder="Search…" value="${esc(chainCatQ)}" autocomplete="off">
          ${ed ? '<button type="button" class="btn ghost sm" data-ch="cat-all">Select all</button>' : ''}
          <button type="button" class="btn ghost sm" data-ch="sup-log">History</button>
        </div>
        <div class="sp-body ch-cat-list">${chainCatalogRows()}</div>
        ${ed ? `<form id="ch-promote" class="sp-bar" novalidate>
          <span class="sp-n"></span>
          <input name="track_url" class="sp-other" placeholder="+ Other SoundCloud link (optional)" autocomplete="off" spellcheck="false">
          <label class="sp-chip"><input type="checkbox" name="repost" checked><span>Repost</span></label>
          <label class="sp-chip"><input type="checkbox" name="like" checked><span>Like</span></label>
          <label class="sp-chip"><input type="checkbox" name="follow"><span>Follow</span></label>
          <select name="spread" class="sp-sel" title="Spread over time, so it looks organic"><option value="6">Over a few hours</option><option value="24" selected>Over a day</option><option value="72">Over a few days</option><option value="168">Over a week</option><option value="0">Right away</option></select>
          <button type="submit" class="btn primary" ${memN ? '' : 'disabled'}>Send support</button>
          <div class="sp-follow"><span>Follow</span><input name="follow_urls" placeholder="Artist SoundCloud profiles, e.g. soundcloud.com/artist-one soundcloud.com/artist-two" autocomplete="off" spellcheck="false"></div>
        </form>` : ''}
      </div>
      ${pend ? `<p class="sp-queue">${pend} action${pend === 1 ? '' : 's'} waiting to be sent${ed ? ' · <button type="button" class="link" data-ch="run">Send now</button> · <button type="button" class="link danger-txt" data-ch="clear">Cancel them</button>' : ''}</p>` : ''}`;
  }
  let chainSupView = 'sp-grid';
  // historial de Support en una ficha aparte (con buscador): qué se mandó, a qué track y cómo fue cada acción
  let supLogQ = '';
  function supLogRows() {
    const q = supLogQ.trim().toLowerCase(), rel = id => (repo?.releases || []).find(r => r.id === id);
    const nm = x => { const r = rel(x.release_id); return r ? `${r.artist || ''} - ${r.title || ''}` : (x.track_url || x.target || '').replace(/^https?:\/\/(www\.)?soundcloud\.com\//, ''); };
    const sent = (chainData.queue?.tracks || []).map(x => ({ at: x.at, html: `<li class="sl-row sl-sent"><span class="sl-d">${esc(fmtDate(x.at))}</span><b>${esc(nm(x))}</b><span>${esc((x.actions || '').replace('+', ' + '))} · ${x.accounts} account${x.accounts === 1 ? '' : 's'}</span><span class="tag">Sent</span></li>`, txt: nm(x) + ' sent' }));
    const acts = (chainData.queue?.actions || []).map(x => ({ at: x.done_at || x.scheduled_at, html: `<li class="sl-row"><span class="sl-d">${esc(fmtDate(x.done_at || x.scheduled_at))}</span><b>${esc(x.name || 'account')}</b><span>${esc(x.type === 'repost' ? 'Repost' : x.type === 'like' ? 'Like' : x.type === 'follow' ? 'Follow' : x.type)}${x.error ? ' · ' + esc(x.error) : ''}</span><span class="tag ${x.status === 'done' ? 'ok' : x.status === 'queued' ? '' : 'off'}">${x.status === 'done' ? 'Done' : x.status === 'queued' ? 'Waiting' : x.status === 'failed' ? 'Failed' : 'Skipped'}</span></li>`, txt: `${x.name} ${x.type} ${x.status} ${x.error || ''}` }));
    const all = [...sent, ...acts].sort((a, b) => b.at - a.at).filter(x => !q || x.txt.toLowerCase().includes(q));
    return all.map(x => x.html).join('') || `<li class="sl-empty">${q ? 'Nothing matches.' : 'Nothing sent yet.'}</li>`;
  }
  function supLogSheet() {
    sheet(`<div class="sl">
      <div class="sheet-head"><h2>Support history</h2><button type="button" class="ic" data-act="sheet-close" aria-label="Close">✕</button></div>
      <input id="sl-q" class="sl-q" placeholder="Search a track, an account, Failed…" value="${esc(supLogQ)}" autocomplete="off">
      <ol class="sl-list">${supLogRows()}</ol>
    </div>`);
  }
  document.addEventListener('input', e => { if (e.target.id === 'sl-q') { supLogQ = e.target.value; const l = document.querySelector('.sl-list'); if (l) l.innerHTML = supLogRows(); } });
  document.addEventListener('click', e => { if (e.target.closest?.('[data-ch=sup-log]')) supLogSheet(); });
  // el catálogo llega hasta abajo de la pantalla (sin marco, sin hueco ni scroll de página)
  function spFit() { const box = document.querySelector('.spf');   // (no «.sp»: la columna de Spotify de la Home también se llama sp)
    // en el teléfono ocupa toda la pantalla bajo la barra de arriba (si no, la lista se quedaba en una franja de 100 px)
    if (box) box.style.height = (matchMedia('(max-width: 760px)').matches ? Math.max(420, innerHeight - (document.querySelector('.top')?.offsetHeight || 0) - 16) : Math.max(360, innerHeight - box.getBoundingClientRect().top - 28)) + 'px'; }
  addEventListener('resize', spFit);
  function chainCatRefresh(rows) {
    const box = document.querySelector('.spf'); if (!box) return;
    spFit();
    if (rows) box.querySelector('.ch-cat-list').innerHTML = chainCatalogRows();   // (solo al buscar: al marcar no se repinta, para no perder el sitio en la lista)
    const n = box.querySelector('.sp-n'); if (n) n.innerHTML = chainCatSel.size ? `<b>${chainCatSel.size}</b> selected <button type="button" class="link" data-ch="cat-none">Clear</button>` : '<span>Tick the tracks to support</span>';
    // Select all ↔ Deselect all (según si ya están marcados todos los que se ven)
    const vis = [...box.querySelectorAll('.ch-cat-list [data-ch=cat]')], sa = box.querySelector('[data-ch=cat-all]');
    if (sa) sa.textContent = vis.length && vis.every(c => chainCatSel.has(c.value)) ? 'Deselect all' : 'Select all';
    const b = document.querySelector('#ch-promote [type=submit]'); if (b && !busy) b.textContent = chainCatSel.size > 1 ? `Send support · ${chainCatSel.size} tracks` : 'Send support';
  }
  document.addEventListener('input', e => { if (e.target.id === 'ch-catq') { chainCatQ = e.target.value; chainCatRefresh(true); } });
  document.addEventListener('change', e => { const c = e.target.closest?.('[data-ch=cat]'); if (!c) return; c.checked ? chainCatSel.add(c.value) : chainCatSel.delete(c.value); chainCatRefresh(); });
  document.addEventListener('click', e => {
    const b = e.target.closest?.('[data-ch=cat-all], [data-ch=cat-none]'); if (!b) return;
    const vis = [...document.querySelectorAll('.ch-cat-list [data-ch=cat]:not(:disabled)')];
    if (b.dataset.ch === 'cat-none') chainCatSel.clear();
    else if (vis.length && vis.every(c => chainCatSel.has(c.value))) vis.forEach(c => chainCatSel.delete(c.value));   // ya estaban todos → quitar
    else document.querySelectorAll('.ch-cat-list [data-ch=cat]:not(:disabled)').forEach(c => chainCatSel.add(c.value));   // (los que se ven, con la búsqueda)
    document.querySelectorAll('.ch-cat-list [data-ch=cat]').forEach(c => { c.checked = chainCatSel.has(c.value); });
    chainCatRefresh();
  });
  // Stats: descargas por día (en la hora local del navegador) + ranking de tracks
  let chainStats = null, chainStatsDays = 30, chainStatsLoading = false;
  async function loadChainStats() {
    if (chainStatsLoading) return;
    chainStatsLoading = true;
    try { chainStats = await api('GET', '/api/chain/stats?days=all'); }
    catch (e) { chainStats = { error: e.message }; }
    chainStatsLoading = false;
    if (view === 'chain' && chainTab === 'stats') render();
  }
  const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
  function chainStatsHtml() {
    if (!chainStats) { setTimeout(loadChainStats, 0); return '<p class="info">Loading…</p>'; }
    if (chainStats.error) return `<p class="login-error" role="alert">${esc(chainStats.error)}</p>`;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    // All time: desde el primer día con descargas registradas hasta hoy (mínimo 7 días)
    const first = chainStats.tracked_since ? new Date(chainStats.tracked_since) : today; first.setHours(0, 0, 0, 0);
    const isAll = chainStatsDays === 'all', N = isAll ? Math.max(7, Math.round((today - first) / 86400e3) + 1) : chainStatsDays;
    const days = Array.from({ length: N }, (_, i) => { const d = new Date(today); d.setDate(d.getDate() - (N - 1 - i)); return { d, key: dayKey(d), dl: 0, cn: 0 }; });
    const byKey = Object.fromEntries(days.map(x => [x.key, x]));
    for (const r of chainStats.downloads || []) { const x = byKey[dayKey(r.at)]; if (x) x.dl++; }
    for (const r of chainStats.connects || []) { const x = byKey[dayKey(r.at)]; if (x) x.cn++; }
    const since = ms => (chainStats.downloads || []).filter(r => r.at >= ms).length;
    const t0 = today.getTime(), allDl = chainData.gates.reduce((a, g) => a + (g.downloads || 0), 0);
    const tiles = [['Today', since(t0)], ['Last 7 days', since(t0 - 6 * 86400e3)], ['Last 30 days', since(t0 - 29 * 86400e3)], ['All time', allDl]];
    // eje: máximo «redondo» para que las líneas de guía caigan en números enteros
    const top = Math.max(...days.map(x => x.dl)), step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find(v => v * 4 >= top) || Math.ceil(top / 4000) * 1000, yMax = step * Math.max(1, Math.ceil(top / step));
    const grid = []; for (let v = 0; v <= yMax; v += step) grid.push(v);
    const dfmt = d => fmtD(d, { day: 'numeric', month: 'short' });
    const every = N <= 7 ? 1 : N <= 30 ? 7 : N <= 90 ? 15 : Math.ceil(N / 6);
    const bars = days.map((x, i) => `<span class="ch-bar" tabindex="0" data-tip="${esc(fmtD(x.d, { weekday: 'short', day: 'numeric', month: 'short' }))}|${x.dl}|${x.cn}" aria-label="${esc(dfmt(x.d))}: ${x.dl} downloads, ${x.cn} connects"><i style="height:${(x.dl / yMax * 100).toFixed(2)}%"></i>${(N - 1 - i) % every === 0 ? `<em${i === N - 1 && N > 7 ? ' class="end"' : ''}>${esc(dfmt(x.d))}</em>` : ''}</span>`).join('');
    // ranking: todos los releases con gate que tienen descargas o connects
    const rangeStart = days[0].d.getTime(), inRange = {};
    for (const r of chainStats.downloads || []) if (r.at >= rangeStart) inRange[r.r] = (inRange[r.r] || 0) + 1;
    const rel = id => (repo?.releases || []).find(r => r.id === id) || {};
    const rank = chainData.gates.filter(g => (g.downloads || 0) + (g.unlocks || 0) > 0)
      .sort((a, b) => (b.downloads || 0) - (a.downloads || 0) || (b.unlocks || 0) - (a.unlocks || 0));
    const tracked = chainStats.tracked_since ? new Date(chainStats.tracked_since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const rb = n => `<button type="button" class="${chainStatsDays === n ? 'on' : ''}" data-chst="${n}">${n === 'all' ? 'All time' : n + ' days'}</button>`;
    return `
      <div class="ch-tiles">${tiles.map(([l, v]) => `<div class="ch-tile"><span>${l}</span><b>${v}</b><small>download${v === 1 ? '' : 's'}</small></div>`).join('')}</div>
      <div class="ch-chart">
        <div class="ch-chart-head"><h2>Downloads per day</h2><span class="ch-range" role="group" aria-label="Period">${rb(7)}${rb(30)}${rb(90)}${rb('all')}</span></div>
        <div class="ch-plot">
          <div class="ch-grid">${grid.map(v => `<span style="bottom:${(v / yMax * 100).toFixed(2)}%"><em>${v}</em></span>`).join('')}</div>
          <div class="ch-bars${N > 90 ? ' dense' : ''}">${bars}</div>
          <div class="ch-tip" hidden></div>
        </div>
        <p class="muted sm-txt">${tracked ? `Daily downloads are counted since ${esc(tracked)}.` : 'Daily downloads are counted from now on.'} Hover a day to see its connects too.</p>
      </div>
      <h2 class="ch-h2">Top tracks</h2>
      <ol class="list ch-rank">
        ${rank.length ? rank.map((g, i) => { const r = rel(g.release_id); return `
          <li class="row ch-rank-row">
            <span class="ch-pos">${i + 1}</span>
            ${imgTag(r.image, 'thumb')}
            <span class="meta"><b>${esc(r.artist || '')}${r.title ? ' - ' + esc(r.title) : ''}${!r.artist && !r.title ? esc(g.release_id) : ''}</b><span>${esc(catOf(r) || g.release_id)}${g.active ? '' : ' · <span class="muted">gate off</span>'}</span></span>
            <span class="ch-num"><b>${g.downloads || 0}</b><small>downloads</small></span>
            ${isAll ? '' : `<span class="ch-num"><b>${inRange[g.release_id] || 0}</b><small>last ${N} days</small></span>`}
            <span class="ch-num"><b>${g.unlocks || 0}</b><small>connects</small></span>
          </li>`; }).join('') : '<li class="empty">No downloads yet.</li>'}
      </ol>`;
  }
  // tooltip de las barras (ratón y teclado)
  const chTip = e => {
    const bar = e.target.closest?.('.ch-bar'), plot = bar?.closest('.ch-plot'), tip = plot?.querySelector('.ch-tip');
    if (!bar || !tip) return;
    const [d, dl, cn] = bar.dataset.tip.split('|');
    tip.innerHTML = cn === 'v' ? `<b>${esc(d)}</b><span>${fmtN(+dl)} visit${dl === '1' ? '' : 's'}</span>` : `<b>${esc(d)}</b><span>${dl} download${dl === '1' ? '' : 's'}</span><span>${cn} connect${cn === '1' ? '' : 's'}</span>`;
    tip.hidden = false;
    const pr = plot.getBoundingClientRect(), br = bar.getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = Math.max(0, Math.min(pr.width - w, br.left - pr.left + br.width / 2 - w / 2)) + 'px';
  };
  document.addEventListener('mouseover', chTip);
  document.addEventListener('focusin', chTip);
  document.addEventListener('mouseout', e => { if (e.target.closest?.('.ch-bar') && !e.relatedTarget?.closest?.('.ch-bar')) { const t = document.querySelector('.ch-tip'); if (t) t.hidden = true; } });
  document.addEventListener('focusout', e => { if (e.target.closest?.('.ch-bar')) { const t = document.querySelector('.ch-tip'); if (t) t.hidden = true; } });
  const nfmt = n => n == null ? '' : n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace('.0', '') + 'k' : String(n);
  function chainMembersHtml() {
    return `
      <p class="info sm-txt">Accounts that connected their SoundCloud and joined the chain.</p>
      <ol class="list ch-members">
        ${chainData.members.length ? chainData.members.map(m => `
          <li class="row ch-member${m.revoked ? ' is-off' : ''}">
            ${m.avatar ? `<img class="ch-av" src="${esc(m.avatar)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : `<span class="ch-av ph">${esc((m.name || '?').trim()[0] || '?').toUpperCase()}</span>`}
            <span class="meta"><b>${esc(m.name || ('#' + m.id))}</b><span>${m.followers != null ? nfmt(m.followers) + ' followers · ' : ''}joined ${esc(fmtDate(m.connected_at))}${m.revoked ? ' · <span class="danger-txt">disconnected</span>' : m.auth_error ? ' · <span class="danger-txt" title="' + esc(m.auth_error) + '">needs to connect again</span>' : ''}</span></span>
            <a class="btn ghost sm" href="${esc(scProfile(m))}" target="_blank" rel="noopener">SoundCloud ↗</a>
            ${chEdit('members') ? `<button type="button" class="btn ghost sm danger-txt" data-ch="member-block" data-mid="${esc(m.id)}">Block</button>
            <button type="button" class="btn ghost sm danger-txt" data-ch="member-remove" data-mid="${esc(m.id)}">Remove</button>` : ''}
          </li>`).join('') : '<li class="empty">Nobody has connected yet.</li>'}
      </ol>
      ${(chainData.blocked || []).length ? `
      <h2 class="ch-h2 ch-blocked-h">Blocked <span class="muted">(can’t connect again)</span></h2>
      <ol class="list ch-members">
        ${chainData.blocked.map(m => `
          <li class="row ch-member is-off">
            ${m.avatar ? `<img class="ch-av" src="${esc(m.avatar)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : `<span class="ch-av ph">${esc((m.name || '?').trim()[0] || '?').toUpperCase()}</span>`}
            <span class="meta"><b>${esc(m.name || ('#' + m.id))}</b><span>${m.followers != null ? nfmt(m.followers) + ' followers · ' : ''}blocked ${esc(fmtDate(m.at))}</span></span>
            <a class="btn ghost sm" href="${esc(scProfile(m))}" target="_blank" rel="noopener">SoundCloud ↗</a>
            ${chEdit('members') ? `<button type="button" class="btn ghost sm" data-ch="member-unblock" data-mid="${esc(m.id)}">Unblock</button>` : ''}
          </li>`).join('')}
      </ol>` : ''}`;
  }
  // panel de desbloqueos de un release (quién descargó)
  async function chainUnlocks(rid) {
    try {
      const r = await api('GET', `/api/chain/unlocks?release=${encodeURIComponent(rid)}`);
      const rows = r.unlocks || [];
      const items = rows.map(u => `<li class="row ch-member">
        ${u.avatar ? `<img class="ch-av" src="${esc(u.avatar)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : `<span class="ch-av ph">${esc((u.name || '?').trim()[0] || '?').toUpperCase()}</span>`}
        <span class="meta"><b>${esc(u.name || (u.permalink ? 'SoundCloud user' : 'Removed account'))}</b><span>${u.followers != null ? nfmt(u.followers) + ' followers · ' : ''}${esc(fmtDate(u.at))}</span></span>
        <a class="btn ghost sm" href="${esc(u.permalink || '#')}" target="_blank" rel="noopener">SoundCloud ↗</a></li>`).join('');
      sheet(`<div class="sheet-head"><h2>${esc(rid)} · connects</h2><button type="button" class="btn ghost sm" data-ch="sheet-close">Close</button></div>${rows.length ? `<ol class="list ch-members">${items}</ol>` : '<p class="info">No connects yet.</p>'}`);
    } catch (e) { toast(e.message); }
  }
  document.addEventListener('submit', async e => {
    if (e.target.id === 'ch-settings') {
      e.preventDefault(); e.stopImmediatePropagation();
      if (busy) return;
      const f = e.target, btn = f.querySelector('[type=submit]');
      busy = true; btn.disabled = true;
      try {
        await api('POST', '/api/chain/settings', { notice: f.elements.notice.value, horizon_url: f.elements.horizon_url.value.trim(),
          actions: { follow: f.elements.follow.checked, like: f.elements.like.checked, repost: f.elements.repost.checked } });
        toast('Saved'); chainData = null; await loadChain();
      } catch (err) { toast(err.message); } finally { busy = false; btn.disabled = false; }
      return;
    }
    if (e.target.id === 'ch-promote') {
      e.preventDefault(); e.stopImmediatePropagation();
      if (busy) return;
      const f = e.target, btn = f.querySelector('[type=submit]');
      busy = true; btn.disabled = true; btn.textContent = 'Queueing…';
      try {
        // los tracks marcados del catálogo + el link pegado (si hay), uno detrás de otro
        const rl = f.elements.repost.checked || f.elements.like.checked, fo = f.elements.follow.checked;
        const jobs = !rl ? [] : [...chainCatSel].map(id => (repo?.releases || []).find(r => r.id === id)).filter(r => r?.soundcloud_link).map(r => ({ track_url: r.soundcloud_link, release_id: r.id }));
        const other = f.elements.track_url.value.trim();
        if (other && rl) jobs.push({ track_url: other });
        // Follow: cada perfil pegado (separados por espacios, comas o saltos de línea)
        const profiles = fo ? [...new Set(f.elements.follow_urls.value.split(/[\s,]+/).map(x => x.trim()).filter(Boolean).map(x => /^https?:/i.test(x) ? x : 'https://' + x.replace(/^\/+/, '')))] : [];
        if (fo && !profiles.length) throw new Error('Paste the SoundCloud profiles of the artists to follow.');
        profiles.forEach(u => jobs.push({ follow_url: u }));
        if (!jobs.length) throw new Error(rl ? 'Tick a track from the catalogue or paste a SoundCloud link.' : 'Choose Repost, Like or Follow.');
        let acts = 0, accounts = 0, fails = [];
        for (const [i, j] of jobs.entries()) {
          btn.textContent = jobs.length > 1 ? `Queueing ${i + 1}/${jobs.length}…` : 'Queueing…';
          try { const r = await api('POST', '/api/chain/promote', { ...j, repost: f.elements.repost.checked, like: f.elements.like.checked, spread_hours: Number(f.elements.spread.value) }); acts += r.actions; accounts = r.members; }
          catch (err) { fails.push(err.message); }
        }
        const sp = Number(f.elements.spread.value);
        toast(fails.length === jobs.length ? fails[0] : `Queued ${acts} action(s) on ${jobs.length - fails.length} link(s) across ${accounts} account(s)${sp ? `, spread over ~${sp}h` : ''}${fails.length ? ` · ${fails.length} failed: ${fails[0]}` : ''}`);
        if (fails.length < jobs.length) { chainCatSel.clear(); chainData = null; await loadChain(); }
        else { btn.disabled = false; btn.textContent = 'Queue support'; }
      } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = 'Queue support'; } finally { busy = false; }
      return;
    }
  }, true);
  // buscador del correo: busca mientras escribes (al parar un momento) y, si lo borras, vuelve a la bandeja al instante
  let mailQT = 0;
  const mailSearch = q => { clearTimeout(mailQT); if (q === mail.q) return; mail.q = q; mail.off = 0; mail.list = null; mail.open = null; mail.thread = null; mail.sel = new Set(); mailRender(); loadMail(); };
  document.addEventListener('input', e => {
    if (e.target.name !== 'q' || !e.target.closest('#m-search')) return;
    const q = e.target.value.trim();
    clearTimeout(mailQT);
    if (!q) { mailSearch(''); return; }
    mailQT = setTimeout(() => { if ($('#m-search input')?.value.trim() === q) mailSearch(q); }, 450);
  });
  document.addEventListener('input', e => {
    if (e.target.id !== 'ch-gq') return;
    chainGateQ = e.target.value;
    const el = document.querySelector('.ch-gates');   // solo las portadas (el campo de búsqueda no se toca)
    if (el) el.innerHTML = chainGateCards();
  });
  document.addEventListener('click', async e => {
    if (view !== 'chain') return;
    const tabBtn = e.target.closest('[data-chtab]');
    if (tabBtn) { chainTab = tabBtn.dataset.chtab; if (chainTab === 'stats') chainStats = null; render(); return; }
    const stBtn = e.target.closest('[data-chst]');
    if (stBtn) { chainStatsDays = stBtn.dataset.chst === 'all' ? 'all' : Number(stBtn.dataset.chst) || 30; render(); return; }
    const t = e.target.closest('[data-ch]'); if (!t || busy) return;
    const li = t.closest('[data-rid]'), rid = li?.dataset.rid, a = t.dataset.ch;
    if (a === 'gate-open') { openGateSheet(t.dataset.gid); return; }
    if (a === 'link-copy') {   // el link de descarga completo, para pegarlo donde sea
      const url = `${location.origin}/download/${rid}`;
      try { await navigator.clipboard.writeText(url); t.textContent = 'Copied ✓'; setTimeout(() => { t.textContent = 'Copy'; }, 1600); }
      catch { toast(url); }
      return;
    }
    if (a === 'member-block' || a === 'member-unblock') {
      const mid = Number(t.dataset.mid), block = a === 'member-block';
      const mem = (block ? chainData.members : chainData.blocked || []).find(x => x.id === mid) || {};
      const ask = block
        ? `Block ${mem.name || 'this account'}? They are removed from the chain and can’t connect again (no downloads, no follows, likes or reposts) until you unblock them.`
        : `Unblock ${mem.name || 'this account'}? They will be able to connect again from a download gate.`;
      if (!await confirmBox(ask, block ? 'Block' : 'Unblock')) return;
      busy = true;
      try { await api('POST', `/api/chain/member/${block ? 'block' : 'unblock'}`, { id: mid }); toast(block ? 'Blocked' : 'Unblocked'); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); }
      busy = false; return;
    }
    if (a === 'member-remove') {
      const mid = Number(t.dataset.mid), mem = chainData.members.find(x => x.id === mid) || {};
      if (!await confirmBox(`Remove ${mem.name || 'this account'} from the chain? Their account will no longer be used for follows, likes or reposts, and their queued actions are cancelled. Past downloads still count in Stats.`, 'Remove')) return;
      busy = true;
      try { await api('POST', '/api/chain/member/remove', { id: mid }); toast('Removed from the chain'); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); }
      busy = false; return;
    }
    if (a === 'toggle') {
      // instantáneo: se marca ya y la llamada va por detrás (resolver el track puede tardar ~1s)
      const on = t.checked, rel = (repo?.releases || []).find(x => x.id === rid) || {};
      let g = chainData.gates.find(x => x.release_id === rid);
      if (!g) { g = { release_id: rid, active: 0, file: false, unlocks: 0, track_url: '', track_id: null }; chainData.gates.push(g); }
      g.active = on ? 1 : 0;
      const lab = t.closest('.pub-sw'); if (lab) await swAnim(lab, on, 'On', 'Off');
      renderGatesList();   // el interruptor cambia al momento
      try {
        // al activar, usa el link de SoundCloud del propio release (no hay que pegarlo)
        const r = await api('POST', '/api/chain/gate', { release_id: rid, active: on, track_url: g.track_url || rel.soundcloud_link || '' });
        g.track_url = g.track_url || rel.soundcloud_link || '';
        if (r.track_id) g.track_id = r.track_id;
        renderGatesList();   // «track ✓» cuando SoundCloud lo confirma
      } catch (err) { g.active = on ? 0 : 1; toast(err.message); renderGatesList(); }
      return;
    } else if (a === 'track-save') {
      const input = li.querySelector('[data-ch=track]'); busy = true; t.disabled = true;
      try { await api('POST', '/api/chain/gate', { release_id: rid, active: true, track_url: input.value.trim() }); toast('Track link saved'); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); } finally { busy = false; t.disabled = false; }
    } else if (a === 'file') {
      chainFileFor = rid; (t.closest('#sheet')?.querySelector('[data-chfile]') || $('#ch-file')).click();   // con la ficha abierta, el de la ficha (el resto de la página no responde)
    } else if (a === 'file-del') {
      const g = chainData.gates.find(x => x.release_id === rid);
      if (!await confirmBox(`Delete the MP3${g?.file_name ? ` “${g.file_name}”` : ''}? The download is turned off until you upload another one.`, 'Delete')) return;
      busy = true;
      try { await api('DELETE', `/api/chain/file/${encodeURIComponent(rid)}`); toast('MP3 deleted'); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); } finally { busy = false; }
    } else if (a === 'link-edit') {
      chainEditLink = rid; renderGatesList(); document.querySelector(`.ch-gate[data-rid="${CSS.escape(rid)}"] [data-ch=link]`)?.focus();
    } else if (a === 'link-cancel') {
      chainEditLink = null; renderGatesList();
    } else if (a === 'link-save') {
      const to = li.querySelector('[data-ch=link]').value.trim().toLowerCase();
      if (to === rid) { chainEditLink = null; renderGatesList(); return; }
      busy = true; t.disabled = true; t.textContent = 'Saving…';
      try { await relinkRelease(rid, to); chainEditLink = null; if (chainGateSheet === rid) chainGateSheet = to; chainData = null; await loadChain(); }
      catch (err) { toast(err.message); t.disabled = false; t.textContent = 'Save link'; } finally { busy = false; }
    } else if (a === 'unlocks') {
      chainUnlocks(rid);
    } else if (a === 'sheet-close') {
      closeSheet();
    } else if (a === 'run') {
      busy = true; t.disabled = true; t.textContent = 'Running…';
      try { const r = await api('POST', '/api/chain/run'); toast(`Ran ${r.processed} action(s)`); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); } finally { busy = false; }
    } else if (a === 'clear') {
      if (!await confirmBox('Clear all queued chain actions that haven’t run yet?', 'Clear')) return;
      busy = true;
      try { await api('POST', '/api/chain/clear'); toast('Queue cleared'); chainData = null; await loadChain(); }
      catch (err) { toast(err.message); } finally { busy = false; }
    }
  });
  let chainFileFor = null, chainEditLink = null;
  // cambiar el link de descarga (= el id del release): el viejo queda como alias y lo del gate pasa al nuevo
  async function relinkRelease(from, to) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(to)) throw new Error('Link: only letters, numbers and “-” (at least 2).');
    const build = fresh => {
      const list = fresh.releases.slice(), idx = list.findIndex(r => r.id === from);
      if (idx < 0) throw new Error('This release is no longer on the site.');
      if (list.some((r, i) => i !== idx && r.id === to)) throw new Error(`The link ${to} is already used by another release.`);
      const entry = { ...list[idx] };
      entry.aliases = [...new Set([...(entry.aliases || []), from])].filter(a => a && a !== to);
      entry.id = to;
      list[idx] = entry;
      return { releases: list, renames: [{ from, to }] };
    };
    const res = await publish(`Change the link of ${catOf(repo.releases.find(r => r.id === from)) || from}: ${from} → ${to}`, [], build);
    afterPublish(res, 'Link changed', [jsonProbe('releases.json', res.out.releases)]);
  }
  document.addEventListener('change', async e => {
    if (e.target.id !== 'ch-file' && !e.target.matches?.('[data-chfile]')) return;
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file || !chainFileFor) return;
    if (preview) { toast(`You are testing ${preview.name}: nothing is saved.`); chainFileFor = null; return; }
    if (file.size > 25 * 1048576) { toast('The MP3 must be under 25 MB (use 320 kbps, not WAV).'); return; }
    busy = true;
    try { await authFetch(`/api/chain/file/${encodeURIComponent(chainFileFor)}?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: file }); toast('MP3 uploaded'); chainData = null; await loadChain(); }
    catch (err) { toast(err.message); } finally { busy = false; chainFileFor = null; }
  });

  /* ---------------- Arranque ---------------- */
  addEventListener('pagehide', saveSnap);
  async function boot() {
    auth = readAuth();
    if (!auth) { loginView(); return; }
    const place = readPlace(), q = new URLSearchParams(location.search).get('open');
    const needsData = () => !['none', 'mail'].includes(firstView());
    // abierto desde un aviso del móvil (?open=…): directo a lo que ha llegado; si no, al refrescar sigues en la misma sección
    const enter = () => { if (q) history.replaceState(null, '', location.pathname); if (q && openFromLink(q)) return false; go(lastView()); return true; };
    const snap = needsData() ? readSnap() : null;
    let back = false, at = '';
    if (snap) {
      repo = snap.repo;
      if (snap.tab) { ({ stats, visits, siteNote, calData, calMail, formsData } = snap.tab); if (snap.tab.unseen?.forms) unseen = snap.tab.unseen; }
      back = enter(); at = view;
    } else app.innerHTML = '<p class="boot">Loading…</p>';
    try {
      // quién eres (el rol puede haber cambiado desde la última vez) y los datos de la web, a la vez
      const was = JSON.stringify([auth.user, auth.sections]);
      const [me, got] = await Promise.all([api('GET', '/api/auth/me'), needsData() ? loadRepo().catch(() => null) : null]);
      if (!auth) return;   // (ha salido mientras tanto)
      useSession(me);
      const remembered = (() => { try { return !!localStorage.getItem(AUTH_KEY); } catch { return false; } })();
      saveAuth(auth, remembered);
      const fresh = got || (needsData() ? await loadRepo() : emptyRepo());
      if (!snap) { repo = fresh; back = enter(); at = view; }
      else {
        const changed = fresh.head !== repo.head || JSON.stringify([auth.user, auth.sections]) !== was;
        const put = () => {
          if (!auth) return;
          if (changed && (editing || busy || isDirty() || $('#sheet')?.open)) { setTimeout(put, 1000); return; }   // (a medias de algo: se espera)
          repo = fresh; if (changed) render();
        };
        put();
        if (calData) loadCalendar(true);
        if (formsData) loadForms(true);
      }
      if (back && view === at && !editing && !formOpen && !ctOpen && !calOpen) restorePlace(place);   // …y en el mismo sitio dentro de ella
      else placeReady = true;
      pushInit();
    } catch (e) {
      if (e.status === 401 || e.status === 403 || e.status === 404) { logout(e.message); return; }
      if (snap) { toast(e.message); setTimeout(() => { if (auth && !editing && !isDirty()) boot(); }, 8000); return; }
      app.innerHTML = `<main class="login"><div class="login-card"><p class="login-error" role="alert">${esc(e.message)}</p>
        <button type="button" class="btn primary wide" id="retry">Retry</button>
        <button type="button" class="btn ghost wide" data-act="logout">Sign out</button></div></main>`;
      $('#retry').addEventListener('click', boot);
    }
  }
  boot();
})();
