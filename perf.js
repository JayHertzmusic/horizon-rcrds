/* Modo ligero automático: si el equipo no llega a una imagen fluida, se apagan solos los adornos que más cuestan (luces y
   portadas que flotan, desenfoques de fondo). La página se ve igual, pero quieta, y va fluida. En un equipo normal no cambia
   nada. Se mide un momento al entrar y al bajar; se recuerda una semana en ese navegador (y luego se vuelve a medir).
   Los .js de adorno lo miran en <html class="hz-lite"> y en el aviso «hz-lite». A mano: ?lite=1 lo pone, ?lite=0 lo quita. */
(function () {
  'use strict';
  var root = document.documentElement, KEY = 'hz_lite', WEEK = 7 * 864e5, SLOW = 48, bad = 0, tries = 0, busy = false;
  function get() { try { return +localStorage.getItem(KEY) || 0; } catch (e) { return 0; } }
  function put(v) { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) { /* nada */ } }
  var css = document.createElement('style');
  css.textContent =
    'html.hz-lite :is(.bg-blob,.bg-grid,.hfx-rays,.stage-cover,.waveform span,.dx-col,.dz-col,.pulse-dot,.nbadge,.chat-badge,.hm-card),' +
    'html.hz-lite :is(.sec-tint,.dx-btn,.lr-ico,.hm-card,.nbadge,.chat-badge)::before,html.hz-lite :is(.sec-tint,.dx-btn,.hm-card,.nbadge,.chat-badge)::after{animation:none!important}' +
    'html.hz-lite :is(.nbadge,.chat-badge)::after,html.hz-lite .pblur,html.hz-lite #hz-fx{display:none!important}' +
    'html.hz-lite *,html.hz-lite *::before,html.hz-lite *::after{-webkit-backdrop-filter:none!important;backdrop-filter:none!important;mix-blend-mode:normal!important}' +
    'html.hz-lite.has-pblur #navbar.scrolled{background:rgba(6,6,6,.9)!important}html.hz-lite .hz-nt{background-color:#080d16!important}';
  (document.head || root).appendChild(css);
  function lite() { if (root.classList.contains('hz-lite')) return; root.classList.add('hz-lite'); dispatchEvent(new Event('hz-lite')); }
  var q = /[?&]lite=([01])/.exec(location.search);
  if (q) put(q[1] === '1' ? Date.now() : 0);
  var at = get();
  if (at && Date.now() - at < WEEK) { lite(); return; }
  if (q) return;

  // ¿cuántas imágenes por segundo salen de verdad? (1,5 s). Dos medidas malas: modo ligero
  function measure() {
    if (busy || tries >= 9 || document.hidden || root.classList.contains('hz-lite')) return;
    busy = true; tries++;
    var n = 0, t0 = 0, last = 0, gap = 0;
    requestAnimationFrame(function f(t) {
      if (document.hidden) { busy = false; tries--; return; }
      if (!t0) t0 = t; else { n++; gap = Math.max(gap, t - last); }
      last = t;
      if (t - t0 < 1500) { requestAnimationFrame(f); return; }
      busy = false;
      var ms = t - t0, fps = n > 1 ? (n - 1) / (ms - gap) * 1000 : 1;   // (sin contar el peor tirón: puede ser otra cosa del equipo)
      // (a ~30 justos puede ser el ahorro de batería del equipo: entonces vale solo para esta página, no se recuerda)
      if (fps < SLOW) { if (++bad >= 2) { if (fps < 28.5 || fps > 31.5) put(Date.now()); lite(); return; } setTimeout(measure, 300); }
      else if (bad) bad--;
    });
  }
  function begin() { [1200, 3600, 6500, 12000].forEach(function (ms) { setTimeout(measure, ms); }); }
  if (document.readyState === 'complete') begin(); else addEventListener('load', begin, { once: true });
  var wait = 0;
  addEventListener('scroll', function () { if (performance.now() - wait > 4000 && performance.now() > 4000) { wait = performance.now(); measure(); } }, { passive: true, capture: true });
})();
