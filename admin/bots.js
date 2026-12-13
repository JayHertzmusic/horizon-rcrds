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
  function shape(g, w, f) {
    if (g.thin) {   // (transparente: relleno y borde se pintan juntos aparte, para que el borde no se note)
      var c = document.createElement('canvas'), q = c.getContext('2d'), m = g.getTransform(); c.width = c.height = P; q.setTransform(m); q.fillStyle = q.strokeStyle = g.solid; shape(q, w, f);
      g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = g.thin; g.drawImage(c, 0, 0); g.restore(); return;
    }
    g.lineJoin = g.lineCap = 'round'; g.lineWidth = w; g.beginPath(); f(g); g.closePath(); g.fill(); g.stroke();
  }
  function both(f) { f(-1); f(1); }
  function curve(g, w, x, y, a, b, c, d, x2, y2) { g.lineCap = 'round'; g.lineWidth = w; g.beginPath(); g.moveTo(x, y); g.bezierCurveTo(a, b, c, d, x2, y2); g.stroke(); }
  // el cuerpo de casi todos: redondo por arriba, con dos piececitos
  function torso(g, r, cy, bot) { g.beginPath(); g.moveTo(-r, cy); g.arc(0, cy, r, PI, 0); g.bezierCurveTo(r * 1.06, bot - .12, r * .8, bot, r * .5, bot); g.lineTo(-r * .5, bot); g.bezierCurveTo(-r * .8, bot, -r * 1.06, bot - .12, -r, cy); g.closePath(); g.fill(); both(function (s) { dot(g, s * r * .48, bot, .24, .15); }); }
  // c: color si la persona no ha elegido · e: ojos [altura, separación, ancho, alto, giro] · d: silueta · m: detalles encima, más claros (L) o más oscuros (K)
  var L = 'rgba(255,255,255,.5)', K = 'rgba(20,14,32,.36)';
  function ink(g, c) { var a = /^rgba\((.*),([\d.]+)\)$/.exec(c); g.fillStyle = g.strokeStyle = c; g.thin = a ? +a[2] : 0; g.solid = a ? 'rgb(' + a[1] + ')' : c; }
  var KINDS = {
    ghost: { n: 'Ghost', c: '#e6e4f0', e: [-.2], d: function (g) { g.beginPath(); g.moveTo(-.7, .74); g.lineTo(-.7, -.2); g.arc(0, -.2, .7, PI, 0); g.lineTo(.7, .74); g.quadraticCurveTo(.47, 1.04, .24, .76); g.quadraticCurveTo(0, 1.04, -.24, .76); g.quadraticCurveTo(-.47, 1.04, -.7, .74); g.fill(); } },
    cat: { n: 'Cat', c: '#ffab6b', e: [-.06, .27], d: function (g) { torso(g, .74, -.02, .84); both(function (s) { shape(g, .12, function (g) { g.moveTo(s * .68, -.2); g.lineTo(s * .64, -.98); g.lineTo(s * .16, -.62); }); }); curve(g, .2, .6, .7, 1.1, .75, 1.16, .3, .96, .02); }, m: function (g) { ink(g, K); both(function (s) { shape(g, .05, function (g) { g.moveTo(s * .56, -.6); g.lineTo(s * .57, -.82); g.lineTo(s * .4, -.68); }); }); shape(g, .05, function (g) { g.moveTo(-.05, .16); g.lineTo(.05, .16); g.lineTo(0, .21); }); } },
    bunny: { n: 'Bunny', c: '#ffc4dc', e: [.12, .25], d: function (g) { torso(g, .68, .14, .86); line(g, -.3, -.4, -.36, -1.02, .34); line(g, .3, -.4, .36, -.86, .34); line(g, .36, -.86, .72, -.74, .3); }, m: function (g) { ink(g, K); line(g, -.31, -.56, -.36, -.98, .12); line(g, .31, -.56, .35, -.78, .12); shape(g, .05, function (g) { g.moveTo(-.05, .33); g.lineTo(.05, .33); g.lineTo(0, .38); }); } },
    bear: { n: 'Bear', c: '#c98a5b', e: [-.12, .29], d: function (g) { torso(g, .8, 0, .84); both(function (s) { dot(g, s * .6, -.66, .29); }); }, m: function (g) { ink(g, K); both(function (s) { dot(g, s * .61, -.68, .14); }); ink(g, L); dot(g, 0, .2, .3, .23); ink(g, 'rgba(20,14,32,.85)'); dot(g, 0, .1, .1, .07); } },
    frog: { n: 'Frog', c: '#7bd13c', e: [-.56, .42, .11, .15], d: function (g) { dot(g, 0, .2, .92, .62); both(function (s) { dot(g, s * .42, -.5, .33); dot(g, s * .6, .78, .34, .16); }); }, m: function (g) { ink(g, L); dot(g, 0, .58, .5, .26); ink(g, 'rgba(20,14,32,.75)'); g.lineCap = 'round'; g.lineWidth = .07; g.beginPath(); g.arc(0, -.22, .42, .2 * PI, .8 * PI); g.stroke(); } },
    octopus: { n: 'Octopus', c: '#ff6f91', e: [-.14, .26], d: function (g) { dot(g, 0, -.22, .76, .74); shape(g, .1, function (g) { g.moveTo(-.5, .1); g.lineTo(.5, .1); g.lineTo(.46, .56); g.lineTo(-.46, .56); }); both(function (s) { curve(g, .27, s * .5, .3, s * .62, .86, s * .9, .86, s * 1.02, .5); curve(g, .27, s * .2, .4, s * .2, .8, s * .3, .86, s * .46, .82); }); }, m: function (g) { ink(g, L); dot(g, -.36, -.68, .1); dot(g, -.1, -.78, .06); ink(g, 'rgba(20,14,32,.75)'); dot(g, 0, .12, .08, .09); } },
    mushroom: { n: 'Mushroom', c: '#ff5a6e', e: [.36, .2], d: function (g) { shape(g, .2, function (g) { g.moveTo(-.86, -.02); g.bezierCurveTo(-.86, -1.16, .86, -1.16, .86, -.02); g.bezierCurveTo(.5, .14, -.5, .14, -.86, -.02); }); shape(g, .2, function (g) { g.moveTo(-.4, 0); g.lineTo(.4, 0); g.bezierCurveTo(.44, .4, .56, .78, .36, .8); g.lineTo(-.36, .8); g.bezierCurveTo(-.56, .78, -.44, .4, -.4, 0); }); }, m: function (g) { ink(g, 'rgba(255,255,255,.62)'); shape(g, .1, function (g) { g.moveTo(-.46, .16); g.quadraticCurveTo(0, .24, .46, .16); g.lineTo(.62, .95); g.lineTo(-.62, .95); }); ink(g, 'rgba(255,255,255,.8)'); dot(g, 0, -.5, .2, .18); dot(g, -.58, -.24, .16, .15); dot(g, .58, -.24, .16, .15); } },
    devil: { n: 'Devil', c: '#ff4242', e: [-.06, .27, .09, .14, -.35], d: function (g) { torso(g, .72, .02, .84); both(function (s) { shape(g, .08, function (g) { g.moveTo(s * .26, -.6); g.quadraticCurveTo(s * .62, -.66, s * .6, -1.08); g.quadraticCurveTo(s * .9, -.6, s * .56, -.34); }); }); curve(g, .12, .6, .66, 1, .8, 1.1, .4, .98, .16); shape(g, .08, function (g) { g.moveTo(.98, -.12); g.lineTo(1.18, .16); g.lineTo(.82, .18); }); }, m: function (g) { ink(g, K); both(function (s) { shape(g, .04, function (g) { g.moveTo(s * .6, -1.1); g.quadraticCurveTo(s * .82, -.8, s * .7, -.66); g.lineTo(s * .52, -.74); }); }); ink(g, 'rgba(20,14,32,.8)'); g.lineWidth = .06; g.lineCap = 'round'; g.beginPath(); g.arc(0, .12, .2, .15 * PI, .85 * PI); g.stroke(); ink(g, '#fff'); shape(g, .03, function (g) { g.moveTo(.06, .33); g.lineTo(.16, .28); g.lineTo(.13, .42); }); } },
    mech: { n: 'Robot', c: '#8fa3bd', e: [-.2, .24], d: function (g) { shape(g, .3, function (g) { g.moveTo(-.64, -.56); g.lineTo(.64, -.56); g.lineTo(.64, .12); g.lineTo(-.64, .12); }); shape(g, .2, function (g) { g.moveTo(-.36, .3); g.lineTo(.36, .3); g.lineTo(.36, .7); g.lineTo(-.36, .7); }); both(function (s) { line(g, s * .9, -.32, s * .9, -.12, .18); line(g, s * .52, .42, s * .74, .62, .18); dot(g, s * .26, .86, .2, .14); }); line(g, 0, -.7, 0, -.98, .1); dot(g, 0, -1.04, .13); }, m: function (g) { ink(g, 'rgba(255,255,255,.62)'); shape(g, .24, function (g) { g.moveTo(-.46, -.4); g.lineTo(.46, -.4); g.lineTo(.46, 0); g.lineTo(-.46, 0); }); ink(g, '#ff5a6e'); dot(g, 0, -1.04, .13); ink(g, K); line(g, -.16, .54, .16, .54, .09); } },
    alien: { n: 'Alien', c: '#9be564', e: [-.22, .33, .15, .23, .5], d: function (g) { g.beginPath(); g.moveTo(0, .5); g.bezierCurveTo(-.4, .5, -.92, .06, -.92, -.38); g.bezierCurveTo(-.92, -.86, -.46, -1.06, 0, -1.06); g.bezierCurveTo(.46, -1.06, .92, -.86, .92, -.38); g.bezierCurveTo(.92, .06, .4, .5, 0, .5); g.fill(); shape(g, .2, function (g) { g.moveTo(-.2, .4); g.lineTo(.2, .4); g.lineTo(.3, .78); g.lineTo(-.3, .78); }); both(function (s) { line(g, s * .28, .56, s * .56, .72, .15); dot(g, s * .22, .88, .17, .11); }); }, m: function (g) { ink(g, 'rgba(20,14,32,.7)'); g.lineCap = 'round'; g.lineWidth = .06; g.beginPath(); g.arc(0, .16, .1, .15 * PI, .85 * PI); g.stroke(); } },
    dino: { n: 'Dino', c: '#1fcf68', e: [-.2, .26], d: function (g) { torso(g, .68, -.08, .84); [[0, -.78, 0], [-.46, -.6, -.65], [.46, -.6, .65]].forEach(function (p) { g.save(); g.translate(p[0], p[1]); g.rotate(p[2]); shape(g, .1, function (g) { g.moveTo(-.18, .1); g.lineTo(0, -.3); g.lineTo(.18, .1); }); g.restore(); }); shape(g, .14, function (g) { g.moveTo(.4, .3); g.quadraticCurveTo(.8, .5, 1.16, .34); g.quadraticCurveTo(1.02, .86, .4, .8); }); both(function (s) { line(g, s * .6, .2, s * .8, .3, .16); }); }, m: function (g) { ink(g, L); dot(g, 0, .5, .4, .36); ink(g, K); [[0, -.78, 0], [-.46, -.6, -.65], [.46, -.6, .65]].forEach(function (p) { g.save(); g.translate(p[0], p[1]); g.rotate(p[2]); shape(g, .1, function (g) { g.moveTo(-.14, .02); g.lineTo(0, -.3); g.lineTo(.14, .02); }); g.restore(); }); } },
    penguin: { n: 'Penguin', c: '#4f8dff', e: [-.26, .22], d: function (g) { torso(g, .7, -.16, .84); both(function (s) { shape(g, .16, function (g) { g.moveTo(s * .62, -.1); g.quadraticCurveTo(s * 1, .2, s * .96, .5); g.quadraticCurveTo(s * .76, .4, s * .62, .36); }); }); }, m: function (g) { ink(g, 'rgba(255,255,255,.82)'); both(function (s) { dot(g, s * .24, -.22, .29, .3); }); dot(g, 0, .34, .5, .5); ink(g, '#ff9f1c'); shape(g, .07, function (g) { g.moveTo(-.13, -.06); g.lineTo(.13, -.06); g.lineTo(0, .1); }); both(function (s) { dot(g, s * .34, .88, .24, .11); }); } },
    bat: { n: 'Bat', c: '#9b6bff', e: [0, .22], d: function (g) { dot(g, 0, .1, .6, .66); both(function (s) { shape(g, .1, function (g) { g.moveTo(s * .46, -.28); g.lineTo(s * .44, -.86); g.lineTo(s * .1, -.5); }); shape(g, .08, function (g) { g.moveTo(s * .4, -.06); g.quadraticCurveTo(s * .8, -.5, s * 1.2, -.42); g.quadraticCurveTo(s * 1.1, .02, s * 1.2, .42); g.quadraticCurveTo(s * 1, .26, s * .88, .48); g.quadraticCurveTo(s * .7, .3, s * .4, .5); }); dot(g, s * .24, .78, .15, .12); }); }, m: function (g) { ink(g, 'rgba(20,14,32,.34)'); both(function (s) { shape(g, .04, function (g) { g.moveTo(s * .62, -.02); g.quadraticCurveTo(s * .86, -.34, s * 1.14, -.34); g.quadraticCurveTo(s * 1.02, 0, s * 1.12, .34); g.quadraticCurveTo(s * .98, .18, s * .86, .4); g.quadraticCurveTo(s * .76, .26, s * .62, .3); }); }); ink(g, '#fff'); both(function (s) { shape(g, .03, function (g) { g.moveTo(s * .05, .25); g.lineTo(s * .14, .25); g.lineTo(s * .1, .37); }); }); } },
    cactus: { n: 'Cactus', c: '#2ec4b6', e: [-.14, .2], d: function (g) { line(g, 0, -.48, 0, .42, .92); curve(g, .27, -.4, .3, -.86, .34, -.88, .1, -.86, -.14); curve(g, .27, .4, .12, .86, .16, .88, -.1, .86, -.36); both(function (s) { dot(g, s * .24, .86, .2, .13); }); dot(g, .14, -1.02, .17); }, m: function (g) { ink(g, L); [[-.28, -.62], [.28, -.5], [-.24, .28], [.02, .46], [.28, .26], [-.02, -.72]].forEach(function (p) { line(g, p[0], p[1], p[0], p[1] + .1, .06); }); ink(g, '#ff6fae'); dot(g, .14, -1.04, .18); ink(g, '#ffe27a'); dot(g, .14, -1.04, .07); } },
    flame: { n: 'Flame', c: '#ff7a1a', e: [.28, .22], d: function (g) { shape(g, .1, function (g) { g.moveTo(.02, -1.12); g.bezierCurveTo(.2, -.72, .5, -.62, .52, -.34); g.quadraticCurveTo(.62, -.44, .62, -.62); g.bezierCurveTo(.96, -.2, .86, .9, 0, .9); g.bezierCurveTo(-.86, .9, -.94, .1, -.58, -.26); g.quadraticCurveTo(-.5, -.1, -.4, -.12); g.bezierCurveTo(-.44, -.6, -.08, -.72, .02, -1.12); }); }, m: function (g) { ink(g, 'rgba(255,240,150,.62)'); shape(g, .1, function (g) { g.moveTo(.02, -.3); g.bezierCurveTo(.2, 0, .52, .1, .48, .44); g.bezierCurveTo(.42, .84, -.42, .84, -.48, .44); g.bezierCurveTo(-.52, .1, -.12, 0, .02, -.3); }); } },
    shark: { n: 'Shark', c: '#7fa6c9', e: [-.18, .34], d: function (g) { torso(g, .74, .02, .84); shape(g, .1, function (g) { g.moveTo(-.26, -.56); g.quadraticCurveTo(-.06, -1.02, .34, -1.14); g.quadraticCurveTo(.2, -.8, .34, -.56); }); both(function (s) { shape(g, .12, function (g) { g.moveTo(s * .7, .22); g.quadraticCurveTo(s * .98, .34, s * 1.02, .62); g.lineTo(s * .7, .52); }); }); }, m: function (g) { ink(g, 'rgba(255,255,255,.7)'); dot(g, 0, .52, .52, .42); ink(g, 'rgba(20,14,32,.8)'); shape(g, .06, function (g) { g.moveTo(-.34, .1); g.quadraticCurveTo(0, .2, .34, .1); g.quadraticCurveTo(0, .52, -.34, .1); }); ink(g, '#fff'); [-.2, 0, .2].forEach(function (x) { shape(g, .02, function (g) { g.moveTo(x - .08, .12 + (x ? 0 : .03)); g.lineTo(x + .08, .12 + (x ? 0 : .03)); g.lineTo(x, .25); }); }); } },
    dj: { n: 'DJ', c: '#35b4f5', e: [-.08, .24], d: function (g) { torso(g, .74, 0, .84); g.lineWidth = .2; g.beginPath(); g.arc(0, -.06, .8, PI, 0); g.stroke(); both(function (s) { line(g, s * .84, -.12, s * .84, .2, .36); }); }, m: function (g) { ink(g, '#262233'); g.lineWidth = .2; g.beginPath(); g.arc(0, -.06, .82, PI, 0); g.stroke(); both(function (s) { line(g, s * .86, -.12, s * .86, .2, .36); }); ink(g, 'rgba(255,255,255,.6)'); both(function (s) { line(g, s * .95, -.02, s * .95, .12, .07); }); ink(g, 'rgba(20,14,32,.75)'); g.lineWidth = .06; g.beginPath(); g.arc(0, .1, .13, .12 * PI, .88 * PI); g.stroke(); } },
    axolotl: { n: 'Axolotl', c: '#ff9ecb', e: [-.02, .42, .075, .1], d: function (g) { dot(g, 0, -.02, .8, .62); both(function (s) { line(g, s * .6, -.36, s * .92, -.76, .17); line(g, s * .7, -.12, s * 1.14, -.3, .17); line(g, s * .68, .1, s * 1.1, .16, .17); dot(g, s * .34, .82, .2, .13); }); shape(g, .2, function (g) { g.moveTo(-.36, .4); g.lineTo(.36, .4); g.lineTo(.36, .74); g.lineTo(-.36, .74); }); }, m: function (g) { ink(g, 'rgba(190,30,110,.6)'); both(function (s) { line(g, s * .7, -.48, s * .92, -.76, .16); line(g, s * .84, -.18, s * 1.14, -.3, .16); line(g, s * .84, .12, s * 1.1, .16, .16); }); ink(g, 'rgba(20,14,32,.75)'); g.lineCap = 'round'; g.lineWidth = .06; g.beginPath(); g.arc(0, 0, .2, .18 * PI, .82 * PI); g.stroke(); } }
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
    if (KINDS[kind].m) { g.save(); g.globalCompositeOperation = 'source-atop'; g.translate(MID, MID); g.scale(RAD, RAD); KINDS[kind].m(g); g.restore(); }
    return (made[key] = { c: c, low: (low - MID) / RAD, top: (top - MID) / RAD, k: KINDS[kind] });
  }

  // el dibujo, ya reducido a mitades hasta cerca del tamaño final: pequeño y en movimiento no tiembla
  function mip(b, want) {
    b.m = b.m || [b.c]; var i = 0;
    while (b.m[i].width / 2 >= want) { if (!b.m[i + 1]) { var c = document.createElement('canvas'), h = b.m[i].width / 2; c.width = c.height = h; c.getContext('2d').drawImage(b.m[i], 0, 0, h, h); b.m.push(c); } i++; }
    return b.m[i];
  }
  /* dibuja el bicho: r = radio en px, (x, y) = donde pisa. o: yaw mirada lateral, pit vertical, sq aplastado, eye abierto 0-1 */
  function draw(g, b, x, y, r, o) {
    var yaw = o.yaw || 0, sq = o.sq || 0, k = r / RAD, e = b.k.e, big = r < 15 ? 1.35 : 1, gap = (e[1] || .21) * r * (big > 1 ? 1.12 : 1), ew = (e[2] || .085) * r * big, eh = (e[3] || .145) * r * big, open = o.eye == null ? 1 : o.eye;
    g.save(); g.translate(x, y); g.rotate(o.tilt || 0); g.scale((1 + sq * .7) * (1 - Math.abs(yaw) * .06), 1 - sq); g.translate(0, -b.low * r);
    g.imageSmoothingQuality = 'high'; g.drawImage(mip(b, P * k * (o.dp || 2)), -MID * k, -MID * k, P * k, P * k);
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
    draw(g, b, w / 2, w / 2 + (b.low + (-b.low - b.top) / 2) * r, r, { dp: dp });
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
  // ¿decide aquí adónde va? El tuyo, sí (con dos pestañas tuyas abiertas, solo una); el de otro, solo si no está en directo
  function auto(b) { return b.me ? performance.now() - (b.ceded || -1e9) > 25e3 : !wired || !wired[b.id]; }
  // (si ya iba andando, solo cambia de destino; si está en pleno salto, primero cae)
  function go(b, x) { if (b.y > b.s * .2 && b.tx == null) { b.next = x; return; } if (b.tx == null) { b.ph = Math.asin(clamp(b.y / (b.s * .2), 0, 1)); b.vy = 0; } b.next = null; b.tx = x; }
  var layer = null, bots = [], timer = 0, last = 0, mx = -1, my = -1, mAt = 0, offT = 0, calm = matchMedia('(prefers-reduced-motion: reduce)');
  function size() { return innerWidth < 901 ? 21 : 27.5; }
  function lo() { return (innerWidth < 901 ? 4 : 244) + size() * .6; }
  function hi() { return innerWidth - (innerWidth < 901 ? 4 : 22) - size() * .6; }
  function free(b, x) { return bots.every(function (o) { return o === b || o.gone || Math.abs((o.tx == null ? o.x : o.tx) - x) > 34; }); }   // (34: lo que ocupa su zona de agarre)
  function spot(b, near) {
    for (var i = 0; i < 14; i++) { var x = near ? b.x + rnd(-1, 1) * near : rnd(lo(), hi()); if (x > lo() && x < hi() && free(b, x)) return x; }
    return null;
  }
  function fit(b) {
    var s = size(), dp = Math.min(3, window.devicePixelRatio || 1);
    b.s = s; b.w = Math.round(s * 1.7); b.h = Math.round(s * 2);
    b.c.width = Math.round(b.w * dp); b.c.height = Math.round(b.h * dp); b.c.style.width = b.w + 'px'; b.c.style.height = b.h + 'px'; b.dp = b.c.width / b.w; b.real = window.devicePixelRatio;
    b.x = clamp(b.x, lo(), Math.max(lo(), hi())); if (b.tx != null) b.tx = clamp(b.tx, lo(), Math.max(lo(), hi()));
  }
  function add(p) {
    var el = document.createElement('div'); el.className = 'hzb'; el.innerHTML = '<canvas></canvas><i></i>'; layer.appendChild(el);
    var t = document.createElement('span'); t.className = 'hzn'; layer.appendChild(t);   // el nombre va aparte del bicho: siempre en píxeles enteros, para que no tiemble ni se emborrone
    var b = { id: p.id, el: el, c: el.firstChild, t: t, tw: 0, th: 0, lift: 0, ex: 0, tries: 0, x: 0, up: 0, vx: 0, vu: 0, tilt: 0, tv: 0, jel: 0, hit: null, tx: null, y: 0, vy: 0, sq: 0, vs: 0, ph: 0, yaw: 0, ty: 0, pit: 0, tp: 0, eye: 1, blink: rnd(1, 4), wait: rnd(1.5, 4), grow: calm.matches ? 1 : 0, tag: 4.5, z: rnd(0, 3) };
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
      if (e.pointerType === 'mouse' && !e.buttons && e.isTrusted) { loose(); return; }   // (se soltó fuera y no nos enteramos)
      if (!d.on) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
        d.on = b.drag = true; b.net = b.hit = null; b.fly = false; b.said = 0; b.tx = null; b.up = d.bu; b.y = b.vy = 0; b.vs = -3; b.el.style.zIndex = 2; document.documentElement.classList.add('hzb-drag');
      }
      var dt = Math.max(1, e.timeStamp - d.t) / 1000, k = Math.min(1, dt * 18);   // velocidad suavizada, para lanzarlo
      d.vx += ((e.clientX - d.px) / dt - d.vx) * k; d.vy += ((e.clientY - d.py) / dt - d.vy) * k; d.px = e.clientX; d.py = e.clientY; d.t = e.timeStamp;
      b.x = clamp(d.bx + e.clientX - d.x, b.s / 2, innerWidth - b.s / 2); b.up = clamp(d.bu + d.y - e.clientY, 0, innerHeight - b.s); b.vx = d.vx;
      told(b, 1, performance.now()); wake();
    });
    // suelto a la fuerza: ventana que se abre, otra app, pestaña de fondo… (si no, se quedaba flotando para siempre)
    function loose() {
      if (!d) return; var on = d.on; d = null; if (!on) return;
      b.drop(); b.vx = b.vu = 0; b.wait = 15; b.fly = true;
      if (calm.matches || document.hidden) { b.up = 0; land(b); } wake();
    }
    b.loose = loose;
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
    hit.addEventListener('pointerup', end); hit.addEventListener('pointercancel', end); hit.addEventListener('lostpointercapture', loose);
    hit.addEventListener('click', function (e) { if (e.isTrusted) e.stopPropagation(); });
  }
  // en el suelo otra vez: se dice dónde. Si cayó fuera de su sitio (encima del menú), vuelve andando, aunque esté dormido
  function land(b) {
    b.fly = false; b.said = 0; var x = clamp(b.x, lo(), hi()), at = x, k, y;
    for (k = 1; !free(b, at) && k < 9; k++) { y = x + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 36; if (y >= lo() && y <= hi() && free(b, y)) at = y; }   // (si cae encima de otro, se aparta)
    x = at; if (Math.abs(x - b.x) > 2) go(b, x);
    places[b.id] = nx(x); out({ t: 'e', id: b.id, x: places[b.id] });
  }
  function recv(o) {
    if (o.t === 'hi') {
      clearTimeout(offT); wired = {}; var at = {}; o.on.forEach(function (r) { wired[r[0]] = r[1]; if (r[2] != null) at[r[0]] = places[r[0]] = r[2]; });
      bots.forEach(function (b) { if (b.drag || b.fly) return; if (b.me && at[b.id] == null) { places[b.id] = nx(b.tx == null ? b.x : b.tx); out({ t: 'w', x: places[b.id] }); } else if (at[b.id] != null) { var to = px(clamp(at[b.id], 0, 1)); if (Math.abs(to - b.x) > 3) go(b, to); } });
      wake(); return;
    }
    // corte: se espera a que vuelva antes de moverlos cada pantalla por su cuenta
    if (o.t === 'off') { clearTimeout(offT); offT = setTimeout(function () { wired = null; }, 40e3); bots.forEach(function (b) { if (b.net) { b.net = null; b.vx = b.vu = 0; } }); wake(); return; }
    if (!wired) return;
    if (o.t === 'in' || o.t === 's') wired[o.id] = o.st; else if (o.t === 'out') delete wired[o.id];
    if (o.x != null) places[o.id] = o.x;
    var b = bots.filter(function (q) { return q.id === o.id; })[0]; if (!b) return;
    if (b.me && (o.t === 'w' || o.t === 'j')) b.ceded = performance.now();   // (lo lleva otra pestaña mía)
    if (o.t === 'no') { if (b.drag) { b.drop(); b.vx = b.vu = 0; if (calm.matches) b.up = 0; } }
    else if (o.t === 'd') {
      if (b.drag) return;
      b.fly = false; b.vu = b.vx = 0; b.tx = null; if (b.y) { b.up += b.y; b.y = b.vy = 0; }
      if (!b.net) { b.vs = -3; if (b.me) b.tag = 1.5; }
      var t = performance.now(), n = b.net || (b.hit = null, b.net = { q: [{ t: t - 34, x: b.x, u: b.up }] }); b.wait = 15;
      n.x = px(o.x); n.u = pu(o.u); n.h = o.h; n.at = t; n.end = false; n.q.push({ t: t, x: n.x, u: n.u });
      if (calm.matches || document.hidden) { b.x = b.net.x; b.up = b.net.u; }
    } else if (o.t === 'e') {
      if (b.drag) return;
      var x = px(clamp(o.x, 0, 1)); b.wait = 15;
      if (calm.matches || document.hidden || !b.net) { b.net = null; b.up = b.vu = b.vx = 0; if (calm.matches || document.hidden) b.x = x; else go(b, x); } else { b.net.x = x; b.net.u = 0; b.net.h = 0; b.net.end = true; b.net.at = performance.now(); b.net.q.push({ t: b.net.at, x: b.net.q[b.net.q.length - 1].x, u: 0 }); }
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
      b.me = !!p.me; b.st = p.st; if (b.t.textContent !== (p.name || '')) { b.t.textContent = b.el.dataset.n = p.name || ''; b.tw = 0; }
      b.t.style.setProperty('--c', 'rgb(' + hue(kind, p.color).map(Math.round) + ')');
    });
    bots.forEach(function (b) { if (!list.some(function (p) { return p.id === b.id; })) b.gone = true; });
    wake();
  }
  function wake() { if (!timer && bots.length && !document.hidden) { last = performance.now(); timer = setTimeout(frame, 0); } }
  function jump(b, v) { if (b.y <= 0 && !calm.matches) { b.vy = v; b.vs = -2.5; } }
  // golpe contra el suelo a v px/s: se aplasta (más cuanto más fuerte), y si up, sale otra vez hacia arriba con esa velocidad
  function hit(b, v, up) { b.hit = { t: 0, d: .075 + clamp(v / 1500, 0, 1) * .05, a: clamp(v / 1500, .1, 1) * .26, from: b.sq, up: up || 0 }; b.jel = .4; b.tv += clamp(b.vx / 300, -2, 2); }
  function step(b, dt) {
    var s = b.s, air = b.drag || b.net || b.up > 0 || b.vu > 0 || b.hit && b.hit.up, asleep = b.st === 'z' && b.tx == null && !air, work = b.st === 'w', still = calm.matches;
    b.grow = clamp(b.grow + (b.gone ? -4 : 2.6) * dt, 0, 1);
    if (still && b.gone) b.grow = 0;
    // ratón encima: dice quién es y se para, para poder agarrarlo
    var over = b.drag || mx >= 0 && performance.now() - mAt < 1800 && Math.abs(mx - b.x) < 15 && Math.abs(innerHeight - b.up - s * .55 - my) < 18;   // (un ratón olvidado encima no lo para)
    if (over) { b.tag = Math.max(b.tag, .25); if (b.tx != null && auto(b) && b.x > lo() - 2) { b.tx = null; b.vs += .9; if (b.y > 0) b.vy = -.01; places[b.id] = nx(b.x); if (b.me) out({ t: 'w', x: places[b.id] }); } b.wait = Math.max(b.wait, .8); } b.tag -= dt;
    var near = !b.gone && mx >= 0 && Math.abs(mx - b.x) < 17 && Math.abs(innerHeight - b.up - s * .55 - my) < 20;   // (el nombre no se va mientras el ratón siga encima)
    if (near) b.tag = Math.max(b.tag, .4);
    b.t.classList.toggle('on', b.tag > 0 && !b.gone);
    if (still) { if (b.net && performance.now() - b.net.at > 1500) b.net = null; if (!b.drag && !b.net) b.up = 0; return; }
    if (b.drag) {   // colgando: se inclina hacia donde va y se estira un poco
      b.vx *= Math.pow(.02, dt); b.ty = clamp(b.vx / 500, -1, 1); b.tp = -.4; b.vs -= 12 * dt; told(b, 1, performance.now());
    } else if (b.net) {   // lo mueve otra persona: se le sigue de cerca, suavizado
      // (se dibuja 60 ms después, uniendo los puntos que llegan: el rebote se ve igual que en la pantalla de quien lo lanzó)
      var n = b.net, f = 1 - Math.exp(-dt * 60), ox = b.x, ou = b.up, at = performance.now() - 60, q = n.q, A, B, k;
      while (q.length > 2 && q[1].t <= at) q.shift();
      A = q[0]; B = q[1] || A; k = B === A ? 1 : clamp((at - A.t) / Math.max(1, B.t - A.t), 0, 1);
      b.x += (A.x + (B.x - A.x) * k - b.x) * f; b.up += (A.u + (B.u - A.u) * k - b.up) * f; b.vx += ((b.x - ox) / Math.max(.001, dt) - b.vx) * Math.min(1, dt * 20);
      n.v = Math.max((ou - b.up) / Math.max(.001, dt), (n.v || 0) * Math.pow(.01, dt));
      b.ty = clamp(b.vx / 500, -1, 1); b.tp = n.h ? -.4 : b.up < ou ? .7 : -.6;
      if (n.h) { n.land = false; b.vs -= 12 * dt; } else if (b.up < 2.5) { if (!n.land) { n.land = true; if (n.v > 60) hit(b, n.v); } } else if (b.up > 5) n.land = false;
      if (n.end && performance.now() - n.at > 60 && b.up < 1.5) { b.up = b.vx = b.vu = 0; b.net = null; if (Math.abs(n.x - b.x) > 2) go(b, n.x); else b.x = n.x; }   // (si tiene que apartarse, va andando)
      else if (performance.now() - n.at > 1500) { b.net = null; b.vx = b.vu = 0; if (b.up < 1) b.up = 0; }   // (se cortó: cae solo)
    } else if (b.hit && b.hit.up) {   // aplastado contra el suelo: un instante, y sale
      b.up = 0; b.x = clamp(b.x + b.vx * dt * .5, s / 2, innerWidth - s / 2); if (b.fly) told(b, 0, performance.now());
      if (b.hit.t + dt >= b.hit.d) { b.vu = b.hit.up; b.vs = -b.hit.a * 9; b.hit = null; }
    } else if (b.up > 0 || b.vu > 0) {   // cae (o vuela) y rebota
      b.vu -= 2500 * dt; b.up += b.vu * dt; b.x += b.vx * dt; b.ty = clamp(b.vx / 500, -1, 1); b.tp = b.vu < 0 ? .7 : -.6;
      if (b.x < s / 2 || b.x > innerWidth - s / 2) { b.x = clamp(b.x, s / 2, innerWidth - s / 2); b.vx *= -.4; b.tv -= clamp(b.vx / 200, -3, 3); b.vs -= clamp(Math.abs(b.vx) / 260, 0, 3); }
      if (b.up > innerHeight - s) { b.up = innerHeight - s; b.vu = -Math.abs(b.vu) * .3; }
      if (b.up <= 0) { var v = -b.vu; b.up = b.vu = 0; hit(b, v, v > 500 ? v * .25 : 0); b.vx *= b.hit.up ? .5 : 0; }   // (un solo bote, pequeño)
      if (b.fly) { if (b.up > 0 || b.vu > 0 || b.hit && b.hit.up) told(b, 0, performance.now()); else land(b); }
      else if (!b.up && !b.vu && !(b.hit && b.hit.up) && (b.x < lo() || b.x > hi())) go(b, clamp(b.x, lo(), hi()));
    } else if (b.fly) land(b);
    b.tv += (((air ? clamp(b.vx / 1600, -.5, .5) : 0) - b.tilt) * 210 - b.tv * 20) * dt; b.tilt = clamp(b.tilt + b.tv * dt, -.7, .7);   // (se balancea y se endereza)
    // pasea a saltitos hasta su sitio
    if (air) { /* nada más */ } else if (b.tx != null) {
      var dir = b.tx > b.x ? 1 : -1; b.ty = dir * .85; b.tp = .1;
      b.ph += dt * (work ? 9.5 : 7); var up = Math.sin(b.ph), was = b.y; b.x += dir * dt * s * (work ? 1.5 : 1) * (.45 + Math.abs(up));
      b.y = Math.abs(up) * s * (work ? .2 : .13); if (was > b.y && b.y < s * .03) b.vs += .9;
      if (Math.abs(b.tx - b.x) < s * .06) { b.x = b.tx; b.tx = null; b.wait = Math.max(b.wait, rnd(work ? 1 : 3, work ? 4.5 : 9)); }
    } else if (b.vy || b.y > 0) {
      b.vy -= s * 26 * dt; b.y += b.vy * dt; if (b.y <= 0) { var w = -b.vy; b.y = 0; b.vy = 0; hit(b, w * 5); if (b.next != null) go(b, b.next); }
    }
    if (b.tx == null && !asleep && !air && b.next == null) {
      b.wait -= dt;
      if (b.wait <= 0) {
        var r = Math.random(); b.wait = rnd(1.2, work ? 3.2 : 6);
        if (!auto(b)) { b.ty = rnd(-1, 1); b.tp = rnd(-.8, .8); }   // (pasear y saltar lo decide su dueño)
        else if (r < (work ? .5 : .3)) { var to = b.x < lo() || b.x > hi() ? spot(b) : spot(b, s * (work ? 7 : 4)); if (to != null) { go(b, to); places[b.id] = nx(to); if (b.me) out({ t: 'w', x: places[b.id] }); } }
        else if (r < (work ? .68 : .38)) { jump(b, s * rnd(3.6, 5)); if (b.me) out({ t: 'j' }); }
        else { b.ty = rnd(-1, 1); b.tp = rnd(-.8, .8); }
      }
      if (mx >= 0 && performance.now() - mAt < 4000 && Math.hypot(mx - b.x, my - innerHeight + s * .5) < 260) { b.ty = clamp((mx - b.x) / 110, -1, 1); b.tp = clamp((my - innerHeight + s * .5) / 130, -1, 1); }
    }
    if (asleep) { b.ty = .15; b.tp = .8; }
    b.yaw += (b.ty - b.yaw) * Math.min(1, dt * 7); b.pit += (b.tp - b.pit) * Math.min(1, dt * 7);
    if (b.hit) {
      b.hit.t += dt; var hq = Math.min(1, b.hit.t / b.hit.d); b.sq = b.hit.from * (1 - hq) + b.hit.a * Math.sin(hq * PI); b.vs = 0;
      if (hq === 1 && !b.hit.up) { b.vs = -b.hit.a * 5; b.hit = null; }
    } else {
      var long = air && !b.drag && b.up > 2 ? -clamp(Math.abs(b.net ? b.net.v || 0 : b.vu) / 1700, 0, 1) * .2 : 0; b.jel -= dt;   // estirado cuanto más rápido va
      b.vs += ((long - b.sq) * (b.jel > 0 ? 300 : 190) - b.vs * (b.jel > 0 ? 20 : 13)) * dt; b.sq = clamp(b.sq + b.vs * dt, -.26, .42);
    }
    b.blink -= dt; if (b.blink < -.16) b.blink = rnd(1.6, 5.5);
    b.eye = asleep ? Math.max(0, b.eye - dt * 3) : b.blink < 0 ? Math.abs(b.blink + .08) / .08 : Math.min(1, b.eye + dt * 6);
    b.z += dt;
  }
  function paint(b) {
    var g = b.g, s = b.s, r = s / 2, gx = b.w / 2, gy = b.h - s * .12, gr = b.grow, asleep = b.st === 'z' && b.tx == null && !b.drag && !b.net && !(b.up > 0), e = b.grow < 1 ? gr * (1 + Math.sin(gr * PI) * .25) : 1;
    g.setTransform(b.dp, 0, 0, b.dp, 0, 0); g.clearRect(0, 0, b.w, b.h);
    g.fillStyle = 'rgba(0,0,0,' + (.34 * gr * (1 - clamp(b.y / s, 0, .7)) * (1 - clamp(b.up / s, 0, 1))).toFixed(3) + ')'; g.beginPath(); g.ellipse(gx, gy, r * .72 * e, r * .13 * e, 0, 0, 2 * PI); g.fill();
    var br = asleep && !calm.matches ? .05 + Math.sin(b.z * 1.7) * .03 : 0;
    if (e > .02) draw(g, b.b, gx, gy - b.y, r * e, { yaw: calm.matches ? 0 : b.yaw, pit: b.pit, sq: b.sq + br, eye: calm.matches ? (asleep ? 0 : 1) : b.eye, dp: b.dp, tilt: b.tilt + (b.tx != null ? b.yaw * .07 : 0) });
    if (asleep && gr === 1) for (var i = 0; i < 2; i++) {   // las «z» que suben
      var q = calm.matches ? .4 : (b.z * .32 + i * .5) % 1, a = Math.sin(q * PI) * .85, w = s * (.05 + q * .05), zx = gx + r * (.62 + q * .42) + Math.sin(q * 7) * 1.2, zy = gy - s * (.82 + q * .5);
      g.strokeStyle = b.t.style.getPropertyValue('--c'); g.globalAlpha = a; g.lineWidth = Math.max(1, s * .035); g.lineCap = g.lineJoin = 'round';
      g.beginPath(); g.moveTo(zx - w, zy - w); g.lineTo(zx + w, zy - w); g.lineTo(zx - w, zy + w); g.lineTo(zx + w, zy + w); g.stroke(); g.globalAlpha = 1;
    }
    b.el.style.transform = 'translate3d(' + (b.x - b.w / 2).toFixed(1) + 'px,' + (-b.up).toFixed(1) + 'px,0)';
    if (b.tag > -.3) label(b);
  }
  // el nombre, justo encima de la cabeza; si choca con el de otro, sube un renglón
  function label(b) {
    if (!b.tw) { b.tw = b.t.offsetWidth; b.th = b.t.offsetHeight; }
    b.ex = Math.max(b.y, b.ex + ((b.tx != null ? b.s * .2 : 0) - b.ex) * .15);   // (deja sitio para los saltitos al andar: no le tapa la cabeza)
    var d = window.devicePixelRatio || 1, x = clamp(b.x - b.tw / 2, innerWidth < 901 ? 6 : 240, innerWidth - 8 - b.tw), y = b.up + b.ex + b.s * .12 + (b.b.low - b.b.top) * b.s / 2 + 3, row = 0, i, o;
    for (i = 0; i < bots.length && (o = bots[i]) !== b; i++) if (o.tag > -.3 && !o.gone && o.lx != null && Math.abs(o.lx + o.tw / 2 - x - b.tw / 2) < (o.tw + b.tw) / 2 + 3 && Math.abs(o.ly - y - row) < b.th + 1) { row = o.ly + b.th + 2 - y; i = -1; if (++b.tries > 24) break; }
    b.tries = 0; b.lx = x; b.ly = y + row; b.lift += (row - b.lift) * .25; if (Math.abs(row - b.lift) < .5) b.lift = row;
    b.t.style.transform = 'translate3d(' + Math.round(x * d) / d + 'px,' + -Math.round((y + b.lift) * d) / d + 'px,0)';
  }
  function frame() {
    timer = 0; if (document.hidden) return;
    var now = performance.now(), el = Math.min(.25, (now - last) / 1000), parts = Math.max(1, Math.ceil(el / .025)), k, quiet = true, fast = false; last = now;   // (si la página va lenta, varios pasos por imagen: caen a su velocidad, no a cámara lenta)
    bots = bots.filter(function (b) {
      if (b.s !== size()) fit(b);
      for (k = 0; k < parts; k++) step(b, el / parts);
      paint(b);
      if (b.gone && b.grow <= 0) { if (b.drag) b.drop(); b.el.remove(); b.t.remove(); return false; }
      if (b.drag || b.net || b.up > 0 || b.hit || b.tx != null || b.y > 0 || b.grow < 1 || Math.abs(b.sq) > .02) { fast = true; quiet = false; }
      if (b.st !== 'z' || b.tx != null || b.grow < 1 || b.tag > 0 || b.eye > 0 || b.y > 0) quiet = false;
      return true;
    });
    if (bots.length && fast) { timer = 1; requestAnimationFrame(frame); }   // (si alguno se mueve, al ritmo de la pantalla)
    else if (bots.length) timer = setTimeout(function () { requestAnimationFrame(frame); }, calm.matches ? 250 : quiet ? 40 : 18);   // parados: ~30 imágenes por segundo; dormidos, ~20
  }
  // (el móvil avisa de «resize» a cada rato al esconder la barra: el lienzo solo se rehace si cambia de tamaño de verdad)
  addEventListener('resize', function () { bots.forEach(function (b) { b.tw = 0; if (b.s !== size() || b.real !== window.devicePixelRatio) { fit(b); if (b.b) paint(b); } else if (!b.drag) { b.x = clamp(b.x, lo(), Math.max(lo(), hi())); if (b.tx != null) b.tx = clamp(b.tx, lo(), Math.max(lo(), hi())); } }); wake(); });
  function letGo() { bots.forEach(function (b) { b.loose(); }); }
  addEventListener('blur', letGo); addEventListener('pagehide', letGo);
  document.addEventListener('visibilitychange', function () { if (document.hidden) letGo(); wake(); });
  // (solo ratón de verdad: en el móvil, tras un toque, el navegador inventa uno que se queda quieto encima)
  document.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse') { mx = e.clientX; my = e.clientY; mAt = performance.now(); } }, { passive: true });
  document.documentElement.addEventListener('mouseleave', function () { mx = my = -1; });

  window.HZBots = { set: set, recv: recv, send: null, icon: icon, kinds: IDS.map(function (k) { return [k, KINDS[k].n]; }), color: function (k) { return (KINDS[k] || KINDS.clover).c; } };
})();
