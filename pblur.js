/* Desenfoque progresivo. Abajo del todo: varias capas con blur cada vez más fuerte, cada una en su franja, para
   difuminar el contenido al llegar al borde inferior de la página.
   Arriba, detrás del menú: NO hay nada arriba del todo (scroll 0) — ni blur ni oscuro — para que no quede ninguna
   raya sobre la portada. Al bajar aparece poco a poco (--o: 0 → 1) un oscuro suave + el blur progresivo + un toque
   del color del release, para que el menú (logo y enlaces) se lea sobre cualquier contenido que pase por detrás.
   Su alto sigue al menú (aviso de arriba, menú del móvil abierto…). Solo efecto visual: no se puede pulsar. */
(function () {
  'use strict';
  if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return;
  var N = 4, PX = [0, 1.4, 4.5, 12.8], FADE = 10, SHOW = 220;   // tres capas (antes cinco: se ve igual y cuesta casi la mitad)
  // borde inferior: varios pasos para que el oscuro no corte en seco (nada de línea)
  function fade(c, a) {
    return 'linear-gradient(' + c(a) + ', ' + c(a * .92) + ' calc(100% - ' + FADE + 'px), ' + c(a * .62) + ' calc(100% - ' + FADE * .7 + 'px), ' +
      c(a * .3) + ' calc(100% - ' + FADE * .4 + 'px), ' + c(a * .08) + ' calc(100% - ' + FADE * .15 + 'px), ' + c(0) + ')';
  }
  function blurLayer(f, m, box) {
    var l = document.createElement('div');
    l.style.cssText = 'position:absolute;inset:' + (box || 0) + ';-webkit-backdrop-filter:' + f + ';backdrop-filter:' + f + ';-webkit-mask-image:' + m + ';mask-image:' + m;
    return l;
  }
  // pos 'top': el blur arranca apagado (none) y se enciende al bajar, con la fuerza escalada por --o, así a scroll 0
  // no hay ningún backdrop-filter que dibuje el borde de su máscara. pos 'bottom': blur fijo, siempre puesto.
  function make(pos, h) {
    var box = document.createElement('div');
    box.className = 'pblur pblur-' + pos;
    box.setAttribute('aria-hidden', 'true');
    box.style.height = h + 'px';
    var layers = [], dyn = pos === 'top';
    for (var i = 1; i < N; i++) {   // (la capa 0 era de 0,4 px: no se veía y costaba como las demás)
      // cada capa ocupa solo su franja (antes todas ocupaban el alto entero y la máscara tapaba el resto): mismo dibujo, la mitad de trabajo
      var end = Math.min(N, i + 3), len = end - i, dir = dyn ? 'to top' : 'to bottom';
      var m = 'linear-gradient(' + dir + ', transparent 0%, #000 ' + 100 / len + '%' + (i < N - 1 ? ', #000 ' + 200 / len + '%' + (i + 3 <= N ? ', transparent 100%' : '') : '') + ')';
      var from = i / N * 100 + '%', to = (N - end) / N * 100 + '%', band = dyn ? to + ' 0 ' + from + ' 0' : from + ' 0 ' + to + ' 0';
      var px = PX[i];
      var on = dyn ? 'blur(calc(' + px + 'px * var(--o, 0)))' : 'blur(' + px + 'px)';
      var l = blurLayer(dyn ? 'none' : on, m, band);
      l._on = on;
      box.appendChild(l);
      layers.push(l);
    }
    box._layers = layers;
    document.body.appendChild(box);
    return box;
  }
  document.documentElement.classList.add('has-pblur');
  var top = make('top', 130);
  make('bottom', 90);

  // oscuro detrás del menú: concentrado arriba y a cero mucho antes del borde (nunca hace contraste donde el blur
  // se desvanece); además crece con --o, así a scroll 0 es transparente del todo
  top.style.background = 'linear-gradient(rgba(6,6,6,calc(.42 * var(--o,0))), rgba(6,6,6,calc(.4 * var(--o,0))) 55%, rgba(6,6,6,0))';

  // toque del color del release encima, también según --o (--accent-color-rgb cambia con cada release)
  var band = document.createElement('div');
  band.className = 'pblur-band';
  band.style.background = fade(function (a) { return 'rgba(var(--accent-color-rgb, 255, 255, 255), calc(' + (a * .05).toFixed(3) + ' * var(--o, 0)))'; }, 1);
  // cristal esmerilado del menú: su blur también arranca apagado y se enciende al bajar
  var glass = blurLayer('none', fade(function (a) { return 'rgba(0,0,0,' + a.toFixed(3) + ')'; }, 1));
  var gf = 'blur(calc(8px * var(--o, 0)))';
  glass._on = gf;
  band.appendChild(glass);
  top.appendChild(band);

  var nav = document.getElementById('navbar'), last = -1, on = false;
  var dyn = top._layers.concat(glass);   // todo lo que lleva backdrop-filter arriba
  function setFilters(active) {
    on = active;
    band.style.visibility = active ? 'visible' : 'hidden';
    for (var i = 0; i < dyn.length; i++) {
      var f = active ? dyn[i]._on : 'none';   // apagado del todo cuando no se ve: sin filtro, sin borde
      dyn[i].style.backdropFilter = f; dyn[i].style.webkitBackdropFilter = f;
    }
  }
  function update() {
    if (!nav) return;
    var nb = Math.ceil(nav.getBoundingClientRect().bottom), h = nb + FADE;
    if (nb !== last) { last = nb; top.style.height = h + 'px'; band.style.height = h + 'px'; }
    // aparece y se va a la vez que el scroll, con entrada suave; arriba del todo (--o = 0) no hay nada
    var t = Math.max(0, Math.min(1, scrollY / SHOW)), o = t * t * (3 - 2 * t);
    top.style.setProperty('--o', o.toFixed(3));   // lo heredan las capas, la banda y el cristal
    var active = o > 0;
    if (active !== on) setFilters(active);
  }
  update();
  addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  if (nav && window.ResizeObserver) new ResizeObserver(update).observe(nav);
  // el aviso de arriba mueve el menú con una transición: seguirlo mientras dura
  if (nav) nav.addEventListener('transitionend', update);
  document.addEventListener('click', function () { setTimeout(update, 500); }, true);
})();
