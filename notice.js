/* Aviso de arriba de la web (Panel → Home → Site message, solo owners).
   Una barra fina encima del menú; quien la cierra no la vuelve a ver mientras navega, salvo que se cambie el mensaje. */
(function () {
  var KEY = 'hz-notice-closed';
  // (en la portada, el catálogo y los releases el aviso ya viene dentro de la página)
  (window.HZ_BOOT && HZ_BOOT.notice ? Promise.resolve(HZ_BOOT.notice) : fetch('/api/public/notice', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; })).then(function (n) {
    if (!n || !n.on || (!n.title && !n.text)) return;
    try { if (sessionStorage.getItem(KEY) === String(n.v)) return; } catch (e) { /* almacenamiento bloqueado */ }
    var css = document.createElement('style');
    css.textContent =
      '.hz-nt { position: fixed; top: 0; left: 0; right: 0; z-index: 9999; display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap; padding: 10px 52px; ' +
      'background: linear-gradient(90deg, rgba(var(--accent-color-rgb, 90, 149, 226), .22), rgba(var(--accent-color-rgb, 90, 149, 226), .5), rgba(var(--accent-color-rgb, 90, 149, 226), .22)), rgba(6, 9, 15, .82); ' +
      '-webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); border-bottom: 1px solid rgba(255, 255, 255, .12); color: #fff; text-align: center; ' +
      'font: 700 11.5px/1.5 "Barlow", system-ui, sans-serif; letter-spacing: .2em; text-transform: uppercase; transform: translateY(-100%); transition: transform .45s cubic-bezier(.2, .8, .2, 1); }' +
      '.hz-nt.on { transform: none; }' +
      '.hz-nt i { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #fff; box-shadow: 0 0 10px #fff; }' +
      '.hz-nt b { font: inherit; color: #fff; }' +
      '.hz-nt span { color: rgba(255, 255, 255, .72); }' +
      '.hz-nt em { font-style: normal; color: rgba(255, 255, 255, .45); }' +
      '.hz-nt button { position: absolute; right: 12px; top: 50%; transform: translateY(-50%); width: 32px; height: 32px; border: 0; border-radius: 50%; background: none; color: rgba(255, 255, 255, .7); font-size: 16px; line-height: 1; cursor: pointer; transition: color .2s, background .2s; }' +
      '.hz-nt button:hover { color: #fff; background: rgba(255, 255, 255, .1); }' +
      '#navbar, body > header { top: var(--hz-nt, 0px) !important; transition: top .45s cubic-bezier(.2, .8, .2, 1); }' +
      'body { padding-top: var(--hz-nt, 0px); transition: padding-top .45s cubic-bezier(.2, .8, .2, 1); }' +
      'html.hz-nt-now .hz-nt, html.hz-nt-now #navbar, html.hz-nt-now body > header, html.hz-nt-now body { transition: none !important; }' +
      '@media (max-width: 640px) { .hz-nt { padding: 9px 46px 9px 16px; gap: 4px 10px; font-size: 10.5px; letter-spacing: .14em; } .hz-nt em { display: none; } }' +
      '@media (prefers-reduced-motion: reduce) { .hz-nt, #navbar, body > header, body { transition: none; } }';
    document.head.appendChild(css);
    var bar = document.createElement('div');
    bar.className = 'hz-nt'; bar.setAttribute('role', 'status');
    bar.innerHTML = '<i aria-hidden="true"></i><b></b><em aria-hidden="true">·</em><span></span><button type="button" aria-label="Close">✕</button>';
    bar.querySelector('b').textContent = n.title || '';
    bar.querySelector('span').textContent = n.text || '';
    if (!n.title || !n.text) bar.querySelector('em').remove();
    if (!n.title) bar.querySelector('b').remove();
    if (!n.text) bar.querySelector('span').remove();
    document.body.appendChild(bar);
    var root = document.documentElement, fit = function () { root.style.setProperty('--hz-nt', bar.offsetHeight + 'px'); };
    if (window.HZ_BOOT) {   // viene con la página: sale ya puesto (animar el hueco recolocaba la página entera en cada fotograma)
      root.classList.add('hz-nt-now'); bar.classList.add('on'); fit();
      setTimeout(function () { root.classList.remove('hz-nt-now'); }, 300);
    } else { bar.getBoundingClientRect(); bar.classList.add('on'); fit(); }
    addEventListener('resize', fit);
    bar.querySelector('button').addEventListener('click', function () {
      try { sessionStorage.setItem(KEY, String(n.v)); } catch (e) { /* nada */ }
      bar.classList.remove('on'); root.style.setProperty('--hz-nt', '0px'); removeEventListener('resize', fit);
      setTimeout(function () { bar.remove(); }, 500);
    });
  }).catch(function () { /* sin aviso */ });
})();
