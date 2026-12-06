/* Desenfoque progresivo (arriba, detrás del menú, y abajo del todo): varias capas con blur cada vez más fuerte,
   cada una visible solo en su franja, así el contenido se va difuminando poco a poco al llegar al borde.
   Arriba, al bajar, una banda oscura y muy desenfocada cubre todo el menú (logo y enlaces) para que se lea
   sobre cualquier portada; su alto sigue al menú (aviso de arriba, menú del móvil abierto…).
   Solo efecto visual: no se puede pulsar (pointer-events: none). Sin backdrop-filter, no hace nada. */
(function () {
  'use strict';
  if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return;
  var N = 6, FADE = 56;
  function blurLayer(px, m) {
    var l = document.createElement('div');
    l.style.cssText = 'position:absolute;inset:0;-webkit-backdrop-filter:blur(' + px + 'px);backdrop-filter:blur(' + px + 'px);-webkit-mask-image:' + m + ';mask-image:' + m;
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
      box.appendChild(blurLayer(Math.pow(2, i) * 0.5, m));
    }
    document.body.appendChild(box);
    return box;
  }
  document.documentElement.classList.add('has-pblur');
  var top = make('top', 130);
  make('bottom', 90);

  // banda del menú: blur fuerte + oscuro hasta el borde inferior del menú, y se desvanece en FADE px
  var band = document.createElement('div');
  band.className = 'pblur-band';
  band.appendChild(blurLayer(18, 'linear-gradient(#000 calc(100% - ' + FADE + 'px), transparent)'));
  top.appendChild(band);

  var nav = document.getElementById('navbar'), last = -1;
  function update() {
    if (!nav) return;
    var nb = Math.ceil(nav.getBoundingClientRect().bottom), h = Math.max(130, nb + FADE);
    if (nb !== last) { last = nb; top.style.height = h + 'px'; band.style.height = (nb + FADE) + 'px'; }
    top.classList.toggle('on', scrollY > 40);
  }
  update();
  addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  if (nav && window.ResizeObserver) new ResizeObserver(update).observe(nav);
  // el aviso de arriba mueve el menú con una transición: seguirlo mientras dura
  if (nav) nav.addEventListener('transitionend', update);
  document.addEventListener('click', function () { setTimeout(update, 500); }, true);
})();
