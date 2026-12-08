/* Desenfoque progresivo (arriba, detrás del menú, y abajo del todo): varias capas con blur cada vez más fuerte,
   cada una visible solo en su franja, así el contenido se va difuminando poco a poco al llegar al borde.
   Arriba, al bajar, una banda oscura y muy desenfocada cubre todo el menú (logo y enlaces) para que se lea
   sobre cualquier portada; su alto sigue al menú (aviso de arriba, menú del móvil abierto…).
   Solo efecto visual: no se puede pulsar (pointer-events: none). Sin backdrop-filter, no hace nada. */
(function () {
  'use strict';
  if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return;
  var N = 6, FADE = 24, SHOW = 220;
  // borde inferior de la banda: varios pasos para que no se note una línea
  function fade(c, a) {
    return 'linear-gradient(' + c(a) + ', ' + c(a * .92) + ' calc(100% - ' + FADE + 'px), ' + c(a * .62) + ' calc(100% - ' + FADE * .7 + 'px), ' +
      c(a * .3) + ' calc(100% - ' + FADE * .4 + 'px), ' + c(a * .08) + ' calc(100% - ' + FADE * .15 + 'px), ' + c(0) + ')';
  }
  function blurLayer(px, m, extra) {
    var l = document.createElement('div'), f = 'blur(' + px + 'px)' + (extra || '');
    l.style.cssText = 'position:absolute;inset:0;-webkit-backdrop-filter:' + f + ';backdrop-filter:' + f + ';-webkit-mask-image:' + m + ';mask-image:' + m;
    return l;
  }
  function make(pos, h) {
    var box = document.createElement('div');
    box.className = 'pblur pblur-' + pos;
    box.setAttribute('aria-hidden', 'true');
    box.style.height = h + 'px';
    for (var i = 0; i < N; i++) {
      var a = i / N * 100, b = (i + 1) / N * 100, c = (i + 2) / N * 100;
      var dir = pos === 'top' ? 'to top' : 'to bottom';
      // cada capa: transparente → opaca → transparente en su franja (la última llega hasta el borde)
      var m = 'linear-gradient(' + dir + ', transparent ' + a + '%, #000 ' + b + '%' + (i < N - 1 ? ', #000 ' + c + '%, transparent ' + Math.min(100, c + 100 / N) + '%' : '') + ')';
      box.appendChild(blurLayer(Math.pow(2, i) * 0.4, m));
    }
    document.body.appendChild(box);
    return box;
  }
  document.documentElement.classList.add('has-pblur');
  var top = make('top', 130);
  make('bottom', 90);

  // banda del menú, tipo cristal esmerilado: blur fuerte con algo más de color y un oscuro medio (se siguen
  // intuyendo los colores de detrás) hasta el borde inferior del menú; se desvanece en FADE px
  var band = document.createElement('div');
  band.className = 'pblur-band';
  // encima del oscuro, un toque del color del release (--accent-color-rgb: cambia solo con cada release)
  // Nada de opacity en la banda: con opacity < 1 el navegador no aplica el backdrop-filter de dentro y el blur
  // entraba de golpe al llegar a 1. Lo que crece con el scroll es --o (0 → 1): el oscuro, el color y la fuerza del blur.
  band.style.background = fade(function (a) { return 'rgba(var(--accent-color-rgb, 255, 255, 255), calc(' + (a * .05).toFixed(3) + ' * var(--o, 0)))'; }, 1) + ', ' +
    fade(function (a) { return 'rgba(6, 6, 6, calc(' + (a * .6).toFixed(3) + ' * var(--o, 0)))'; }, 1);
  var glass = blurLayer(0, fade(function (a) { return 'rgba(0,0,0,' + a.toFixed(3) + ')'; }, 1));
  var gf = 'blur(calc(12px * var(--o, 0))) saturate(calc(1 - .2 * var(--o, 0)))';
  // Arriba del todo (o = 0) el cristal NO lleva filtro: un backdrop-filter: blur(0) sigue dibujando el borde de su
  // máscara como una raya fina sobre la portada. Solo se pone el filtro cuando la banda está activa (al bajar).
  glass.style.backdropFilter = 'none'; glass.style.webkitBackdropFilter = 'none';
  band.appendChild(glass);
  top.appendChild(band);

  var nav = document.getElementById('navbar'), last = -1, bandOn = false;
  function update() {
    if (!nav) return;
    var nb = Math.ceil(nav.getBoundingClientRect().bottom), h = nb + FADE;
    if (nb !== last) { last = nb; top.style.height = h + 'px'; band.style.height = h + 'px'; }
    // aparece y se va a la vez que el scroll (sin animación propia), con entrada y salida suaves; arriba del todo ya no está
    var t = Math.max(0, Math.min(1, scrollY / SHOW)), o = t * t * (3 - 2 * t);
    band.style.setProperty('--o', o.toFixed(3));
    var on = o > 0;
    if (on !== bandOn) {
      bandOn = on;
      band.style.visibility = on ? 'visible' : 'hidden';
      var f = on ? gf : 'none';   // sin filtro cuando no se ve: así no deja raya arriba del todo
      glass.style.backdropFilter = f; glass.style.webkitBackdropFilter = f;
    }
  }
  update();
  addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  if (nav && window.ResizeObserver) new ResizeObserver(update).observe(nav);
  // el aviso de arriba mueve el menú con una transición: seguirlo mientras dura
  if (nav) nav.addEventListener('transitionend', update);
  document.addEventListener('click', function () { setTimeout(update, 500); }, true);
})();
