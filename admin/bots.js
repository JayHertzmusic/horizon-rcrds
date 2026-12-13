/* Bichos del equipo: quien está conectado al panel sale abajo en la pantalla como un peluche pequeño de su color que
   pasea, mira, salta y se duerme. Se pueden agarrar y soltar (o lanzar): caen y rebotan. Dibujados aquí (canvas, sin librerías): el cuerpo con su pelo se pinta una vez por
   bicho y color; luego solo se mueve y se le dibujan los ojos.
   HZBots.set([{ id, name, color, bot, st: 'w' trabajando | 'i' tranquilo | 'z' dormido }])  ·  HZBots.icon(canvas, bicho, color) */
(function () {
  'use strict';
  var PI = Math.PI, P = 176, RAD = 64, MID = P / 2;   // dibujo del cuerpo: lado, radio y centro
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); }, rnd = function (a, b) { return a + Math.random() * (b - a); };

  /* ---------- formas (de -1 a 1, y hacia abajo) ---------- */
  function polar(g, f) { g.beginPath(); for (var i = 0; i <= 120; i++) { var t = i / 120 * 2 * PI, r = f(t); g.lineTo(Math.cos(t) * r, Math.sin(t) * r); } g.closePath(); g.fill(); }
  function poly(g, pts, w) { g.lineJoin = 'round'; g.lineWidth = w; g.beginPath(); pts.forEach(function (p) { g.lineTo(p[0], p[1]); }); g.closePath(); g.fill(); g.stroke(); }
  function ring(n, r, a, r2) { var o = []; for (var i = 0; i < (r2 ? n * 2 : n); i++) { var t = a + i * 2 * PI / (r2 ? n * 2 : n), q = r2 && i % 2 ? r2 : r; o.push([Math.cos(t) * q, Math.sin(t) * q]); } return o; }
  function dot(g, x, y, r, ry) { g.beginPath(); g.ellipse(x, y, r, ry || r, 0, 0, 2 * PI); g.fill(); }
  function line(g, x, y, x2, y2, w) { g.lineCap = 'round'; g.lineWidth = w; g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke(); }
  // c: color si la persona no ha elegido · e: ojos [altura, separación, ancho, alto, giro]
  var KINDS = {
    clover: { n: 'Clover', c: '#35b4f5', e: [.02], d: function (g) { ring(4, .47, 0).forEach(function (p) { dot(g, p[0], p[1], .46); }); dot(g, 0, 0, .64); } },
    flower: { n: 'Flower', c: '#1fcf68', e: [-.02], d: function (g) { ring(5, .53, -PI / 2).forEach(function (p) { dot(g, p[0], p[1], .4); }); dot(g, 0, 0, .68); } },
    star: { n: 'Star', c: '#ffc928', e: [.04], d: function (g) { poly(g, ring(5, .78, -PI / 2, .44), .32); } },
    ghost: { n: 'Ghost', c: '#e6e4f0', e: [-.2], d: function (g) { g.beginPath(); g.moveTo(-.7, .74); g.lineTo(-.7, -.2); g.arc(0, -.2, .7, PI, 0); g.lineTo(.7, .74); g.quadraticCurveTo(.47, 1.04, .24, .76); g.quadraticCurveTo(0, 1.04, -.24, .76); g.quadraticCurveTo(-.47, 1.04, -.7, .74); g.fill(); } },
    mech: { n: 'Mech', c: '#8fa3bd', e: [.1, .25], d: function (g) { poly(g, [[-.5, -.32], [.5, -.32], [.5, .58], [-.5, .58]], .36); line(g, -.84, .02, -.84, .3, .22); line(g, .84, .02, .84, .3, .22); line(g, 0, -.5, 0, -.74, .13); dot(g, 0, -.82, .14); } },
    circle: { n: 'Circle', c: '#ff7a59', e: [-.04], d: function (g) { dot(g, 0, 0, .9); } },
    hexagon: { n: 'Hexagon', c: '#7c6cff', e: [0], d: function (g) { poly(g, ring(6, .76, PI / 6), .3); } },
    square: { n: 'Square', c: '#ea5fc4', e: [-.02], d: function (g) { g.lineJoin = 'round'; g.lineWidth = .36; g.beginPath(); g.moveTo(-.64, -.64); g.quadraticCurveTo(0, -.72, .64, -.64); g.quadraticCurveTo(.72, 0, .64, .64); g.quadraticCurveTo(0, .72, -.64, .64); g.quadraticCurveTo(-.72, 0, -.64, -.64); g.closePath(); g.fill(); g.stroke(); } },
    triangle: { n: 'Triangle', c: '#ff9f1c', e: [.28], d: function (g) { g.translate(0, .17); poly(g, ring(3, .74, -PI / 2), .46); } },
    blob: { n: 'Blob', c: '#2ec4b6', e: [-.02], d: function (g) { polar(g, function (t) { return .82 + .07 * Math.cos(2 * t + .7) + .07 * Math.cos(3 * t - 1); }); } },
    drop: { n: 'Drop', c: '#4f8dff', e: [.24], d: function (g) { g.lineJoin = 'round'; g.lineWidth = .14; g.beginPath(); g.moveTo(.06, -.9); g.bezierCurveTo(.2, -.45, .74, -.2, .74, .28); g.bezierCurveTo(.74, .68, .42, .88, 0, .88); g.bezierCurveTo(-.42, .88, -.74, .68, -.74, .28); g.bezierCurveTo(-.74, -.2, -.14, -.45, .06, -.9); g.closePath(); g.fill(); g.stroke(); } },
    droid: { n: 'Droid', c: '#7bd13c', e: [.12, .3], d: function (g) { g.lineJoin = 'round'; g.lineWidth = .24; g.beginPath(); g.moveTo(-.74, .66); g.lineTo(-.74, .22); g.arc(0, .22, .74, PI, 0); g.lineTo(.74, .66); g.closePath(); g.fill(); g.stroke(); line(g, -.4, -.5, -.6, -.86, .13); line(g, .4, -.5, .6, -.86, .13); } },
    alien: { n: 'Alien', c: '#9be564', e: [.02, .3, .13, .2, .5], d: function (g) { g.beginPath(); g.moveTo(0, .95); g.bezierCurveTo(-.36, .95, -.9, .3, -.9, -.2); g.bezierCurveTo(-.9, -.7, -.48, -.92, 0, -.92); g.bezierCurveTo(.48, -.92, .9, -.7, .9, -.2); g.bezierCurveTo(.9, .3, .36, .95, 0, .95); g.fill(); } },
    cat: { n: 'Cat', c: '#ffab6b', e: [.08, .26], d: function (g) { dot(g, 0, .14, .88, .78); poly(g, [[-.72, -.1], [-.66, -.78], [-.16, -.5]], .16); poly(g, [[.72, -.1], [.66, -.78], [.16, -.5]], .16); } },
    cloud: { n: 'Cloud', c: '#b9d6ff', e: [.12], d: function (g) { dot(g, -.5, .22, .45); dot(g, .52, .24, .43); dot(g, -.14, -.2, .52); dot(g, .34, -.06, .42); poly(g, [[-.5, .3], [.5, .3], [.5, .44], [-.5, .44]], .46); } },
    pill: { n: 'Pill', c: '#ff5a6e', e: [-.26, .19], d: function (g) { line(g, 0, -.4, 0, .4, 1.06); } },
    pebble: { n: 'Pebble', c: '#a9a3b8', e: [.1], d: function (g) { g.translate(0, .16); polar(g, function (t) { var c = Math.cos(t) / .94, s = Math.sin(t) / .68; return 1 / Math.sqrt(c * c + s * s) * (1 + .04 * Math.cos(3 * t + .8)); }); } },
    puddle: { n: 'Puddle', c: '#b388ff', e: [.36], d: function (g) { g.lineJoin = 'round'; g.lineWidth = .2; g.beginPath(); g.moveTo(-.84, .72); g.bezierCurveTo(-.92, .42, -.62, .42, -.52, .16); g.bezierCurveTo(-.36, -.3, .34, -.34, .5, .12); g.bezierCurveTo(.6, .42, .94, .4, .84, .72); g.closePath(); g.fill(); g.stroke(); } }
  };
  var IDS = Object.keys(KINDS);

  /* ---------- el cuerpo: volumen, luz y pelo ---------- */
  function rgb(h) { var n = parseInt(String(h).slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
  function hue(kind, color) {
    var c = rgb(/^#[0-9a-f]{6}$/i.test(color || '') ? color : KINDS[kind].c), l = (c[0] * .3 + c[1] * .59 + c[2] * .11) / 255, k = l < .2 ? (.2 - l) / (1 - l) : 0;   // (un color casi negro se aclara: en el panel oscuro no se vería)
    return c.map(function (v) { return v + (255 - v) * k; });
  }
  var made = {};
  function body(kind, color) {
    if (!KINDS[kind]) kind = IDS[0];
    var key = kind + (color || ''); if (made[key]) return made[key];
    var c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true }), base = hue(kind, color), i, x, y, N = P * P;
    c.width = c.height = P;
    g.save(); g.translate(MID, MID); g.scale(RAD, RAD); g.fillStyle = g.strokeStyle = '#fff'; KINDS[kind].d(g); g.restore();
    var im = g.getImageData(0, 0, P, P), px = im.data, D = new Float32Array(N), H = new Float32Array(N), top = P, low = 0, max = 0;
    // distancia al borde → altura redondeada (como un cojín)
    for (i = 0; i < N; i++) D[i] = px[i * 4 + 3] > 127 ? 1e4 : 0;
    for (y = 1; y < P - 1; y++) for (x = 1; x < P - 1; x++) { i = y * P + x; D[i] = Math.min(D[i], D[i - 1] + 1, D[i - P] + 1, D[i - P - 1] + 1.414, D[i - P + 1] + 1.414); }
    for (y = P - 2; y > 0; y--) for (x = P - 2; x > 0; x--) { i = y * P + x; D[i] = Math.min(D[i], D[i + 1] + 1, D[i + P] + 1, D[i + P + 1] + 1.414, D[i + P - 1] + 1.414); if (D[i] > max) max = D[i]; if (D[i] > 0) { if (y < top) top = y; if (y > low) low = y; } }
    var puff = Math.min(max, 54);
    for (i = 0; i < N; i++) { var q = 1 - Math.min(1, D[i] / puff); H[i] = puff * Math.sqrt(1 - q * q); }
    for (var pass = 0; pass < 3; pass++) {   // sin aristas
      var B = new Float32Array(N), w = 6, s, j;
      for (y = 0; y < P; y++) for (x = 0, s = 0; x < P + w; x++) { if (x < P) s += H[y * P + x]; if (x > 2 * w) s -= H[y * P + x - 2 * w - 1]; j = x - w; if (j >= 0) B[y * P + j] = s / (2 * w + 1); }
      for (x = 0; x < P; x++) for (y = 0, s = 0; y < P + w; y++) { if (y < P) s += B[y * P + x]; if (y > 2 * w) s -= B[(y - 2 * w - 1) * P + x]; j = y - w; if (j >= 0) H[j * P + x] = s / (2 * w + 1); }
    }
    function lit(x, y) {   // luz de arriba a la izquierda y un reflejo suave por abajo
      var i = y * P + x, nx = (H[i - 1] - H[i + 1]) / 2, ny = (H[i - P] - H[i + P]) / 2, l = Math.sqrt(nx * nx + ny * ny + 1);
      var d = Math.max(0, (-nx * .5 - ny * .72 + .62) / l), e = Math.pow(clamp((-nx * .42 - ny * .62 + .72) / l, 0, 1), 9), r = Math.max(0, (nx * .5 + ny * .7) / l) * .13;
      return [.5 + .68 * d + r, e * .3, nx / l, ny / l];
    }
    function tint(l, j) { return 'rgb(' + base.map(function (v) { return Math.round(clamp(v * l[0] * j + 255 * l[1], 0, 255)); }) + ')'; }
    for (y = 1; y < P - 1; y++) for (x = 1; x < P - 1; x++) {
      i = y * P + x; if (!px[i * 4 + 3]) continue;
      var L = lit(x, y); for (var k = 0; k < 3; k++) px[i * 4 + k] = clamp(base[k] * L[0] + 255 * L[1], 0, 255);
    }
    g.putImageData(im, 0, 0);
    g.lineCap = 'round';
    for (var n = 0; n < 5200; n++) {
      x = 2 + Math.random() * (P - 4) | 0; y = 2 + Math.random() * (P - 4) | 0; if (!(D[y * P + x] > 1)) continue;
      var h = lit(x, y), a = Math.atan2(h[3] * 1.6 + .25, h[2] * 1.6) + rnd(-.75, .75), len = rnd(2.5, 5.5) * (D[y * P + x] < 7 ? 1.15 : .8);
      g.globalAlpha = D[y * P + x] < 7 ? .85 : .5; g.strokeStyle = tint(h, rnd(.82, 1.17)); g.lineWidth = rnd(.7, 1.3);
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len); g.stroke();
    }
    g.globalAlpha = 1;
    return (made[key] = { c: c, low: (low - MID) / RAD, top: (top - MID) / RAD, k: KINDS[kind] });
  }

  /* dibuja el bicho: r = radio en px, (x, y) = donde pisa. o: yaw mirada lateral, pit vertical, sq aplastado, eye abierto 0-1 */
  function draw(g, b, x, y, r, o) {
    var yaw = o.yaw || 0, sq = o.sq || 0, k = r / RAD, e = b.k.e, gap = (e[1] || .21) * r, ew = (e[2] || .085) * r, eh = (e[3] || .145) * r, open = o.eye == null ? 1 : o.eye;
    g.save(); g.translate(x, y); g.rotate(o.tilt || 0); g.scale((1 + sq * .7) * (1 - Math.abs(yaw) * .06), 1 - sq); g.translate(0, -b.low * r);
    g.drawImage(b.c, -MID * k, -MID * k, P * k, P * k);
    g.fillStyle = g.strokeStyle = '#15131f'; g.lineCap = 'round';
    for (var s = -1; s < 2; s += 2) {
      var ex = (s * gap + yaw * .3 * r), ey = (e[0] + (o.pit || 0) * .13) * r, sq2 = 1 - clamp(yaw * s, 0, 1) * .3;   // (el ojo del lado al que gira se estrecha)
      g.save(); g.translate(ex, ey);
      if (open < .12) { g.lineWidth = Math.max(1, r * .06); g.beginPath(); g.arc(0, -ew * .5, ew * 1.15, .25 * PI, .75 * PI); g.stroke(); }
      else { g.rotate((e[4] || 0) * s); g.beginPath(); g.ellipse(0, 0, ew * sq2, eh * open, 0, 0, 2 * PI); g.fill(); g.fillStyle = 'rgba(255,255,255,.8)'; g.beginPath(); g.arc(-ew * .28, -eh * .42 * open, ew * .27, 0, 2 * PI); g.fill(); g.fillStyle = '#15131f'; }
      g.restore();
    }
    g.restore();
  }
  function icon(c, kind, color) {
    var dp = Math.min(3, window.devicePixelRatio || 1), w = c.clientWidth || 44, b = body(kind, color), r = w * .4;
    c.width = c.height = Math.round(w * dp); var g = c.getContext('2d'); g.scale(dp, dp);
    draw(g, b, w / 2, w / 2 + (b.low + (-b.low - b.top) / 2) * r, r, {});
  }

  /* ---------- la pantalla ---------- */
  // en directo (room.js): HZBots.send manda lo que pasa aquí y HZBots.recv trae lo de los demás. Cada uno mueve su bicho; los
  // demás lo ven ir al mismo sitio. Posiciones de 0 a 1: x a lo ancho, u hacia arriba
  var wired = null, places = {};   // wired: bichos con su panel conectado (null: sin conexión, cada pantalla va por su cuenta)
  function out(o) { if (wired && window.HZBots.send) window.HZBots.send(o); }
  function nx(x) { return Math.round((x - lo()) / Math.max(1, hi() - lo()) * 1e4) / 1e4; }
  function px(n) { return clamp(lo() + n * (hi() - lo()), size() / 2, innerWidth - size() / 2); }
  function nu(u) { return Math.round(clamp(u / Math.max(1, innerHeight - size()), 0, 1) * 1e4) / 1e4; }
  function pu(n) { return n * Math.max(1, innerHeight - size()); }
  function told(b, h, now) { if (now - (b.said || 0) < 33) return; b.said = now; out({ t: 'd', id: b.id, x: nx(b.x), u: nu(b.up), h: h }); }
  function auto(b) { return !wired || b.me || !wired[b.id]; }   // ¿decide aquí adónde va?
  function go(b, x) { b.tx = x; b.ph = 0; b.y = 0; b.vy = 0; }
  var layer = null, bots = [], timer = 0, last = 0, mx = -1, my = -1, calm = matchMedia('(prefers-reduced-motion: reduce)');
  function size() { return innerWidth < 901 ? 26 : 35; }
  function lo() { return (innerWidth < 901 ? 4 : 244) + size() * .6; }
  function hi() { return innerWidth - (innerWidth < 901 ? 4 : 22) - size() * .6; }
  function free(b, x) { return bots.every(function (o) { return o === b || o.gone || Math.abs((o.tx == null ? o.x : o.tx) - x) > size() * 1.25; }); }
  function spot(b, near) {
    for (var i = 0; i < 14; i++) { var x = near ? b.x + rnd(-1, 1) * near : rnd(lo(), hi()); if (x > lo() && x < hi() && free(b, x)) return x; }
    return null;
  }
  function fit(b) {
    var s = size(), dp = Math.min(3, window.devicePixelRatio || 1);
    b.s = s; b.w = Math.round(s * 1.7); b.h = Math.round(s * 2);
    b.c.width = b.w * dp; b.c.height = b.h * dp; b.c.style.width = b.w + 'px'; b.c.style.height = b.h + 'px'; b.dp = dp;
    b.x = clamp(b.x, lo(), Math.max(lo(), hi())); if (b.tx != null) b.tx = clamp(b.tx, lo(), Math.max(lo(), hi()));
  }
  function add(p) {
    var el = document.createElement('div'); el.className = 'hzb'; el.innerHTML = '<canvas></canvas><span></span><i></i>'; layer.appendChild(el);
    var b = { id: p.id, el: el, c: el.firstChild, t: el.children[1], x: 0, up: 0, vx: 0, vu: 0, tilt: 0, tx: null, y: 0, vy: 0, sq: 0, vs: 0, ph: 0, yaw: 0, ty: 0, pit: 0, tp: 0, eye: 1, blink: rnd(1, 4), wait: rnd(1.5, 4), grow: calm.matches ? 1 : 0, tag: 4.5, z: rnd(0, 3) };
    b.g = b.c.getContext('2d'); grab(b, el.lastChild); bots.push(b); b.x = places[p.id] != null ? px(clamp(places[p.id], 0, 1)) : spot(b) || rnd(lo(), hi()); fit(b); return b;
  }
  /* agarrarlo: sigue al ratón o al dedo colgando; al soltarlo cae con el impulso que llevaba. Un clic sin moverlo pasa a lo que haya debajo */
  function grab(b, hit) {
    var d = null;
    hit.addEventListener('pointerdown', function (e) {
      if (e.button || b.gone) return;
      e.preventDefault(); try { hit.setPointerCapture(e.pointerId); } catch (x) { /* nada */ }
      d = { id: e.pointerId, x: e.clientX, y: e.clientY, bx: b.x, bu: b.up + b.y, px: e.clientX, py: e.clientY, t: e.timeStamp, vx: 0, vy: 0, on: false };
    });
    b.drop = function () { d = null; b.drag = false; b.el.style.zIndex = ''; document.documentElement.classList.remove('hzb-drag'); };   // (otro lo cogió antes)
    hit.addEventListener('pointermove', function (e) {
      if (!d || e.pointerId !== d.id) return;
      if (!d.on) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
        d.on = b.drag = true; b.net = null; b.fly = false; b.said = 0; b.tx = null; b.up = d.bu; b.y = b.vy = 0; b.vs = -3; b.el.style.zIndex = 2; document.documentElement.classList.add('hzb-drag');
      }
      var dt = Math.max(1, e.timeStamp - d.t) / 1000, k = Math.min(1, dt * 18);   // velocidad suavizada, para lanzarlo
      d.vx += ((e.clientX - d.px) / dt - d.vx) * k; d.vy += ((e.clientY - d.py) / dt - d.vy) * k; d.px = e.clientX; d.py = e.clientY; d.t = e.timeStamp;
      b.x = clamp(d.bx + e.clientX - d.x, b.s / 2, innerWidth - b.s / 2); b.up = clamp(d.bu + d.y - e.clientY, 0, innerHeight - b.s); b.vx = d.vx;
      told(b, 1, performance.now()); wake();
    });
    function end(e) {
      if (!d || e.pointerId !== d.id) return;
      var was = d; d = null;
      if (was.on) {
        var held = e.timeStamp - was.t > 90;   // se quedó quieto antes de soltar: cae recto
        b.drag = false; b.el.style.zIndex = ''; document.documentElement.classList.remove('hzb-drag');
        b.vx = held ? 0 : clamp(was.vx, -2200, 2200); b.vu = held ? 0 : clamp(-was.vy, -1800, 1800); b.wait = 15;   // (se queda un rato donde lo dejas)
        b.fly = true;   // (lo cuento yo hasta que pare)
        if (calm.matches) { b.up = b.vx = b.vu = 0; land(b); }
        wake();
      } else if (e.type === 'pointerup') {
        if (e.pointerType !== 'mouse') { b.tag = 2.2; if (b.st !== 'z') jump(b, b.s * 5); mx = my = -1; }
        hit.style.pointerEvents = 'none'; var u = document.elementFromPoint(e.clientX, e.clientY); hit.style.pointerEvents = '';
        if (u && !u.closest('#hz-bots')) { var f = u.closest('input, textarea, select, button, a, [tabindex]'); if (f) f.focus({ preventScroll: true }); if (u.click) u.click(); else u.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
      }
    }
    hit.addEventListener('pointerup', end); hit.addEventListener('pointercancel', end);
    hit.addEventListener('click', function (e) { if (e.isTrusted) e.stopPropagation(); });
  }
  // en el suelo otra vez: se dice dónde. Si cayó fuera de su sitio (encima del menú), vuelve andando, aunque esté dormido
  function land(b) {
    b.fly = false; b.said = 0; var x = clamp(b.x, lo(), hi()), at = x, k, y;
    for (k = 1; !free(b, at) && k < 9; k++) { y = x + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * size() * 1.3; if (y >= lo() && y <= hi() && free(b, y)) at = y; }   // (si cae encima de otro, se aparta)
    x = at; if (Math.abs(x - b.x) > 2) go(b, x);
    places[b.id] = nx(x); out({ t: 'e', id: b.id, x: places[b.id] });
  }
  function recv(o) {
    if (o.t === 'hi') {
      wired = {}; o.on.forEach(function (r) { wired[r[0]] = r[1]; if (r[2] != null) places[r[0]] = r[2]; });
      bots.forEach(function (b) { if (b.me) { places[b.id] = nx(b.tx == null ? b.x : b.tx); out({ t: 'w', x: places[b.id] }); } else if (places[b.id] != null && wired[b.id] && !b.drag && !b.fly) go(b, px(clamp(places[b.id], 0, 1))); });
      wake(); return;
    }
    if (o.t === 'off') { wired = null; bots.forEach(function (b) { if (b.net) { b.net = null; b.vu = 0; } }); wake(); return; }
    if (!wired) return;
    if (o.t === 'in' || o.t === 's') wired[o.id] = o.st; else if (o.t === 'out') delete wired[o.id];
    if (o.x != null) places[o.id] = o.x;
    var b = bots.filter(function (q) { return q.id === o.id; })[0]; if (!b) return;
    if (o.t === 'no') { if (b.drag) b.drop(); }
    else if (o.t === 'd') {
      if (b.drag) return;
      b.fly = false; b.vu = b.vx = 0; b.tx = null; if (b.y) { b.up += b.y; b.y = b.vy = 0; }
      if (!b.net) { b.vs = -3; if (b.me) b.tag = 1.5; }
      b.net = { x: px(o.x), u: pu(o.u), h: o.h, at: performance.now(), land: b.net && b.net.land }; b.wait = 15;
      if (calm.matches || document.hidden) { b.x = b.net.x; b.up = b.net.u; }
    } else if (o.t === 'e') {
      if (b.drag) return;
      var x = px(clamp(o.x, 0, 1)); b.wait = 15;
      if (calm.matches || document.hidden || !b.net) { b.net = null; b.up = b.vu = b.vx = 0; if (calm.matches || document.hidden) b.x = x; else go(b, x); } else { b.net.x = x; b.net.u = 0; b.net.end = true; b.net.at = performance.now(); }
    } else if (o.t === 'w') { if (b.drag || b.fly || b.net) return; if (calm.matches || document.hidden) b.x = px(clamp(o.x, 0, 1)); else go(b, px(clamp(o.x, 0, 1))); b.wait = 12; }
    else if (o.t === 'j') { if (!b.drag && !b.fly && !b.net && b.tx == null) jump(b, b.s * 4.4); }
    wake();
  }
  function set(list) {
    list = (list || []).slice(0, 24);
    if (!list.length && !layer) return;
    if (!layer) { layer = document.createElement('div'); layer.id = 'hz-bots'; layer.setAttribute('aria-hidden', 'true'); document.body.appendChild(layer); }
    list.forEach(function (p) {
      var b = bots.filter(function (o) { return o.id === p.id; })[0] || add(p), kind = KINDS[p.bot] ? p.bot : IDS[0];
      if (b.gone) { b.gone = false; b.tag = 3; }
      if (b.kind !== kind || b.col !== p.color) { if (b.kind) { b.vs = 5; b.tag = 2; } b.kind = kind; b.col = p.color; b.b = body(kind, p.color); }
      if (b.st === 'z' && p.st !== 'z') { b.wait = .3; b.vs = 3; }
      b.me = !!p.me; b.st = p.st; if (b.t.textContent !== (p.name || '')) b.t.textContent = p.name || '';
      b.t.style.setProperty('--c', 'rgb(' + hue(kind, p.color).map(Math.round) + ')');
    });
    bots.forEach(function (b) { if (!list.some(function (p) { return p.id === b.id; })) b.gone = true; });
    wake();
  }
  function wake() { if (!timer && bots.length && !document.hidden) { last = performance.now(); timer = setTimeout(frame, 0); } }
  function jump(b, v) { if (b.y <= 0 && !calm.matches) { b.vy = v; b.vs = -2.5; } }
  function step(b, dt) {
    var s = b.s, air = b.drag || b.net || b.up > 0 || b.vu > 0, asleep = b.st === 'z' && b.tx == null && !air, work = b.st === 'w', still = calm.matches;
    b.grow = clamp(b.grow + (b.gone ? -4 : 2.6) * dt, 0, 1);
    if (still && b.gone) b.grow = 0;
    // ratón encima: dice quién es y se para, para poder agarrarlo
    var over = b.drag || mx >= 0 && Math.abs(mx - b.x) < s * .7 && Math.abs(innerHeight - b.up - s * .55 - my) < s * .75;
    if (over) { b.tag = Math.max(b.tag, .25); if (b.tx != null && auto(b) && b.x > lo() - 2) { b.tx = null; b.vs += .9; if (b.y > 0) b.vy = -.01; places[b.id] = nx(b.x); if (b.me) out({ t: 'w', x: places[b.id] }); } b.wait = Math.max(b.wait, .8); } b.tag -= dt;
    b.t.classList.toggle('on', b.tag > 0 && !b.gone);
    if (still) return;
    if (b.drag) {   // colgando: se inclina hacia donde va y se estira un poco
      b.vx *= Math.pow(.02, dt); b.ty = clamp(b.vx / 500, -1, 1); b.tp = -.4; b.vs -= 12 * dt; told(b, 1, performance.now());
    } else if (b.net) {   // lo mueve otra persona: se le sigue de cerca, suavizado
      var n = b.net, f = 1 - Math.exp(-dt * 24), ox = b.x, ou = b.up;
      b.x += (n.x - b.x) * f; b.up += (n.u - b.up) * f; b.vx = (b.x - ox) / Math.max(.001, dt);
      b.ty = clamp(b.vx / 500, -1, 1); b.tp = n.h ? -.4 : b.up < ou ? .7 : -.6;
      if (n.h) { n.land = false; b.vs -= 12 * dt; } else if (n.u < .02 * innerHeight && b.up < s * .5) { if (!n.land) { n.land = true; b.vs += 3; } } else if (b.up > s) n.land = false;
      if (n.end && b.up < 1.5 && Math.abs(n.x - b.x) < 1.5) { b.x = n.x; b.up = b.vx = b.vu = 0; b.net = null; }
      else if (performance.now() - n.at > 1500) { b.net = null; b.vx = b.vu = 0; if (b.up < 1) b.up = 0; }   // (se cortó: cae solo)
    } else if (b.up > 0 || b.vu > 0) {   // cae (o vuela) y rebota
      b.vu -= 2600 * dt; b.up += b.vu * dt; b.x += b.vx * dt; b.ty = clamp(b.vx / 500, -1, 1); b.tp = b.vu < 0 ? .7 : -.6;
      if (b.x < s / 2 || b.x > innerWidth - s / 2) { b.x = clamp(b.x, s / 2, innerWidth - s / 2); b.vx *= -.6; }
      if (b.up > innerHeight - s) { b.up = innerHeight - s; b.vu = -Math.abs(b.vu) * .3; }
      if (b.up <= 0) { b.up = 0; b.vs += clamp(-b.vu / 260, 1, 6); b.vu = -b.vu > 260 ? -b.vu * .42 : 0; b.vx *= b.vu ? .6 : 0; }
      if (b.fly) { if (b.up > 0 || b.vu > 0) told(b, 0, performance.now()); else land(b); }
      else if (!b.up && !b.vu && (b.x < lo() || b.x > hi())) go(b, clamp(b.x, lo(), hi()));
    } else if (b.fly) land(b);
    b.tilt += ((air ? clamp(b.vx / 1600, -.5, .5) : 0) - b.tilt) * Math.min(1, dt * 10);
    // pasea a saltitos hasta su sitio
    if (air) { /* nada más */ } else if (b.tx != null) {
      var dir = b.tx > b.x ? 1 : -1; b.ty = dir * .85; b.tp = .1;
      b.ph += dt * (work ? 9.5 : 7); var up = Math.sin(b.ph), was = b.y; b.x += dir * dt * s * (work ? 1.5 : 1) * (.45 + Math.abs(up));
      b.y = Math.abs(up) * s * (work ? .2 : .13); if (was > b.y && b.y < s * .03) b.vs += .9;
      if (Math.abs(b.tx - b.x) < s * .06) { b.x = b.tx; b.tx = null; b.wait = Math.max(b.wait, rnd(work ? 1 : 3, work ? 4.5 : 9)); }
    } else if (b.vy || b.y > 0) {
      b.vy -= s * 26 * dt; b.y += b.vy * dt; if (b.y <= 0) { b.y = 0; b.vy = 0; b.vs += 3.4; }
    }
    if (b.tx == null && !asleep && !air) {
      b.wait -= dt;
      if (b.wait <= 0) {
        var r = Math.random(); b.wait = rnd(1.2, work ? 3.2 : 6);
        if (!auto(b)) { b.ty = rnd(-1, 1); b.tp = rnd(-.8, .8); }   // (pasear y saltar lo decide su dueño)
        else if (r < (work ? .5 : .3)) { var to = b.x < lo() || b.x > hi() ? spot(b) : spot(b, s * (work ? 7 : 4)); if (to != null) { go(b, to); places[b.id] = nx(to); if (b.me) out({ t: 'w', x: places[b.id] }); } }
        else if (r < (work ? .68 : .38)) { jump(b, s * rnd(3.6, 5)); if (b.me) out({ t: 'j' }); }
        else { b.ty = rnd(-1, 1); b.tp = rnd(-.8, .8); }
      }
      if (mx >= 0 && Math.hypot(mx - b.x, my - innerHeight + s * .5) < 260) { b.ty = clamp((mx - b.x) / 110, -1, 1); b.tp = clamp((my - innerHeight + s * .5) / 130, -1, 1); }
    }
    if (asleep) { b.ty = .15; b.tp = .8; }
    b.yaw += (b.ty - b.yaw) * Math.min(1, dt * 7); b.pit += (b.tp - b.pit) * Math.min(1, dt * 7);
    b.vs += (-b.sq * 190 - b.vs * 13) * dt; b.sq = clamp(b.sq + b.vs * dt, -.22, .28);
    b.blink -= dt; if (b.blink < -.16) b.blink = rnd(1.6, 5.5);
    b.eye = asleep ? Math.max(0, b.eye - dt * 3) : b.blink < 0 ? Math.abs(b.blink + .08) / .08 : Math.min(1, b.eye + dt * 6);
    b.z += dt;
  }
  function paint(b) {
    var g = b.g, s = b.s, r = s / 2, gx = b.w / 2, gy = b.h - s * .12, gr = b.grow, asleep = b.st === 'z' && b.tx == null && !b.drag && !b.net && !(b.up > 0), e = b.grow < 1 ? gr * (1 + Math.sin(gr * PI) * .25) : 1;
    g.setTransform(b.dp, 0, 0, b.dp, 0, 0); g.clearRect(0, 0, b.w, b.h);
    g.fillStyle = 'rgba(0,0,0,' + (.34 * gr * (1 - clamp(b.y / s, 0, .7)) * (1 - clamp(b.up / s, 0, 1))).toFixed(3) + ')'; g.beginPath(); g.ellipse(gx, gy, r * .72 * e, r * .13 * e, 0, 0, 2 * PI); g.fill();
    var br = asleep && !calm.matches ? .05 + Math.sin(b.z * 1.7) * .03 : 0;
    if (e > .02) draw(g, b.b, gx, gy - b.y, r * e, { yaw: calm.matches ? 0 : b.yaw, pit: b.pit, sq: b.sq + br, eye: calm.matches ? (asleep ? 0 : 1) : b.eye, tilt: b.tilt + (b.tx != null ? b.yaw * .07 : 0) });
    if (asleep && gr === 1) for (var i = 0; i < 2; i++) {   // las «z» que suben
      var q = calm.matches ? .4 : (b.z * .32 + i * .5) % 1, a = Math.sin(q * PI) * .85, w = s * (.05 + q * .05), zx = gx + r * (.62 + q * .42) + Math.sin(q * 7) * 1.2, zy = gy - s * (.82 + q * .5);
      g.strokeStyle = b.t.style.getPropertyValue('--c'); g.globalAlpha = a; g.lineWidth = Math.max(1, s * .035); g.lineCap = g.lineJoin = 'round';
      g.beginPath(); g.moveTo(zx - w, zy - w); g.lineTo(zx + w, zy - w); g.lineTo(zx - w, zy + w); g.lineTo(zx + w, zy + w); g.stroke(); g.globalAlpha = 1;
    }
    b.el.style.transform = 'translate3d(' + (b.x - b.w / 2).toFixed(1) + 'px,' + (-b.up).toFixed(1) + 'px,0)';
    if (b.tag > -.3) { var tw = b.t.offsetWidth / 2, dx = clamp(b.x, (innerWidth < 901 ? 6 : 240) + tw, innerWidth - 8 - tw) - b.x; b.t.style.marginLeft = dx.toFixed(1) + 'px'; }
  }
  function frame() {
    timer = 0; if (document.hidden) return;
    var now = performance.now(), dt = Math.min(.05, (now - last) / 1000), quiet = true, fast = false; last = now;
    bots = bots.filter(function (b) {
      if (b.s !== size()) fit(b);
      step(b, dt); paint(b);
      if (b.gone && b.grow <= 0) { if (b.drag) b.drop(); b.el.remove(); return false; }
      if (b.drag || b.net || b.up > 0) { fast = true; quiet = false; }
      if (b.st !== 'z' || b.tx != null || b.grow < 1 || b.tag > 0 || b.eye > 0 || b.y > 0) quiet = false;
      return true;
    });
    if (bots.length && fast) { timer = 1; requestAnimationFrame(frame); }   // (en la mano o cayendo, a toda velocidad)
    else if (bots.length) timer = setTimeout(function () { requestAnimationFrame(frame); }, calm.matches ? 250 : quiet ? 70 : 18);   // ~30 imágenes por segundo; todos dormidos, ~12
  }
  addEventListener('resize', function () { bots.forEach(fit); wake(); });
  document.addEventListener('visibilitychange', wake);
  // (solo ratón de verdad: en el móvil, tras un toque, el navegador inventa uno que se queda quieto encima)
  document.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse') { mx = e.clientX; my = e.clientY; } }, { passive: true });
  document.documentElement.addEventListener('mouseleave', function () { mx = my = -1; });

  window.HZBots = { set: set, recv: recv, send: null, icon: icon, kinds: IDS.map(function (k) { return [k, KINDS[k].n]; }), color: function (k) { return (KINDS[k] || KINDS.clover).c; } };
})();
