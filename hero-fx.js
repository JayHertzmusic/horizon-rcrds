/* Fondo animado de la portada y de la página de cada release: portada desenfocada, cuadrícula, puntos, bolitas de luz,
   chispas y rayos. Antes eran más de cien elementos con desenfoque que el navegador recalculaba en cada fotograma;
   ahora los desenfoques se calculan una vez (en pequeño) y todo lo que flota se pinta en un solo <canvas> a ~30 fps.
   HZFx.start({ rgb: '90, 149, 226', cover: url, rich: true })   rich = bolitas, chispas y rayos (solo la portada) */
(function () {
  'use strict';
  var still = matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.classList.contains('hz-lite');
  addEventListener('hz-lite', function () { still = true; });   // (equipo justo: perf.js)
  var rnd = function (a, b) { return a + Math.random() * (b - a); };
  function canvas(w, h) { var c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }

  /* desenfoque gaussiano (tres pasadas de media), con el color premultiplicado para que los bordes no se oscurezcan */
  function blur(c, sigma) {
    var r = Math.round(sigma * 0.95); if (r < 1) return c;
    var w = c.width, h = c.height, ctx = c.getContext('2d'), im = ctx.getImageData(0, 0, w, h), d = im.data, a = new Float32Array(w * h * 4), b = new Float32Array(a.length), i, k;
    for (i = 0; i < d.length; i += 4) { k = d[i + 3] / 255; a[i] = d[i] * k; a[i + 1] = d[i + 1] * k; a[i + 2] = d[i + 2] * k; a[i + 3] = d[i + 3]; }
    function pass(src, dst, n, m, step, jump) {   // m filas de n píxeles
      for (var y = 0; y < m; y++) for (var ch = 0; ch < 4; ch++) {
        var o = y * jump + ch, sum = 0, x;
        for (x = -r; x <= r; x++) sum += src[o + Math.min(n - 1, Math.max(0, x)) * step];
        for (x = 0; x < n; x++) { dst[o + x * step] = sum / (2 * r + 1); sum += src[o + Math.min(n - 1, x + r + 1) * step] - src[o + Math.max(0, x - r) * step]; }
      }
    }
    for (i = 0; i < 3; i++) { pass(a, b, w, h, 4, w * 4); pass(b, a, h, w, w * 4, 4); }
    for (i = 0; i < d.length; i += 4) { k = a[i + 3] / 255 || 1; d[i] = a[i] / k; d[i + 1] = a[i + 1] / k; d[i + 2] = a[i + 2] / k; d[i + 3] = a[i + 3]; }
    ctx.putImageData(im, 0, 0); return c;
  }

  /* la portada desenfocada del fondo: 64 px de ancho, estirada (igual que blur(60px), pero calculado una sola vez) */
  function cover(el, url) {
    if (!el || !url) return;
    var img = new Image();
    img.onload = function () {
      try {
        var W = el.offsetWidth || 1, H = el.offsetHeight || 1, w = 64, h = Math.round(64 * H / W), c = canvas(w, h), s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
        var ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, (w - img.naturalWidth * s) / 2, (h - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
        blur(c, 60 * w / W);
        // saturate(1.6), como antes
        var im = ctx.getImageData(0, 0, w, h), d = im.data;
        for (var i = 0; i < d.length; i += 4) { var g = 0.213 * d[i] + 0.715 * d[i + 1] + 0.072 * d[i + 2]; for (var k = 0; k < 3; k++) d[i + k] = g + (d[i + k] - g) * 1.6; }
        ctx.putImageData(im, 0, 0);
        el.style.filter = 'none'; el.style.backgroundSize = '100% 100%';
        el.style.backgroundImage = 'url("' + c.toDataURL('image/png') + '")';
      } catch (e) { el.style.backgroundImage = 'url("' + url.replace(/"/g, '%22') + '")'; }   // portada de otra web: el desenfoque normal
      el.classList.add('on');
    };
    img.src = url;
  }

  /* la cuadrícula, con su fundido ya dibujado (sin máscara que recalcular mientras se mueve) */
  function grid(el, rgb) {
    if (!el) return;
    var c = null;
    function paint() {
      var w = el.offsetWidth, h = el.offsetHeight; if (!w || !h) return;
      var n = canvas(w, h), x = n.getContext('2d'), cx = parseFloat(getComputedStyle(el).getPropertyValue('--gx')) || 68;
      x.fillStyle = 'rgba(' + rgb + ', 0.06)';
      for (var i = 0; i < h; i += 48) x.fillRect(0, i, w, 1);
      for (i = 0; i < w; i += 48) x.fillRect(i, 0, 1, h);
      x.globalCompositeOperation = 'destination-in';
      x.translate(w * cx / 100, h / 2); x.scale(w * 0.7, h * 0.6);
      var g = x.createRadialGradient(0, 0, 0, 0, 0, 1); g.addColorStop(0, '#000'); g.addColorStop(0.75, 'rgba(0,0,0,0)');
      x.fillStyle = g; x.fillRect(-3, -3, 6, 6);
      n.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
      if (c) c.replaceWith(n); else el.appendChild(n);
      c = n; el.classList.add('is-baked');
    }
    paint();
    var t = 0; addEventListener('resize', function () { clearTimeout(t); t = setTimeout(paint, 200); });
  }

  /* los rayos que giran detrás de la portada */
  function rays(stage, rgb) {
    var c = canvas(512, 512), x = c.getContext('2d');
    if (!stage || !x.createConicGradient) return;
    var g = x.createConicGradient(-Math.PI / 2, 256, 256), a = function (o) { return 'rgba(' + rgb + ', ' + o + ')'; }, w = function (o) { return 'rgba(255, 255, 255, ' + o + ')'; };
    [[0, a(0)], [.08, a(0)], [.10, a(.45)], [.14, a(0)], [.30, w(0)], [.33, w(.22)], [.37, w(0)], [.52, a(0)], [.56, a(.42)], [.60, a(0)], [.76, w(0)], [.79, w(.18)], [.83, w(0)], [1, w(0)]].forEach(function (s) { g.addColorStop(s[0], s[1]); });
    x.fillStyle = g; x.fillRect(0, 0, 512, 512);
    x.globalCompositeOperation = 'destination-in';
    var m = x.createRadialGradient(256, 256, 0, 256, 256, 256); m.addColorStop(.2, '#000'); m.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = m; x.fillRect(0, 0, 512, 512);
    c.className = 'hfx-rays'; c.setAttribute('aria-hidden', 'true');
    stage.prepend(c);
  }

  /* todo lo que flota, en un solo lienzo */
  function floaters(el, rgb, rich) {
    if (!el) return;
    var ctx = el.getContext('2d'), w = 0, h = 0, dpr = 1, dots = [], orbs = [], sparks = [], small = innerWidth < 768;
    var dot = canvas(24, 24), x = dot.getContext('2d');   // un punto: centro y halo suave
    x.fillStyle = 'rgba(' + rgb + ', .12)'; x.beginPath(); x.arc(12, 12, 12, 0, 7); x.fill(); x.fillStyle = 'rgb(' + rgb + ')'; x.beginPath(); x.arc(12, 12, 4, 0, 7); x.fill();
    var spark;
    if (rich) {
      spark = canvas(60, 60); x = spark.getContext('2d'); x.fillStyle = 'rgba(' + rgb + ', .9)'; x.beginPath(); x.arc(30, 30, 7, 0, 7); x.fill(); blur(spark, 8);
      x.fillStyle = '#fff'; x.beginPath(); x.arc(30, 30, 3, 0, 7); x.fill();
      orbs = Array.from({ length: small ? 9 : 16 }, function () {
        var z = rnd(14, small ? 80 : 120), b = z > 70 ? rnd(8, 18) : rnd(1, 5), q = b > 6 ? .25 : 1, pad = b * 2.5, S = (z + pad * 2) * q, c = canvas(S, S), k = c.getContext('2d');
        k.scale(q, q); k.translate(pad, pad); k.beginPath(); k.arc(z / 2, z / 2, z / 2, 0, 7); k.clip();
        var g = k.createRadialGradient(z * .35, z * .35, 0, z * .35, z * .35, z * .919);
        g.addColorStop(0, 'rgba(255,255,255,.9)'); g.addColorStop(.4, 'rgba(' + rgb + ', .55)'); g.addColorStop(.7, 'rgba(' + rgb + ', 0)');
        k.fillStyle = g; k.fillRect(0, 0, z, z);
        return { c: blur(c, b * q), s: z + pad * 2, z: z, l: Math.random(), t: Math.random(), o: rnd(.15, .5), d: rnd(9, 20), dl: rnd(0, 10), x: rnd(-80, 80), y: rnd(-60, 60) };
      });
      sparks = Array.from({ length: small ? 22 : 40 }, function () { return { l: Math.random(), t: Math.random(), d: rnd(2.5, 6), dl: rnd(0, 6) }; });
    }
    function size() {
      var nw = el.clientWidth, nh = el.clientHeight; dpr = Math.min(1.5, devicePixelRatio || 1);
      if (nw === w && nh === h) return;
      w = nw; h = nh; el.width = Math.round(w * dpr); el.height = Math.round(h * dpr);
      dots = Array.from({ length: Math.round(Math.min(55, w * h / 22000)) }, function () {
        return { x: Math.random() * w, y: Math.random() * h, r: rnd(.6, 2.4), s: rnd(.15, .6), d: rnd(-.125, .125), a: rnd(.15, .7), t: rnd(0, 6.28) };
      });
    }
    var last = 0;
    function draw(t) {
      var k = last ? Math.min(3, (t - last) / 16.7) : 1, T = t / 1000, boost = (document.body.classList.contains('is-playing') ? 2.6 : 1) * k, i, p, e; last = t;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      for (i = 0; i < dots.length; i++) {
        p = dots[i]; p.y -= p.s * boost; p.x += p.d * boost; p.t += 0.02 * boost;
        if (p.y < -6) { p.y = h + 6; p.x = Math.random() * w; }
        if (p.x < -6) p.x = w + 6; if (p.x > w + 6) p.x = -6;
        ctx.globalAlpha = p.a * (0.55 + 0.45 * Math.sin(p.t)); ctx.drawImage(dot, p.x - p.r * 3, p.y - p.r * 3, p.r * 6, p.r * 6);
      }
      for (i = 0; i < orbs.length; i++) {
        p = orbs[i]; e = (1 - Math.cos(Math.PI * (T + p.dl) / p.d)) / 2;
        var s = p.s * (1 + .15 * e);
        ctx.globalAlpha = p.o; ctx.drawImage(p.c, p.l * w + p.z / 2 + p.x * e - s / 2, p.t * h + p.z / 2 + p.y * e - s / 2, s, s);
      }
      for (i = 0; i < sparks.length; i++) {
        p = sparks[i]; e = still ? .6 : (1 - Math.cos(2 * Math.PI * (T + p.dl) / p.d)) / 2;
        if (e < .02) continue;
        var q = 30 * (.4 + .6 * e); ctx.globalAlpha = e; ctx.drawImage(spark, p.l * w + 1.5 - q / 2, p.t * h + 1.5 - q / 2, q, q);
      }
      ctx.globalAlpha = 1;
    }
    var raf = 0, timer = 0, seen = false;
    // (un temporizador entre fotogramas: en pantallas de 120–240 Hz el navegador descansa en vez de despertarse en cada uno)
    function frame(t) { raf = 0; if (!seen || document.hidden) return; draw(t); if (still) return; timer = setTimeout(function () { timer = 0; raf = requestAnimationFrame(frame); }, 24); }
    function go() { if (seen && !document.hidden && !raf && !timer && !still) raf = requestAnimationFrame(frame); }
    size(); if (still) { if (!rich) return; draw(0); }
    var rt = 0; addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(function () { size(); if (still) draw(0); }, 120); });
    new IntersectionObserver(function (es) { seen = es[es.length - 1].isIntersecting; go(); }).observe(el);
    document.addEventListener('visibilitychange', go);
  }

  window.HZFx = {
    start: function (o) {
      cover(document.getElementById('bg-cover'), o.cover);
      // lo demás es adorno: cuando el navegador ya ha enseñado la página
      (window.requestIdleCallback || function (f) { setTimeout(f, 200); })(function () {
        grid(document.querySelector('.bg-grid'), o.rgb);
        floaters(document.getElementById('bg-particles'), o.rgb, o.rich);
        if (o.rich) rays(document.getElementById('hero-stage'), o.rgb);
      }, { timeout: 1500 });
    }
  };
})();
