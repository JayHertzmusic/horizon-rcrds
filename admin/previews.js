/* Previews (Admin, solo owners): todas las pantallas y correos que ven los artistas, sin hacer el proceso.
   Son las páginas de verdad (/preview/…, worker/previews.js) dentro de un marco. attach() las conecta aquí antes de que arranquen:
   lo que pedirían al servidor se contesta con datos de ejemplo, así que no se envía, se guarda ni se cuenta nada.
   Pantalla nueva: una línea en SCENES. */
(() => {
  'use strict';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const TOKEN = 'preview-preview-preview';
  let ctx = null, box = null, data = null, err = '', cur = null, mode = '', names = { artist: '', track: '' }, pdfs = {}, people = 1, loadN = 0, timer = 0, full = false;

  /* ---------- pantallas ---------- */
  const msg = (k, set = 'formMsg', status = 410) => () => ({ status, json: { message: data[set][k] } });
  const RF = '/forms/release-form?k=' + TOKEN, DEMO = '/forms/demo-submission', SIGN = '/sign/' + TOKEN, GATE = '/download/preview';
  const form = k => ({ method }) => method === 'GET' ? { json: data[k] } : { json: { ok: true } };
  const team = min => data.artists.length >= min ? data.artists : [data.artist, 'Artist 2'];
  const SCENES = [
    ['Demos'],
    { id: 'demo', many: 1, t: 'Demo form', d: 'What you see when you open the demo form.', page: 'form', url: DEMO, api: form('demo'), run: async w => { await people2(w, await until(() => w.document.getElementById('f'))); } },
    { id: 'demo-sent', many: 1, t: 'Demo sent', d: 'The wave and the thank you after pressing Send.', page: 'form', url: DEMO, api: form('demo'), run: async w => { await fill(w); await wait(700); w.document.querySelector('#f .send').click(); } },
    { id: 'demo-closed', t: 'Demos closed', d: 'The demo form while submissions are closed.', page: 'form', url: DEMO, api: msg('demos') },
    ['Release Form'],
    { id: 'rf', many: 1, t: 'Release Form', d: 'What the artist sees when they open their personal link.', page: 'form', url: RF, api: form('rf') },
    { id: 'rf-review', t: 'Final step', d: 'Everything the artist filled in, before sending. Press any answer to change it.', page: 'form', url: RF, api: form('rf'), hide: 1, run: async w => { await fill(w); [...w.document.querySelectorAll('.x-steps li')].at(-1)?.click(); } },
    { id: 'rf-sent', t: 'Release Form sent', d: 'The end, after sending the Release Form.', page: 'form', url: RF, api: form('rf'), hide: 1, run: async w => { await fill(w); await until(() => w.HZFormEnd); w.document.getElementById('f').requestSubmit(); await until(() => w.document.querySelector('.fe, .done')); } },
    { id: 'rf-used', t: 'Already sent', d: 'The artist opens a link that was already used.', page: 'form', url: RF, api: msg('used') },
    { id: 'rf-expired', t: 'Link expired', d: 'The link is more than 30 days old.', page: 'form', url: RF, api: msg('expired') },
    { id: 'rf-bad', t: 'Link not valid', d: 'The link is wrong or incomplete.', page: 'form', url: RF, api: msg('bad') },
    { id: 'rf-cancelled', t: 'Link cancelled', d: 'You cancelled that link in Links.', page: 'form', url: RF, api: msg('revoked') },
    { id: 'rf-locked', t: 'Link locked', d: 'The link was already opened on 3 other devices.', page: 'form', url: RF, api: msg('devices') },
    { id: 'rf-closed', t: 'Form closed', d: 'The form is set to Closed.', page: 'form', url: RF, api: msg('closed') },
    { id: 'rf-none', t: 'Form not found', d: 'The address does not lead to any form.', page: 'form', url: RF, api: msg('none') },
    { id: 'rf-offline', t: 'No connection', d: 'The artist has no internet when opening it.', page: 'form', url: RF, api: () => { throw new TypeError('Failed to fetch'); } },
    ['Contract'],
    { id: 'ct-open', t: 'Open the contract', d: 'First step: the email that received the contract. Any email works here.', page: 'sign', url: SIGN, gate: 1 },
    { id: 'ct-email', t: 'Wrong email', d: 'The email is not the one that received the contract.', page: 'sign', url: SIGN, gate: 2, run: async w => { const f = await until(() => w.document.getElementById('gate')); f.elements.email.value = 'other@example.com'; f.requestSubmit(); await until(() => !w.document.getElementById('g-err')?.hidden); } },
    { id: 'ct-read', many: 1, t: 'Read and sign', d: 'The contract, ready to sign. You can sign it here and send it: nothing is saved.', page: 'sign', url: SIGN },
    { id: 'ct-pad', many: 1, t: 'Signature window', d: 'Pressing SIGN HERE.', page: 'sign', url: SIGN, run: w => openPad(w) },
    { id: 'ct-placed', many: 1, t: 'Signature in place', d: 'After signing, before sending the contract.', page: 'sign', url: SIGN, run: w => adopt(w) },
    { id: 'ct-wait', many: 1, t: 'Signed, others missing', d: 'This artist has signed and someone else has not yet.', page: 'sign', url: SIGN, signed: () => [team(2), [0]] },
    { id: 'ct-pass', many: 1, t: 'Contract signed', d: 'Everyone has signed: the golden pass, with the signatures of all on the back. Click it to turn it.', page: 'sign', url: SIGN, signed: () => { const a = team(1); return [a, a.map((_, i) => i)]; }, run: async w => { const p = await until(() => w.document.querySelector('.pass')); if (data.n > 1) { await wait(2600); p.click(); } } },
    { id: 'ct-draft', t: 'Draft to review', d: 'The draft exactly as it is sent, with no details filled in. The artist can only read it.', page: 'sign', url: SIGN, draft: 1 },
    { id: 'ct-spot', many: 1, t: 'Signature spot not ready', d: 'The contract has no signature spot yet.', page: 'sign', url: SIGN, spot: 1 },
    { id: 'ct-expired', t: 'Session expired', d: 'The page was left open for 12 hours before sending.', page: 'sign', url: SIGN, expired: 1, hide: 1, run: async w => { await adopt(w); (await until(() => w.document.getElementById('finish'))).click(); await until(() => w.document.getElementById('gate')); } },
    { id: 'ct-bad', t: 'Link not valid', d: 'The contract link is wrong or incomplete.', page: 'sign', url: SIGN, api: msg('bad', 'signMsg') },
    { id: 'ct-void', t: 'Contract cancelled', d: 'You cancelled the contract.', page: 'sign', url: SIGN, api: msg('void', 'signMsg') },
    { id: 'ct-locked', t: 'Link locked', d: 'Too many wrong emails.', page: 'sign', url: SIGN, api: msg('locked', 'signMsg') },
    ['Download gate'],
    { id: 'dl', t: 'Download gate', d: 'Before connecting SoundCloud.', page: 'download', url: GATE, api: () => ({ json: data.gate }) },
    { id: 'dl-ok', t: 'Download ready', d: 'After connecting SoundCloud.', page: 'download', url: GATE + '?dl=preview', api: () => ({ json: data.gate }) },
    { id: 'dl-err', t: 'Connection cancelled', d: 'They pressed Cancel in SoundCloud.', page: 'download', url: GATE + '?error=' + encodeURIComponent('You cancelled the SoundCloud connection.'), api: () => ({ json: data.gate }) },
    { id: 'dl-off', t: 'Not available', d: 'The gate is off or has no file.', page: 'download', url: GATE, api: () => ({ status: 404, json: { message: 'This download is not available.' } }) },
    ['Website'],
    { id: 'stream', t: 'Stream submissions', d: 'horizonrcrds.com/stream while submissions are open.', page: 'stream', url: '/stream', api: ({ method }) => ({ json: method === 'GET' ? { open: true } : { ok: true } }) },
    { id: 'stream-sent', t: 'Stream track sent', d: 'After sending a track for the stream.', page: 'stream', url: '/stream', hide: 1, api: ({ method }) => ({ json: method === 'GET' ? { open: true } : { ok: true } }), run: async w => { const q = i => w.document.getElementById(i); await until(() => !q('wrap').hidden); q('f-name').value = data.artist; q('f-link').value = 'https://soundcloud.com/example/track'; q('f').requestSubmit(); await until(() => !q('done').hidden); } },
    { id: '404', t: 'Page not found', d: 'An address of the website that does not exist.', page: '404', url: '/page-not-found' },
    ['Emails'],
    { id: 'm-accept', many: 1, t: 'Demo accepted', mail: 'demo-accept' },
    { id: 'm-reject', many: 1, t: 'Demo rejected', mail: 'demo-reject' },
    { id: 'm-feedback', many: 1, t: 'Demo feedback', mail: 'demo-feedback' },
    { id: 'm-rf', t: 'Release Form link', mail: 'release-form' },
    { id: 'm-invite', many: 1, t: 'Contract to sign', mail: 'invite' },
    { id: 'm-draft', many: 1, t: 'Draft to review', mail: 'draft' },
    { id: 'm-done', many: 1, t: 'Contract signed', mail: 'done' },
    { id: 'm-content', many: 1, t: 'Two weeks before', mail: 'content' },
    { id: 'm-presave', many: 1, t: 'Pre-save', mail: 'presave' },
    { id: 'm-out', many: 1, t: 'Release day', mail: 'out' },
  ];
  const ALL = SCENES.filter(x => x.id);
  const GROUPS = SCENES.reduce((a, x) => { if (x.id) a.at(-1).list.push(x); else a.push({ t: x[0], list: [] }); return a; }, []);   // (cada sección se abre y se cierra)

  /* ---------- lo que haría el artista ---------- */
  async function until(fn, ms = 12000) { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('preview: timeout'); await wait(40); } }
  // formulario contestado con datos de ejemplo
  async function fill(w) {
    const f = await until(() => w.document.getElementById('f'));
    for (const q of f.querySelectorAll('[data-q]')) {
      const lb = (q.querySelector('label, .lbl')?.textContent || '').toLowerCase().replace(/^\s*\d+/, ''), el = q.querySelector('input:not([type=hidden]):not([hidden]), textarea, select');
      if (!el || el.closest('[hidden]')) continue;
      if (el.type === 'radio' || el.type === 'checkbox') { if (!q.querySelector('input:checked')) el.checked = true; }
      else if (el.tagName === 'SELECT') el.selectedIndex = Math.min(1, el.options.length - 1);
      else el.value = el.type === 'email' ? data.email : el.type === 'url' || /\blink\b|profile|photo/.test(lb) ? 'https://soundcloud.com/example/track'
        : /legal/.test(lb) ? 'Legal name' : /artist name/.test(lb) ? data.artist : /track|title|song name/.test(lb) && el.tagName !== 'TEXTAREA' ? data.track : /\bage\b/.test(lb) ? '27' : 'Example answer';
    }
    await people2(w, f, true);
    f.dispatchEvent(new w.Event('change', { bubbles: true }));
  }
  // demos con varios artistas (el formulario admite tres)
  async function people2(w, f, names) {
    const n = Math.min(3, data.n), co = f.querySelector('.x-mode [data-mode="collab"]'); if (!co || n < 2) return;
    co.click(); await wait(60); if (n === 3) { f.querySelector('.x-mode [data-n="3"]')?.click(); await wait(60); }
    if (names) f.querySelectorAll('.q.x-co[data-k]').forEach(q => { const i = q.querySelector('input'), k = Number(q.dataset.k); if (i) i.value = i.dataset.coField === 'email' ? `artist${k}@example.com` : data.artists[k - 1]; });
  }
  const openPad = async w => { (await until(() => w.document.querySelector('.pdf-box.is-click'))).click(); return until(() => w.document.querySelector('.ds-modal')); };
  async function adopt(w) {
    const m = await openPad(w);
    m.querySelector('[data-tab="type"]').click(); m.querySelector('[data-font="1"]').click();
    const f = m.querySelector('form'); f.elements.agree.checked = true; f.requestSubmit();
    await until(() => w.document.getElementById('finish'));
  }
  // firmas de ejemplo, escritas con las letras de la página de firma
  const HANDS = ["'Herr Von Muellerhoff', cursive", "'Allura', cursive", "'Great Vibes', cursive"];
  async function hand(w, name, i) {
    const font = HANDS[i % 3], c = w.document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
    await Promise.race([w.document.fonts.load(`96px ${font}`, name).catch(() => {}), wait(2000)]);
    x.font = `96px ${font}`; c.width = Math.ceil(x.measureText(name).width) + 120; c.height = 220; x.font = `96px ${font}`; x.fillStyle = '#0d0d33'; x.textBaseline = 'middle'; x.fillText(name, 60, 110);
    const d = x.getImageData(0, 0, c.width, c.height).data; let a = c.width, b = c.height, e = 0, g = 0;
    for (let k = 3, n = 0; k < d.length; k += 4, n++) if (d[k] > 10) { const X = n % c.width, Y = n / c.width | 0; if (X < a) a = X; if (X > e) e = X; if (Y < b) b = Y; if (Y > g) g = Y; }
    if (e <= a) return c.toDataURL();
    const o = w.document.createElement('canvas'); o.width = e - a + 13; o.height = g - b + 13; o.getContext('2d').drawImage(c, 6 - a, 6 - b); return o.toDataURL();
  }

  /* ---------- la página de firma ---------- */
  async function pdf(draft) {
    const k = [draft, data.n, data.artist, data.track].join('|');
    if (!pdfs[k]) pdfs[k] = ctx.fetch(`/api/previews/pdf?draft=${draft}&n=${data.n}`).then(r => r.arrayBuffer()).then(b => draft ? b : ctx.fill(b, { artists: data.artists, track: data.track, email: data.email }));
    try { return (await pdfs[k]).slice(0); } catch (e) { delete pdfs[k]; throw e; }
  }
  function signer(sc) {
    const st = { open: !sc.gate, sign: '', at: Date.now() - 60e3 };
    const view = async w => {
      if (sc.signed) {   // el pase: artistas y track de ejemplo
        const [who, done] = sc.signed();
        const signers = await Promise.all(who.map(async (n, i) => ({ label: n, artist: n, box: null, signed: done.includes(i) ? { at: st.at, name: n, signature: await hand(w, n, i) } : null })));
        return { title: `HORIZON RCRDS RELEASE CONTRACT | ${who.join(' & ')} - ${data.track}`, track: data.track, status: 'signed', draft: false, me: { index: 0, label: who[0], name: who[0], box: null, signed: true }, signers };
      }
      const c = sc.draft ? data.draft : data.contract;
      if (!c) return null;
      // (en la plantilla de 4+ solo está el recuadro del primero)
      const who = sc.draft ? data.artists.slice(0, 1) : data.artists, signers = who.map((n, i) => ({ label: who.length > 1 ? n : '', artist: n, box: c[i] || null, signed: !i && st.sign ? { at: Date.now(), name: n, signature: st.sign } : null }));
      return { title: `HORIZON RCRDS ${sc.draft ? 'DRAFT CONTRACT' : 'RELEASE CONTRACT'} | ${who.join(' & ')}${sc.draft ? '' : ' - ' + data.track}`, track: sc.draft ? '' : data.track, status: 'sent', draft: !!sc.draft,
        me: { index: 0, label: who[0], name: who[0], box: sc.spot ? null : c[0], signed: !!st.sign }, signers };
    };
    return async ({ w, path, method, body }) => {
      const p = path.replace(/^.*\/sign\/[\w-]+/, '');
      if (p === '/open') { if (sc.gate === 2) return { status: 403, json: { message: data.signMsg.email } }; st.open = true; return { json: { ok: true, session: 'preview' } }; }
      if (p === '/event') return { json: { ok: true } };
      if (!st.open) return { json: { gate: true } };
      if (p === '/pdf') return { bytes: await pdf(sc.draft ? 1 : 0) };
      if (p === '/ticket') return { json: { make: true } };
      if (p) return { status: 404, json: {} };
      if (method === 'POST') { if (sc.expired) return { status: 401, json: {} }; st.sign = body.signature; }
      const v = await view(w);
      return v ? { json: v } : { status: 404, json: { message: 'There is no contract template to show here yet.' } };
    };
  }

  /* ---------- conexión con la página (antes de que arranque) ---------- */
  function attach(w) {
    const sc = cur;
    if (!sc?.page || !data || w.frameElement !== box?.querySelector('iframe')) throw new Error('no preview');
    const answer = sc.api || (sc.page === 'sign' ? signer(sc) : () => ({ status: 404, json: {} }));
    w.HZ_FREE = { track: data.track };   // (los formularios dejan pasar de página sin rellenar)
    w.history.replaceState(null, '', sc.url);
    for (const k of ['localStorage', 'sessionStorage']) {   // los borradores y sesiones de esta página no tocan los del navegador
      const m = new Map(); if (k === 'sessionStorage' && sc.page === 'sign' && !sc.gate) m.set('hz_sign_' + TOKEN, 'preview');
      try { Object.defineProperty(w, k, { configurable: true, value: { getItem: x => m.has(x) ? m.get(x) : null, setItem: (x, v) => { m.set(x, String(v)); }, removeItem: x => { m.delete(x); }, clear: () => m.clear(), key: () => null, get length() { return m.size; } } }); } catch { /* nada */ }
    }
    try { w.navigator.sendBeacon = () => true; } catch { /* nada */ }
    const real = w.fetch.bind(w);
    w.fetch = async (u, o = {}) => {
      const url = new URL(typeof u === 'string' ? u : u.url || String(u), location.origin), method = (o.method || 'GET').toUpperCase();
      if (url.origin === location.origin && !url.pathname.startsWith('/api/') && method === 'GET') return real(u, o);   // (portadas y letras, de verdad)
      if (url.origin !== location.origin || !/^\/api\/public\/(forms|sign|download|stream)\b/.test(url.pathname)) return new w.Response('{}', { status: 200 });
      let body = {}; try { body = JSON.parse(o.body || '{}'); } catch { /* nada */ }
      const r = await answer({ w, path: url.pathname, method, body });
      return r.bytes ? new w.Response(r.bytes, { status: 200 }) : new w.Response(JSON.stringify(r.json || {}), { status: r.status || 200, headers: { 'Content-Type': 'application/json' } });
    };
    // los enlaces y descargas no llevan a ningún sitio
    w.addEventListener('click', e => {
      const a = e.target.closest?.('a[href], #go, #dl'); if (!a || /^(#|blob:)/.test(a.getAttribute('href') || '')) return;
      e.preventDefault(); e.stopImmediatePropagation(); ctx.toast('It is a preview: this button does nothing here.');
    }, true);
    w.addEventListener('keydown', e => { if (e.key === 'Escape' && full && !w.document.querySelector('.ds-modal')) setFull(false); });
    const root = w.document.documentElement, show = () => { root.style.visibility = ''; ready(w); };
    if (sc.hide) root.style.visibility = 'hidden';
    w.document.addEventListener('DOMContentLoaded', async () => {
      if (!sc.hide) ready(w);
      try { await sc.run?.(w); } catch (e) { if (w.frameElement) console.error(e); }
      show();
    });
  }
  const ready = w => { if (w.frameElement && w.frameElement === box?.querySelector('iframe')) box.querySelector('.pvw-fit').classList.add('ok'); };

  /* ---------- sección del panel ---------- */
  const I = { down: '<path d="m6 9 6 6 6-6"/>', pc: '<rect x="3" y="4.5" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16.5V20"/>', phone: '<rect x="7" y="3" width="10" height="18" rx="2.2"/><path d="M11 18h2"/>', again: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4.5h-4.5"/>', full: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>', close: '<path d="m6 6 12 12M18 6 6 18"/>' };
  const ico = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${I[k]}</svg>`;
  const small = () => innerWidth <= 900;
  function mount() {
    const btn = (act, k, label) => `<button type="button" data-pv="${act}" title="${label}" aria-label="${label}">${ico(k)}</button>`;
    box.innerHTML = `
      <section class="pvw-list"><header><p class="eyebrow">What artists see</p><h1>PREVIEWS</h1></header>
        <div class="pvw-who"><label>Artist<input name="artist" maxlength="80" autocomplete="off" spellcheck="false"></label><label>Track<input name="track" maxlength="80" autocomplete="off" spellcheck="false"></label>
          <div class="pvw-n"><span id="pvw-n">People</span><div class="pvw-seg" role="group" aria-labelledby="pvw-n">${[1, 2, 3, 4].map(n => `<button type="button" data-n="${n}">${n}</button>`).join('')}</div></div></div>
        <nav class="pvw-nav" aria-label="Screens">${GROUPS.map(g => `<details name="pvw"><summary>${esc(g.t)}<small>${g.list.length}</small>${ico('down')}</summary>${g.list.map(x => `<button type="button" data-scene="${x.id}">${esc(x.t)}</button>`).join('')}</details>`).join('')}</nav></section>
      <section class="pvw-stage none"><header class="pvw-bar"><div class="pvw-tt"><b></b><small></small></div>
        <div class="pvw-seg" role="group" aria-label="Screen size">${btn('pc', 'pc', 'Computer')}${btn('phone', 'phone', 'Phone')}</div>
        <div class="pvw-acts">${btn('again', 'again', 'Play again')}${btn('full', 'full', 'Full screen')}${btn('close', 'close', 'Close')}</div></header>
        <div class="pvw-view"><div class="pvw-fit"><p class="pvw-msg">Open a section and choose a screen.</p></div></div></section>`;
    box.querySelector('.pvw-list').addEventListener('click', e => { const b = e.target.closest('[data-scene]'); if (b) pick(b.dataset.scene, true); });
    box.querySelector('.pvw-n').addEventListener('click', e => { const n = Number(e.target.closest('[data-n]')?.dataset.n); if (n && n !== data?.n) { people = n; paintN(n); load(); } });
    box.querySelector('.pvw-nav').addEventListener('keydown', e => {
      if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !e.target.dataset.scene) return;
      const i = ALL.indexOf(cur) + (e.key === 'ArrowDown' ? 1 : -1); e.preventDefault(); if (ALL[i]) { pick(ALL[i].id); box.querySelector('.on[data-scene]').focus(); }
    });
    box.querySelector('.pvw-bar').addEventListener('click', e => {
      const a = e.target.closest('[data-pv]')?.dataset.pv; if (!a) return;
      if (a === 'pc' || a === 'phone') { mode = a; play(); } else if (a === 'again') play(); else setFull(a === 'full' && !full);
    });
    box.querySelector('.pvw-who').addEventListener('input', e => { names[e.target.name] = e.target.value; clearTimeout(timer); timer = setTimeout(load, 500); });
  }
  const paintN = n => box.querySelectorAll('[data-n]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.n) === n)));
  function setFull(on) {
    full = on; box.classList.toggle('full', on); document.documentElement.classList.toggle('pvw-open', on);
    if (!on && small()) box.querySelector('.pvw-fit').replaceChildren(); else fit();
  }
  function pick(id, tap) {
    cur = ALL.find(x => x.id === id) || ALL[0];
    box.querySelector('.pvw-stage').classList.remove('none');
    box.querySelectorAll('[data-scene]').forEach(b => { const on = b.dataset.scene === cur.id; b.classList.toggle('on', on); if (on) { b.setAttribute('aria-current', 'true'); b.closest('details').open = true; if (!tap) b.scrollIntoView({ block: 'nearest' }); } else b.removeAttribute('aria-current'); });
    const pn = box.querySelector('.pvw-n'), off = !cur.many && !small();   // (en el móvil se elige antes de abrir la pantalla)
    pn.classList.toggle('off', off); pn.title = off ? 'This screen is the same with any number of people' : ''; pn.querySelectorAll('button').forEach(b => { b.disabled = off; });
    if (tap && small()) setFull(true);
    play();
  }
  function play() {
    if (!cur || (small() && !full)) return;
    const host = box.querySelector('.pvw-fit'), m = cur.mail && data?.mails[cur.mail];
    box.querySelector('.pvw-tt b').textContent = m ? m.subject : cur.t;
    box.querySelector('.pvw-tt small').textContent = m ? 'From HORIZON RCRDS <' + m.from + '>' : cur.d || '';
    box.querySelectorAll('.pvw-bar .pvw-seg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pv === mode)));
    host.className = 'pvw-fit ' + mode + (m ? ' mail' : '');
    if (err || !data) { host.innerHTML = `<p class="pvw-msg">${esc(err || 'Loading…')}</p>`; fit(); return; }
    const f = document.createElement('iframe'); f.title = cur.t;
    if (cur.mail) {
      if (!m) { host.innerHTML = '<p class="pvw-msg">This email is not available.</p>'; return; }
      f.setAttribute('sandbox', ''); f.srcdoc = m.html.replace('<head>', '<head><base target="_blank">'); f.onload = () => host.classList.add('ok');
    } else { f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads'); f.src = '/preview/' + cur.page; }
    host.replaceChildren(f); fit();
  }
  // ordenador: la pantalla de un portátil (1440 × 800-900) entera, a escala. Móvil: 390 × 780
  function fit() {
    const v = box?.querySelector('.pvw-view'), h = box?.querySelector('.pvw-fit'), f = h?.querySelector('iframe'); if (!f) return;
    const W = v.clientWidth, H = v.clientHeight, phone = mode === 'phone', mail = !!cur.mail;
    let w = phone ? 390 : mail ? W : 1440, t = phone ? Math.max(660, Math.min(780, H)) : mail ? H : Math.max(800, Math.min(900, H * Math.max(1, 1440 / W)));
    if (phone ? small() : full && W >= 1100) { w = W; t = H; }   // en el móvil, o a pantalla completa en el ordenador: tamaño real
    const k = Math.min(1, W / w, H / t);
    f.style.width = w + 'px'; f.style.height = t + 'px'; f.style.transform = k < 1 ? `scale(${k})` : '';
    h.style.width = Math.floor(w * k) + 'px'; h.style.height = Math.floor(t * k) + 'px';
  }
  async function load() {
    const n = ++loadN; err = '';
    try {
      const d = await ctx.api('GET', `/api/previews?artist=${encodeURIComponent(names.artist.trim())}&track=${encodeURIComponent(names.track.trim())}&n=${people}`);
      if (n !== loadN) return; data = d;
    } catch (e) { if (n !== loadN) return; err = e.message; }
    if (!box) return;
    const a = box.querySelector('[name=artist]'), t = box.querySelector('[name=track]'); if (data) { a.placeholder = data.artist; t.placeholder = data.track; paintN(data.n); }
    play();
  }
  addEventListener('resize', () => { if (box) fit(); });
  addEventListener('keydown', e => { if (e.key === 'Escape' && full && box) setFull(false); });
  window.HZPreview = {
    attach,
    enter(c) {
      ctx = c; const el = document.querySelector('#main .pvw'); if (!el || el === box) return;
      box = el; full = false; mode ||= small() ? 'phone' : 'pc'; mount();
      for (const k of ['artist', 'track']) box.querySelector(`[name=${k}]`).value = names[k];
      cur = null; load();   // (todo cerrado hasta que se elige una pantalla)
    },
    leave() { if (!box) return; clearTimeout(timer); loadN++; if (full) document.documentElement.classList.remove('pvw-open'); box = null; full = false; data = null; pdfs = {}; },
  };
})();
