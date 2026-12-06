/* HORIZON RCRDS — Panel → Stream.
   El modo stream del panel de NEUTRO, con todo lo que tenía (cola, reproductor de SoundCloud / YouTube / Spotify /
   Drive / Dropbox, Listened con Undo, Save, Delete, ruleta, Recently listened, Auto-clean, Clean all, abrir/cerrar
   envíos, buscar, ordenar, esconder la cola, volumen) y el diseño de Horizon. Los tracks llegan desde /stream.
   admin.js lo abre con HZStream.enter({ api, canEdit, confirm, exit }) y lo cierra con HZStream.leave(). */
'use strict';
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const POLL_MS = 3000;
  const ICON = {
    back: '<svg viewBox="0 0 24 24"><path d="M11 17l-5-5 5-5M4 12h16"/></svg>',
    wheel: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 3v9l6 3"/></svg>',
    dots: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>',
    chev: '<svg class="hzs-chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    hist: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>',
    sort: '<svg viewBox="0 0 24 24"><path d="M3 7h13M3 12h9M3 17h5M17 7v13M17 7l-4 4M17 7l4 4"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    left: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
    fs: '<svg viewBox="0 0 24 24"><path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3"/></svg>',
  };

  let ctx = null;            // { api, canEdit, confirm, exit }
  let root = null, built = false, active = false;
  let all = [];              // tracks (todos menos la papelera)
  let ver = 0, gateOpen = false, autoClean = false, loaded = false, pollTimer = 0;
  let selId = null, query = '', sortRev = false, lastRendered = null, pending = false, pendingId = null;
  let toastTimer = 0, titleReq = 0;
  let scWidget = null, ytPlayer = null, dbAudio = null, playingEl = null;
  let volume = 80, volBeforeMute = 80;
  const scCache = new Map(), ytTitles = new Map(), spCache = new Map(), drTitles = new Map(), drRaw = new Map();
  const el = {};

  /* ---------------- servidor ---------------- */
  const ms = s => Number(s?.submitted_at) || 0;
  async function load() {
    try {
      const r = await ctx.api('GET', '/api/stream' + (loaded ? '?v=' + ver : ''));
      gateOpen = r.open; autoClean = r.autoclean; updateToggles();
      if (r.same) return;
      ver = r.v; loaded = true;
      all = r.items || [];
      changed();
    } catch (e) { if (!loaded) { el.list.innerHTML = `<p class="hzs-list-empty">${esc(e.message)}</p>`; } }
  }
  function poll() {
    clearTimeout(pollTimer);
    if (!active) return;
    pollTimer = setTimeout(async () => { if (!document.hidden) await load(); poll(); }, POLL_MS);
  }
  function changed() {
    renderList();
    histLabel();
    if (el.hist.classList.contains('open')) renderHist();
  }
  const noEdit = () => { if (ctx.canEdit()) return false; toast('Your role can only look at Stream.'); return true; };
  // cambio de estado: se ve al momento y se guarda en el servidor (si falla, vuelve atrás)
  async function setStatus(id, status) {
    const s = all.find(x => x.id === id); if (!s) return false;
    const before = { ...s };
    s.status = status;
    if (status === 'listened') s.listened_at = Date.now();
    if (status === 'new') { s.listened_at = null; s.restored_at = Date.now(); }
    if (status === 'deleted') all = all.filter(x => x.id !== id);
    try { await ctx.api('POST', '/api/stream/' + id, { status }); return true; }
    catch (e) {
      if (status === 'deleted') all.push(before); else Object.assign(s, before);
      all.sort((a, b) => ms(a) - ms(b));
      toast(e.message); changed(); return false;
    } finally { load(); }
  }

  /* ---------------- enlaces ---------------- */
  function normUrl(raw) {
    const t = String(raw || '').trim(); if (!t) return null;
    try { return new URL(t); } catch { try { return new URL('https://' + t); } catch { return null; } }
  }
  const hostOf = u => { const x = normUrl(u); return x ? x.hostname.replace(/^www\./, '') : null; };
  const isSC = h => h === 'soundcloud.com' || h === 'on.soundcloud.com' || h === 'm.soundcloud.com';
  const isYT = h => h === 'youtube.com' || h === 'youtu.be' || h === 'music.youtube.com' || h === 'm.youtube.com';
  const canTitle = h => isSC(h) || isYT(h) || h === 'dropbox.com' || h === 'open.spotify.com' || h === 'drive.google.com';
  // id del archivo de un enlace de Google Drive (…/file/d/ID/… o …?id=ID)
  function driveId(u) {
    const m = u.pathname.match(/^\/(?:u\/\d+\/)?file\/d\/([\w-]+)/), id = m ? m[1] : u.searchParams.get('id');
    return id && /^[\w-]{10,100}$/.test(id) ? id : null;
  }
  const scColor = () => (getComputedStyle(root).getPropertyValue('--s-acc').trim().match(/^#([0-9a-f]{6})$/i) || [, 'ffffff'])[1];
  function embedInfo(link, host) {
    if (!host) return null;
    const u = normUrl(link); if (!u) return null;
    if (isSC(host)) return { type: 'sc', src: u.toString() };
    if (isYT(host)) {
      let id = null;
      if (host === 'youtu.be') id = u.pathname.slice(1);
      else if (u.pathname === '/watch') id = u.searchParams.get('v');
      else if (u.pathname.startsWith('/embed/')) id = u.pathname.split('/embed/')[1];
      else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/shorts/')[1];
      id = (id || '').split(/[?&/]/)[0];
      if (!/^[\w-]{6,20}$/.test(id)) return null;
      return { type: 'yt', src: `https://www.youtube.com/embed/${id}?enablejsapi=1&origin=${encodeURIComponent(location.origin)}` };
    }
    if (host === 'open.spotify.com') {
      const m = u.pathname.match(/^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist|artist|show|episode)\/([a-zA-Z0-9]{22})/);
      // la altura de Spotify: 152 (un track / episodio) o 352 (álbum, playlist…)
      return m ? { type: 'sp', src: `https://open.spotify.com/embed/${m[1]}/${m[2]}`, abs: `https://open.spotify.com/${m[1]}/${m[2]}`, h: m[1] === 'track' || m[1] === 'episode' ? 152 : 352 } : null;
    }
    if (host === 'drive.google.com') {
      const id = driveId(u);
      return id ? { type: 'dr', id, src: `https://drive.google.com/file/d/${id}/preview` } : null;
    }
    // Dropbox: el archivo de verdad está en dl.dropboxusercontent.com (www.dropbox.com da una página, no el audio)
    if (host === 'dropbox.com') {
      if (!/\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(u.pathname)) return null;
      const d = new URL(u.toString()); d.hostname = 'dl.dropboxusercontent.com'; d.searchParams.delete('st'); d.searchParams.delete('e'); d.searchParams.set('dl', '1');
      return { type: 'db', src: d.toString() };
    }
    return null;
  }
  async function scOembed(abs) {
    let c = scCache.get(abs);
    if (!c) {
      const r = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(abs)}&auto_play=false&color=%23${scColor()}`);
      if (!r.ok) throw new Error('oEmbed ' + r.status);
      const d = await r.json();
      c = { html: d.html, title: d.title || null }; scCache.set(abs, c);
    }
    return c;
  }
  async function spOembed(abs) {
    let c = spCache.get(abs);
    if (!c) {
      const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(abs)}`);
      if (!r.ok) throw new Error('oEmbed ' + r.status);
      const d = await r.json();
      c = { title: d.title || null, h: Number(d.height) || 0 }; spCache.set(abs, c);
    }
    return c;
  }
  async function trackTitle(link) {
    const host = hostOf(link), u = normUrl(link), abs = u ? u.toString() : link;
    try {
      if (host === 'open.spotify.com') { const i = embedInfo(link, host); return i ? (await spOembed(i.abs)).title : null; }
      if (host === 'drive.google.com') {
        const id = u && driveId(u); if (!id) return null;
        if (!drTitles.has(id)) drTitles.set(id, ctx.api('GET', '/api/stream/title?drive=' + encodeURIComponent(id)).then(r => { drRaw.set(id, r.title || ''); return r.title || null; }).catch(() => { drTitles.delete(id); return null; }));
        const t = await drTitles.get(id);
        return t ? t.replace(/\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/i, '') : null;
      }
      if (host === 'dropbox.com') { const last = u?.pathname.split('/').pop(); if (!last) return null; try { return decodeURIComponent(last); } catch { return last; } }
      if (isSC(host)) return (await scOembed(abs)).title;
      if (isYT(host)) {
        let t = ytTitles.get(abs);
        if (!t) { const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(abs)}`); if (!r.ok) return null; t = (await r.json()).title || null; if (t) ytTitles.set(abs, t); }
        return t;
      }
    } catch { /* se queda el dominio */ }
    return null;
  }
  // «Track by Artist» → «Track» (el nombre ya sale encima; solo SoundCloud lo pone así)
  function noBy(t, link) { if (!t || !isSC(hostOf(link))) return t; const i = t.toLowerCase().lastIndexOf(' by '); return i < 0 ? t : (t.slice(0, i).trim() || t); }

  /* ---------------- reproductores ---------------- */
  let scApi = null, ytApi = null;
  const loadScript = src => new Promise((ok, ko) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => ko(new Error('Could not load ' + src)); document.head.appendChild(s); });
  const loadSC = () => scApi || (scApi = loadScript('https://w.soundcloud.com/player/api.js').then(() => window.SC));
  const loadYT = () => ytApi || (ytApi = new Promise(ok => {
    if (window.YT?.Player) return ok();
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { if (typeof prev === 'function') prev(); ok(); };
    loadScript('https://www.youtube.com/iframe_api').catch(() => {});
  }));
  const perceptual = v => (v * v) / 100;   // el oído no es lineal: así el volumen baja de forma pareja
  function pauseAll() {
    try {
      if (scWidget) scWidget.pause();
      if (ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
      if (dbAudio && !dbAudio.paused) dbAudio.pause();
    } catch { /* nada */ }
    playingEl = null;
  }
  function applyVolume() {
    const v = perceptual(volume);
    try { scWidget?.setVolume(v); } catch { /* nada */ }
    try { ytPlayer?.setVolume?.(v); } catch { /* nada */ }
    if (dbAudio) dbAudio.volume = v / 100;
  }
  function setVolume(v) {
    volume = clamp(Math.round(v), 0, 100);
    el.volRange.value = volume; el.volVal.textContent = volume + '%';
    el.vol.classList.toggle('is-muted', volume === 0);
    el.volRange.style.background = `linear-gradient(to right, #fff ${volume}%, #2a2a2a ${volume}%)`;
    applyVolume();
  }

  async function renderEmbed(s) {
    const link = s.link || '', host = hostOf(link), info = embedInfo(link, host), w = el.embed;
    w.className = 'hzs-embed';
    el.vol.classList.remove('is-na'); el.vol.title = '';
    if (ytPlayer?.destroy) { try { ytPlayer.destroy(); } catch { /* nada */ } }
    scWidget = null; ytPlayer = null; dbAudio = null; playingEl = null;
    const href = normUrl(link)?.toString() || '';
    const open = href ? ` — <a href="${esc(href)}" target="_blank" rel="noopener noreferrer">open it directly</a>` : '';
    if (!info) { w.innerHTML = `<p class="hzs-embed-msg">${host ? 'No inline player for this link' + open + '.' : 'Invalid link.'}</p>`; return; }
    if (info.type === 'sc') {
      w.classList.add('sc');
      let html;
      if (scCache.get(info.src)?.html) html = scCache.get(info.src).html;
      else {
        w.innerHTML = '<p class="hzs-embed-msg">Loading player…</p>';
        try { html = (await scOembed(info.src)).html; } catch { if (selId === s.id) w.innerHTML = `<p class="hzs-embed-msg">Couldn’t load the SoundCloud player${open}.</p>`; return; }
        if (selId !== s.id) return;
      }
      // solo el iframe del reproductor de SoundCloud (nada más del HTML que devuelve)
      const src = (String(html).match(/src="(https:\/\/w\.soundcloud\.com\/player\/\?[^"]+)"/) || [])[1];
      if (!src) { w.innerHTML = `<p class="hzs-embed-msg">Couldn’t load the SoundCloud player${open}.</p>`; return; }
      w.innerHTML = `<iframe src="${src}" allow="autoplay" scrolling="no" title="SoundCloud player"></iframe>`;
      const iframe = w.querySelector('iframe');
      try {
        const SC = await loadSC(); if (selId !== s.id) return;
        const wg = SC.Widget(iframe);
        wg.bind(SC.Widget.Events.READY, () => { if (selId !== s.id) return; scWidget = wg; wg.setVolume(perceptual(volume)); });
        wg.bind(SC.Widget.Events.PLAY, () => { if (selId === s.id) playingEl = iframe; });
        wg.bind(SC.Widget.Events.PAUSE, () => { if (playingEl === iframe) playingEl = null; });
        wg.bind(SC.Widget.Events.FINISH, () => { if (playingEl === iframe) playingEl = null; });
      } catch { /* el reproductor funciona igual, sin volumen del panel */ }
      return;
    }
    // Spotify: su reproductor tal cual, a su altura y sin marco (su volumen es el suyo: el del panel no le llega)
    if (info.type === 'sp') {
      w.classList.add('sp', 'bare');
      el.vol.classList.add('is-na'); el.vol.title = 'Spotify uses its own volume';
      const h = spCache.get(info.abs)?.h || info.h;
      w.innerHTML = `<iframe src="${esc(info.src)}" style="height:${h}px" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" title="Spotify player"></iframe>`;
      spOembed(info.abs).then(c => { const f = w.querySelector('iframe'); if (selId === s.id && f && c.h) f.style.height = c.h + 'px'; }).catch(() => {});
      return;
    }
    // Google Drive: su vista previa a la altura de su reproductor de audio, sin marco (un vídeo, en 16:9).
    // (el archivo directo no vale: Drive no deja que otra web lo cargue en un <audio>)
    if (info.type === 'dr') {
      w.classList.add('dr', 'bare');
      el.vol.classList.add('is-na'); el.vol.title = 'Google Drive uses its own volume';
      w.innerHTML = `<iframe src="${esc(info.src)}" allow="autoplay; fullscreen" title="Google Drive player"></iframe>`;
      trackTitle(link).then(t => { if (selId === s.id && /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(drRaw.get(info.id) || '')) w.classList.add('vid'); });
      return;
    }
    if (info.type === 'db') {
      w.innerHTML = `<audio controls preload="none" src="${esc(info.src)}"></audio>`;
      const a = w.querySelector('audio'); dbAudio = a; a.volume = perceptual(volume) / 100;
      a.addEventListener('play', () => { playingEl = a; });
      a.addEventListener('pause', () => { if (playingEl === a) playingEl = null; });
      a.addEventListener('error', () => { w.innerHTML = `<p class="hzs-embed-msg">This Dropbox file can’t be played here${open}.</p>`; });
      return;
    }
    w.classList.add(info.type);
    const yt = info.type === 'yt';
    w.innerHTML = `<iframe src="${esc(info.src)}" allow="${yt ? 'autoplay; fullscreen' : 'autoplay; encrypted-media'}"${yt ? ' allowfullscreen' : ''} loading="lazy" title="Player"></iframe>${yt ? `<button type="button" class="hzs-fs" data-s="fs" title="Full screen" aria-label="Full screen">${ICON.fs}</button>` : ''}`;
    if (!yt) return;
    const iframe = w.querySelector('iframe'); iframe.id = 'hzs-yt-' + Math.random().toString(36).slice(2);
    try {
      await loadYT(); if (selId !== s.id || !iframe.isConnected) return;
      const pl = new YT.Player(iframe.id, { events: {
        onReady: () => { if (selId !== s.id) return; ytPlayer = pl; pl.setVolume(perceptual(volume)); },
        onStateChange: e => { if (selId !== s.id) return; if (e.data === 1) playingEl = iframe; else if ((e.data === 2 || e.data === 0) && playingEl === iframe) playingEl = null; },
        onError: e => { const c = e.data; w.innerHTML = `<p class="hzs-embed-msg">${c === 101 || c === 150 ? 'This video can’t be embedded — the owner turned embedding off' : c === 100 ? 'This video is unavailable — it may have been removed or made private' : 'Couldn’t load this YouTube video'}${open}.</p>`; },
      } });
    } catch { /* nada */ }
  }

  /* ---------------- la cola ---------------- */
  function queue() {
    let items = all.filter(s => (s.status || 'new') === 'new').sort((a, b) => ms(a) - ms(b));
    if (sortRev) items.reverse();
    if (query) items = items.filter(s => [s.name, s.link, s.note].filter(Boolean).join(' ').toLowerCase().includes(query));
    return items;
  }
  function renderList() {
    const items = queue(), total = all.filter(s => (s.status || 'new') === 'new').length;
    el.count.innerHTML = `<b>${total}</b> track${total === 1 ? '' : 's'} in queue`;
    if (!items.some(s => s.id === selId)) selId = items[0]?.id || null;
    if (!items.length) el.list.innerHTML = `<p class="hzs-list-empty">${!loaded ? 'Loading…' : query ? 'No matches.' : 'Nothing in the queue yet.'}</p>`;
    else {
      el.list.innerHTML = items.map((s, i) => `<button type="button" class="hzs-item${s.id === selId ? ' active' : ''}" data-id="${esc(s.id)}">
        <span class="hzs-item-num">${i + 1}</span><span class="hzs-item-txt"><span class="hzs-item-name">${esc(s.name || 'Unnamed')}</span><span class="hzs-item-sub" data-sub="${esc(s.id)}">${esc(hostOf(s.link) || 'invalid link')}</span></span></button>`).join('');
      for (const s of items) if (canTitle(hostOf(s.link))) trackTitle(s.link).then(t => { const x = el.list.querySelector(`[data-sub="${CSS.escape(s.id)}"]`); if (t && x) x.textContent = noBy(t, s.link); });
    }
    renderSelected();
  }
  function select(id) { selId = id; renderList(); }
  function renderSelected() {
    if (pending && selId === pendingId) return;   // (una acción a medias: no se vuelve a pintar la tarjeta)
    const s = all.find(x => x.id === selId && (x.status || 'new') === 'new');
    if (!s) {
      if (lastRendered) { pauseAll(); el.embed.innerHTML = ''; el.embed.className = 'hzs-embed'; el.vol.classList.remove('is-na'); el.vol.title = ''; }
      el.card.hidden = true; el.empty.hidden = !loaded; lastRendered = null; return;
    }
    el.empty.hidden = true; el.card.hidden = false;
    el.listened.disabled = el.save.disabled = el.del.disabled = false;
    const isNew = s.id !== lastRendered;
    lastRendered = s.id;
    el.card.classList.remove('exiting');
    if (isNew) { el.card.classList.add('entering'); requestAnimationFrame(() => requestAnimationFrame(() => el.card.classList.remove('entering'))); }
    el.artist.textContent = s.name || 'Unnamed';
    el.note.hidden = !s.note; el.note.textContent = s.note || '';
    // solo al cambiar de track (un envío nuevo no corta lo que suena)
    if (isNew) {
      const id = ++titleReq, host = hostOf(s.link);
      el.title.textContent = canTitle(host) ? 'Loading title…' : (host || 'Untitled');
      if (canTitle(host)) trackTitle(s.link).then(t => { if (id === titleReq) el.title.textContent = noBy(t, s.link) || host || 'Untitled'; });
      renderEmbed(s);
    }
  }
  function act(status) {
    if (pending || noEdit()) return;
    const s = all.find(x => x.id === selId); if (!s) return;
    pending = true; pendingId = s.id;
    el.listened.disabled = el.save.disabled = el.del.disabled = true;
    el.card.classList.add('exiting');
    const info = { id: s.id, title: el.title.textContent && el.title.textContent !== 'Loading title…' ? el.title.textContent : (s.name || 'this track') };
    setTimeout(async () => {
      pauseAll();
      pending = false; pendingId = null;
      const p = setStatus(s.id, status);
      changed();
      if (await p) { if (status === 'listened') showToast(`Marked “${info.title}” as listened.`, info.id); }
      else el.card.classList.remove('exiting');
    }, 260);
  }
  function showToast(text, undoId) {
    clearTimeout(toastTimer);
    el.toastTxt.textContent = text; el.toastUndo.hidden = !undoId; el.toast.hidden = false;
    el.toastUndo.onclick = async () => { clearTimeout(toastTimer); el.toast.hidden = true; await setStatus(undoId, 'new'); changed(); };
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, undoId ? 7000 : 4000);
  }
  const toast = msg => showToast(msg, null);
  function goTo(id) {
    if (query) { query = ''; el.search.value = ''; el.searchX.hidden = true; }
    select(id);
    const row = el.list.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (row) { row.classList.add('wheel-hl'); row.scrollIntoView({ behavior: 'smooth', block: 'center' }); setTimeout(() => row.classList.remove('wheel-hl'), 2200); }
  }

  /* ---------------- envíos abiertos / Auto-clean / Clean all ---------------- */
  function updateToggles() {
    el.gate.classList.toggle('is-open', gateOpen);
    el.gateTxt.textContent = `Submissions: ${gateOpen ? 'open' : 'closed'}`;
    el.auto.classList.toggle('is-on', autoClean);
    el.autoTxt.textContent = `Auto-clean: ${autoClean ? 'on' : 'off'}`;
  }
  async function toggle(btn, body) {
    if (noEdit()) return;
    btn.disabled = true;
    try { const r = await ctx.api('POST', '/api/stream/settings', body); gateOpen = r.open; autoClean = r.autoclean; updateToggles(); load(); }
    catch (e) { toast(e.message); }
    finally { btn.disabled = false; }
  }
  async function clean(what, btn) {
    if (noEdit()) return;
    const n = what === 'listened' ? all.filter(s => s.status === 'listened').length : all.length;
    if (!n) return;
    const msg = what === 'listened' ? `Clear all ${n} listened track(s) from this list? They go to the trash (it empties itself after 30 days).` : `Send all ${n} track(s) to the trash? It empties itself after 30 days.`;
    if (!(await ctx.confirm(msg, 'Send to trash'))) return;
    btn.disabled = true;
    try { await ctx.api('POST', '/api/stream/clean', { what }); all = what === 'listened' ? all.filter(s => s.status !== 'listened') : []; changed(); load(); }
    catch (e) { toast(e.message); }
    finally { btn.disabled = false; }
  }

  /* ---------------- Recently listened ---------------- */
  const listened = () => all.filter(s => s.status === 'listened').sort((a, b) => (Number(b.listened_at) || 0) - (Number(a.listened_at) || 0));
  function histLabel() { const n = listened().length; el.histLabel.textContent = `Recently listened${n ? ` (${n})` : ''}`; }
  function renderHist() {
    const items = listened(); histLabel();
    el.histClear.hidden = !items.length;
    if (!items.length) { el.histRows.innerHTML = '<p class="hzs-hist-empty">Nothing marked as listened yet.</p>'; return; }
    el.histRows.innerHTML = items.map(s => `<div class="hzs-hist-row"><div class="hzs-hist-txt"><div class="hzs-hist-name">${esc(s.name || 'Unnamed')}</div><div class="hzs-hist-sub" data-hsub="${esc(s.id)}">${esc(hostOf(s.link) || 'invalid link')}</div></div>
      <button type="button" class="hzs-pill" data-restore="${esc(s.id)}">Restore</button></div>`).join('');
    for (const s of items) if (canTitle(hostOf(s.link))) trackTitle(s.link).then(t => { const x = el.histRows.querySelector(`[data-hsub="${CSS.escape(s.id)}"]`); if (t && x) x.textContent = noBy(t, s.link); });
  }
  function openModal(m) { m.classList.add('open'); m.querySelector('.hzs-modal-x').focus(); }
  function closeModal(m) { m.classList.remove('open'); }

  /* ---------------- ruleta ---------------- */
  let wheelEntries = [], spinning = false, spinTimer = null, rotation = 0, skipped = new Set(), tickRaf = null, audioCtx = null;
  // una porción por PERSONA (no por track): mandar 5 tracks no da más opciones; si sale, eliges cuál
  function candidates() {
    let items = all.filter(s => s.status !== 'listened');
    if (query) items = items.filter(s => [s.name, s.link, s.note].filter(Boolean).join(' ').toLowerCase().includes(query));
    const g = new Map();
    for (const s of items) { const label = (s.name || 'Unnamed').trim() || 'Unnamed', k = label.toLowerCase(); if (!g.has(k)) g.set(k, { label, tracks: [] }); g.get(k).tracks.push({ id: s.id, link: s.link || '' }); }
    return [...g.values()].filter(x => !skipped.has(x.label.toLowerCase())).map(x => ({ ...x, weight: 1 }));
  }
  function palette() {
    const m = (getComputedStyle(root).getPropertyValue('--s-acc').trim().match(/^#([0-9a-f]{6})$/i) || [, 'ffffff'])[1];
    const n = parseInt(m, 16), r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255;
    const mix = k => '#' + [r, g, b].map(c => Math.round(c * k + 12 * (1 - k)).toString(16).padStart(2, '0')).join('');
    return ['#' + m, '#161616', mix(.55), '#262626', mix(.3), '#0f0f0f'];
  }
  const ink = hex => { const n = parseInt(hex.slice(1), 16); return (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) > 150 ? '#000' : '#fff'; };
  function wheelSvg(entries) {
    const n = entries.length, size = 460, c = size / 2, r = size / 2, total = entries.reduce((a, e) => a + e.weight, 0), cols = palette();
    const fs = n > 30 ? 12 : n > 20 ? 13 : n > 12 ? 15 : 17, inner = r * .22, outer = r * .94, maxCh = Math.max(3, Math.floor((outer - inner) / (fs * .5)));
    let cur = 0, svg = `<svg viewBox="0 0 ${size} ${size}">`;
    entries.forEach((e, i) => {
      const ang = e.weight / total * 360, a0 = cur - 90, a1 = a0 + ang; cur += ang;
      const p = a => [c + r * Math.cos(a * Math.PI / 180), c + r * Math.sin(a * Math.PI / 180)];
      const [x1, y1] = p(a0), [x2, y2] = p(a1), col = cols[i % cols.length];
      svg += `<path d="M${c},${c} L${x1},${y1} A${r},${r} 0 ${ang > 180 ? 1 : 0} 1 ${x2},${y2} Z" fill="${col}" stroke="#050505" stroke-width="1"/>`;
      if (ang >= 3) {
        const mid = a0 + ang / 2, norm = ((mid % 360) + 360) % 360, flip = norm > 90 && norm < 270;
        const lx = c + outer * Math.cos(mid * Math.PI / 180), ly = c + outer * Math.sin(mid * Math.PI / 180);
        const t = e.label.length > maxCh ? e.label.slice(0, Math.max(1, maxCh - 1)).trimEnd() + '…' : e.label;
        svg += `<text x="${lx}" y="${ly}" fill="${ink(col)}" font-size="${fs}" font-family="Bebas Neue, sans-serif" letter-spacing="1" text-anchor="${flip ? 'start' : 'end'}" dominant-baseline="middle" transform="rotate(${flip ? mid + 180 : mid}, ${lx}, ${ly})">${esc(t)}</text>`;
      }
    });
    return svg + '</svg>';
  }
  function renderWheel() {
    wheelEntries = candidates();
    el.result.textContent = ''; rotation = 0;
    el.wheel.style.transition = 'none'; el.wheel.style.transform = 'rotate(0deg)';
    if (!wheelEntries.length) { el.wheel.innerHTML = '<div class="hzs-wheel-empty">Nothing to spin — no tracks match the search.</div>'; el.spin.disabled = true; return; }
    el.wheel.innerHTML = wheelSvg(wheelEntries);
    el.spin.disabled = wheelEntries.length < 2;
    if (wheelEntries.length === 1) el.result.textContent = `Only one option: ${wheelEntries[0].label}`;
  }
  function openWheel() { skipped = new Set(); renderWheel(); openModal(el.wheelModal); }
  function closeWheel() {
    closeModal(el.wheelModal);
    if (tickRaf !== null) { cancelAnimationFrame(tickRaf); tickRaf = null; }
    if (spinTimer !== null) { clearTimeout(spinTimer); spinTimer = null; spinning = false; el.spin.disabled = false; }
  }
  const ac = () => { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); return audioCtx; };
  function tick() {
    const a = ac(), t = a.currentTime, o = a.createOscillator(), g = a.createGain();
    o.type = 'square'; o.frequency.setValueAtTime(1100, t);
    g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(.16 * volume / 100, .0001), t + .004); g.gain.exponentialRampToValueAtTime(.0001, t + .035);
    o.connect(g); g.connect(a.destination); o.start(t); o.stop(t + .05);
  }
  function winSound() {
    if (volume <= 0) return;
    const a = ac(), t0 = a.currentTime, m = a.createGain(); m.gain.value = .45 * volume / 100; m.connect(a.destination);
    [523.25, 659.25, 783.99].forEach((f, i) => { const t = t0 + i * .09, o = a.createOscillator(), g = a.createGain(); o.type = 'triangle'; o.frequency.setValueAtTime(f, t); g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(.5, t + .02); g.gain.exponentialRampToValueAtTime(.0001, t + .35); o.connect(g); g.connect(m); o.start(t); o.stop(t + .4); });
  }
  // el tic suena justo cuando la ruleta (la que se ve) pasa a otra porción
  function readRot() { const tr = getComputedStyle(el.wheel).transform, m = tr && tr.match(/matrix\(([^)]+)\)/); if (!m) return 0; const [a, b] = m[1].split(',').map(Number); return Math.atan2(b, a) * 180 / Math.PI; }
  function trackTicks(n, dur) {
    if (tickRaf !== null) cancelAnimationFrame(tickRaf);
    if (volume <= 0 || n < 2) return;
    const wedge = 360 / n, start = performance.now(); let last = readRot(), un = 0, lastW = 0;
    const frame = now => {
      const raw = readRot(); let d = raw - last; if (d < -180) d += 360; else if (d > 180) d -= 360; un += d; last = raw;
      const w = Math.floor(Math.abs(un) / wedge);
      if (w > lastW) { for (let i = 0; i < Math.min(w - lastW, 3); i++) tick(); lastW = w; }
      tickRaf = now - start < dur + 200 ? requestAnimationFrame(frame) : null;
    };
    tickRaf = requestAnimationFrame(frame);
  }
  function spin() {
    if (spinning || wheelEntries.length < 2) return;
    if (candidates().length !== wheelEntries.length) renderWheel();
    if (wheelEntries.length < 2) return;
    spinning = true; el.spin.disabled = true; el.result.textContent = '';
    const n = wheelEntries.length, total = wheelEntries.reduce((a, e) => a + e.weight, 0);
    let roll = Math.random() * total, win = 0;
    for (let i = 0; i < n; i++) { roll -= wheelEntries[i].weight; win = i; if (roll <= 0) break; }
    let cur = 0, mid = 0;
    for (let i = 0; i < n; i++) { const ang = wheelEntries[i].weight / total * 360; if (i === win) { mid = cur - 90 + ang / 2; break; } cur += ang; }
    const target = ((-90 - mid) % 360 + 360) % 360, now = ((rotation % 360) + 360) % 360;
    let delta = target - now; if (delta <= 0) delta += 360;
    const dur = 3000 + Math.random() * 2000, to = rotation + 5 * 360 + delta;
    el.wheel.style.transition = `transform ${(dur / 1000).toFixed(2)}s cubic-bezier(0.17, 0.67, 0.12, 0.99)`;
    el.wheel.style.transform = `rotate(${to}deg)`;
    rotation = to;
    trackTicks(n, dur);
    spinTimer = setTimeout(() => {
      spinTimer = null; spinning = false; el.spin.disabled = false;
      el.wheel.classList.add('win'); setTimeout(() => el.wheel.classList.remove('win'), 700);
      confetti(); winSound(); renderResult(wheelEntries[win]);
    }, dur + 100);
  }
  function confetti() {
    const box = el.confetti, cols = [palette()[0], '#ffffff', '#9ca3af', '#e9c46a', palette()[2]];
    box.innerHTML = '';
    for (let i = 0; i < 28; i++) {
      const s = document.createElement('span'), a = Math.random() * Math.PI * 2, d = 110 + Math.random() * 90;
      s.style.setProperty('--dx', `${Math.cos(a) * d}px`); s.style.setProperty('--dy', `${Math.sin(a) * d}px`); s.style.setProperty('--rot', `${(Math.random() * 720 - 360).toFixed(0)}deg`);
      s.style.background = cols[i % cols.length]; s.style.animationDelay = (Math.random() * .12).toFixed(2) + 's';
      box.appendChild(s);
    }
    setTimeout(() => { box.innerHTML = ''; }, 1300);
  }
  function renderResult(w) {
    let list;
    if (!w.tracks.length) list = `<p class="hzs-tracks-label">No tracks left from ${esc(w.label)}.</p>`;
    else if (w.tracks.length === 1) list = `<button type="button" class="hzs-goto" data-go="${esc(w.tracks[0].id)}" data-tl="${esc(w.tracks[0].id)}" data-arrow="1">${esc(hostOf(w.tracks[0].link) || 'Unknown link')} →</button>`;
    else list = `<div class="hzs-tracks"><p class="hzs-tracks-label">${w.tracks.length} tracks from ${esc(w.label)} — pick one:</p><div class="hzs-track-rows">${w.tracks.map((t, i) => `
      <div class="hzs-track-row"><button type="button" class="hzs-track" data-go="${esc(t.id)}"><span class="hzs-track-num">${i + 1}</span><span class="hzs-track-link" data-tl="${esc(t.id)}">${esc(hostOf(t.link) || 'Unknown link')}</span></button>
      <button type="button" class="hzs-track-del" data-wdel="${esc(t.id)}" title="Delete this track" aria-label="Delete this track">${ICON.trash}</button></div>`).join('')}</div></div>`;
    el.result.innerHTML = `<div class="hzs-result-name">${esc(w.label)}</div>${list}<div class="hzs-secondary"><button type="button" class="hzs-pill" data-wskip>Remove from wheel</button></div>`;
    el.result._winner = w;
    for (const t of w.tracks) if (canTitle(hostOf(t.link))) trackTitle(t.link).then(x => { const n = el.result.querySelector(`[data-tl="${CSS.escape(t.id)}"]`); if (x && n) n.textContent = x + (n.dataset.arrow ? ' →' : ''); });
  }

  /* ---------------- la vista ---------------- */
  function build() {
    root = document.createElement('div');
    root.id = 'hz-stream'; root.hidden = true;
    root.innerHTML = `
      <div class="hzs-view">
        <div class="hzs-bg" aria-hidden="true"></div>
        <button type="button" class="hzs-hide" data-s="hide" title="Hide / show the queue" aria-label="Hide or show the queue">${ICON.left}</button>
        <div class="hzs-layout">
          <aside class="hzs-side">
            <div class="hzs-side-head"><h1>QUEUE<small>HORIZON RCRDS · LIVE</small></h1><button type="button" class="hzs-pill" data-s="exit" title="Back to the panel">${ICON.back}Panel</button></div>
            <div class="hzs-controls">
              <button type="button" class="hzs-pill hzs-gate" data-s="gate" title="Open or close the public submit page (horizonrcrds.com/stream)"><span class="hzs-dot"></span><span class="t">Submissions: …</span></button>
              <button type="button" class="hzs-pill" data-s="wheel">${ICON.wheel}Wheel</button>
            </div>
            <p class="hzs-count"></p>
            <div class="hzs-tucked">
              <button type="button" class="hzs-pill hzs-tucked-trigger" aria-expanded="false">${ICON.dots}<span>More options</span>${ICON.chev}</button>
              <div class="hzs-tucked-panel">
                <button type="button" class="hzs-pill hzs-auto" data-s="auto" title="When on, anything older than 12 hours goes to the trash by itself (saved tracks never do)"><span class="hzs-dot"></span><span class="t">Auto-clean: …</span></button>
                <button type="button" class="hzs-pill" data-s="hist">${ICON.hist}<span class="hl">Recently listened</span></button>
                <button type="button" class="hzs-pill hzs-clean" data-s="clean">${ICON.trash}Clean all — send to trash</button>
              </div>
            </div>
            <label class="hzs-search">${ICON.search}<input type="text" placeholder="Search by name, link or note…" autocomplete="off" spellcheck="false" aria-label="Search the queue"><button type="button" class="hzs-search-x" data-s="sx" hidden aria-label="Clear search">✕</button></label>
            <div class="hzs-sort-row"><button type="button" class="hzs-pill" data-s="sort">${ICON.sort}<span class="st">Newest first</span></button></div>
            <div class="hzs-list"></div>
          </aside>
          <main class="hzs-main">
            <div class="hzs-card" hidden>
              <div class="hzs-artist"></div>
              <h2 class="hzs-title">Loading title…</h2>
              <p class="hzs-note" hidden></p>
              <div class="hzs-embed-row">
                <div class="hzs-embed"></div>
                <div class="hzs-acts">
                  <button type="button" class="hzs-ic save" data-s="save" title="Save" aria-label="Save">${ICON.check}</button>
                  <button type="button" class="hzs-ic del" data-s="del" title="Delete" aria-label="Delete">${ICON.trash}</button>
                </div>
              </div>
              <button type="button" class="hzs-listened" data-s="listened">${ICON.check}Listened</button>
            </div>
            <div class="hzs-empty" hidden>
              <div class="hzs-big-check">${ICON.check}</div>
              <h2>ALL CAUGHT UP.</h2>
              <p>Nothing left in the queue right now — new submissions show up here by themselves.</p>
            </div>
            <div class="hzs-toast" hidden role="status"><span class="tt"></span><button type="button" class="hzs-toast-undo">Undo</button></div>
          </main>
        </div>
      </div>
      <div class="hzs-vol">
        <button type="button" class="hzs-vol-btn" data-s="mute" title="Mute" aria-label="Mute"><svg viewBox="0 0 24 24"><path class="spk" d="M11 5L6 9H2v6h4l5 4V5z"/><path class="hzs-wave" d="M15.5 8.5a5 5 0 010 7"/><path class="hzs-wave w2" d="M19 5a10 10 0 010 14"/><path class="hzs-mute-x" d="M16.5 9.5l5 5M21.5 9.5l-5 5"/></svg></button>
        <div class="hzs-vol-x"><input type="range" min="0" max="100" value="80" aria-label="Volume"><span class="hzs-vol-val">80%</span></div>
      </div>
      <div class="hzs-modal hzs-wheelm" role="dialog" aria-modal="true" aria-label="Pick a track">
        <div class="hzs-modal-in">
          <button type="button" class="hzs-modal-x" data-s="wclose" aria-label="Close">✕</button>
          <h2>PICK A TRACK</h2>
          <p class="hzs-desc">Spins through every person who has sent a track (not listened yet). Everyone has the same odds, no matter how many tracks they sent — if their name wins, you pick which of their tracks to play.</p>
          <div class="hzs-stage"><div class="hzs-pointer"></div><div class="hzs-wheel"></div><div class="hzs-hub"><img src="../assets/logo.png" alt=""></div><div class="hzs-confetti"></div></div>
          <button type="button" class="hzs-spin" data-s="spin">Spin</button>
          <div class="hzs-result"></div>
        </div>
      </div>
      <div class="hzs-modal hzs-hist" role="dialog" aria-modal="true" aria-label="Recently listened">
        <div class="hzs-modal-in">
          <button type="button" class="hzs-modal-x" data-s="hclose" aria-label="Close">✕</button>
          <h2>RECENTLY LISTENED</h2>
          <p class="hzs-desc">Marked “Listened” by accident? Restore it and it goes straight back into the queue.</p>
          <button type="button" class="hzs-pill hzs-clean hzs-hist-clear" data-s="hclear" hidden>Clear all</button>
          <div class="hzs-hist-rows"></div>
        </div>
      </div>`;
    document.body.appendChild(root);
    Object.assign(el, {
      view: $('.hzs-view', root), side: $('.hzs-side', root), list: $('.hzs-list', root), count: $('.hzs-count', root),
      gate: $('[data-s=gate]', root), gateTxt: $('[data-s=gate] .t', root), auto: $('[data-s=auto]', root), autoTxt: $('[data-s=auto] .t', root),
      histLabel: $('[data-s=hist] .hl', root), search: $('.hzs-search input', root), searchX: $('[data-s=sx]', root), sortTxt: $('[data-s=sort] .st', root),
      card: $('.hzs-card', root), empty: $('.hzs-empty', root), artist: $('.hzs-artist', root), title: $('.hzs-title', root), note: $('.hzs-note', root), embed: $('.hzs-embed', root),
      save: $('[data-s=save]', root), del: $('[data-s=del]', root), listened: $('[data-s=listened]', root),
      toast: $('.hzs-toast', root), toastTxt: $('.hzs-toast .tt', root), toastUndo: $('.hzs-toast-undo', root),
      vol: $('.hzs-vol', root), volRange: $('.hzs-vol input', root), volVal: $('.hzs-vol-val', root),
      wheelModal: $('.hzs-wheelm', root), wheel: $('.hzs-wheel', root), spin: $('[data-s=spin]', root), result: $('.hzs-result', root), confetti: $('.hzs-confetti', root),
      hist: $('.hzs-hist', root), histRows: $('.hzs-hist-rows', root), histClear: $('[data-s=hclear]', root),
    });
    const tucked = $('.hzs-tucked', root), trig = $('.hzs-tucked-trigger', root);
    const sync = () => trig.setAttribute('aria-expanded', String(tucked.matches(':hover') || tucked.matches(':focus-within')));
    ['mouseenter', 'mouseleave', 'focusin', 'focusout'].forEach(ev => tucked.addEventListener(ev, sync));
    tucked.addEventListener('click', e => e.target.closest('button')?.blur());   // (si no, se queda abierto tras pulsar)

    root.addEventListener('click', async e => {
      const t = e.target.closest('button'); if (!t || !root.contains(t)) return;
      if (t.dataset.id && t.classList.contains('hzs-item')) { select(t.dataset.id); return; }
      if (t.dataset.restore) { if (noEdit()) return; t.disabled = true; await setStatus(t.dataset.restore, 'new'); changed(); return; }
      if (t.dataset.go) { closeWheel(); goTo(t.dataset.go); return; }
      if (t.dataset.wdel) {
        e.stopPropagation(); if (noEdit()) return;
        t.disabled = true; const id = t.dataset.wdel;
        if (!(await setStatus(id, 'deleted'))) { t.disabled = false; return; }
        changed(); const w = el.result._winner; if (w) { w.tracks = w.tracks.filter(x => x.id !== id); renderResult(w); }
        return;
      }
      if ('wskip' in t.dataset) { const w = el.result._winner; if (w) skipped.add(w.label.toLowerCase()); renderWheel(); return; }
      switch (t.dataset.s) {
        case 'exit': ctx.exit(); break;
        case 'hide': { const h = el.side.classList.toggle('hidden'); el.view.classList.toggle('side-hidden', h); break; }
        case 'gate': toggle(t, { open: !gateOpen }); break;
        case 'auto': toggle(t, { autoclean: !autoClean }); break;
        case 'wheel': openWheel(); break;
        case 'hist': renderHist(); openModal(el.hist); break;
        case 'clean': clean('all', t); break;
        case 'hclear': clean('listened', t); break;
        case 'hclose': closeModal(el.hist); break;
        case 'wclose': closeWheel(); break;
        case 'spin': spin(); break;
        case 'sx': query = ''; el.search.value = ''; t.hidden = true; renderList(); break;
        case 'sort': sortRev = !sortRev; el.sortTxt.textContent = sortRev ? 'Oldest first' : 'Newest first'; renderList(); break;
        case 'save': act('kept'); break;
        case 'del': act('deleted'); break;
        case 'listened': act('listened'); break;
        case 'fs': { const f = el.embed.querySelector('iframe'); const req = f && (f.requestFullscreen || f.webkitRequestFullscreen); if (req) try { req.call(f); } catch { /* nada */ } break; }
        case 'mute': if (volume > 0) { volBeforeMute = volume; setVolume(0); } else setVolume(volBeforeMute || 80); t.blur(); break;
      }
    });
    for (const m of [el.wheelModal, el.hist]) m.addEventListener('click', e => { if (e.target === m) (m === el.wheelModal ? closeWheel() : closeModal(m)); });
    el.search.addEventListener('input', () => { query = el.search.value.trim().toLowerCase(); el.searchX.hidden = !query; renderList(); });
    el.volRange.addEventListener('input', () => setVolume(Number(el.volRange.value)));
    el.volRange.addEventListener('change', () => el.volRange.blur());
    document.addEventListener('keydown', e => {
      if (!active || e.key !== 'Escape') return;
      if (el.wheelModal.classList.contains('open')) closeWheel();
      else if (el.hist.classList.contains('open')) closeModal(el.hist);
    });
    document.addEventListener('visibilitychange', () => { if (active && !document.hidden) load(); });
    setVolume(volume);
    built = true;
  }

  window.HZStream = {
    enter(c) {
      ctx = c;
      if (!built) build();
      if (active) return;
      active = true; root.hidden = false;
      document.documentElement.classList.add('hz-stream-on');
      renderList(); load().then(poll);
    },
    leave() {
      if (!active) return;
      active = false; clearTimeout(pollTimer);
      pauseAll(); closeWheel(); closeModal(el.hist);
      root.hidden = true;
      document.documentElement.classList.remove('hz-stream-on');
    },
  };
})();
