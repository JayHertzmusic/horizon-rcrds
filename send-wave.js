/* Ola al enviar una demo: al pulsar Send sube ya desde abajo un arco de luz ancho y suave (su centro queda fuera de la
   pantalla: nunca se ve un círculo), echado hacia el botón, que aparta cada caja a su paso y deja detrás el «Thank you», con
   el color un momento en los bordes. No espera al servidor: si al final no se pudo enviar, cancel() devuelve el formulario.
   Sin WebGL sale la ola sin color; con «reducir movimiento», nada.
   HZWave.warm()  (la deja preparada)   ·   const w = HZWave.run(boton, () => { …poner lo nuevo… })   ·   w.cancel(() => { …volver a poner lo de antes… }) */
(function () {
  'use strict';
  var FS = 'precision highp float;uniform vec2 R,O;uniform float D,W,T,B,F,S;' +
    // colores nacarados: violeta → azul → cian → melocotón → rosa
    'vec3 hue(float t){t=fract(t)*5.;vec3 a=vec3(.52,.40,.95),b=vec3(.34,.56,1.),c=vec3(.46,.82,.94),d=vec3(1.,.70,.50),e=vec3(.95,.46,.78);' +
    'float f=smoothstep(0.,1.,fract(t));return t<1.?mix(a,b,f):t<2.?mix(b,c,f):t<3.?mix(c,d,f):t<4.?mix(d,e,f):mix(e,a,f);}' +
    'void main(){vec2 p=vec2(gl_FragCoord.x,R.y*S-gl_FragCoord.y)/S,n=p/R;' +
    // el frente: un arco ancho que ondula un poco; s = 0 en la cresta, positivo por delante
    'float s=(length(p-O)+W*clamp(R.x/1200.,.3,1.)*(.16*sin(n.x*5.+T*2.6)+.08*sin(n.x*9.-T*3.4))-D)/W;' +
    'float v=.16*sin(n.x*3.4+T*1.1+.6)+.07*sin(n.x*7.-T*.8);' +
    // delante asoma rosa y melocotón; la cresta es casi blanca; detrás, violeta, azul y cian que se apagan. Sin ninguna línea
    'float band=s>0.?exp(-s*s*8.):exp(-s*s*1.5);float crest=exp(-(s+.04)*(s+.04)*(s>-.04?30.:11.));' +
    'vec3 c=hue(-s*.3+v+.02)*band*.74;c=mix(c,vec3(.97,.93,.98),crest*.62)*B;float k=max(band*.8,crest*.9)*B;' +
    // los bordes de la pantalla se quedan con el color, más ancho en unos sitios que en otros, y se apagan
    'vec2 m=min(p,R-p);float e=min(m.x,m.y),q=.5+.5*sin(n.x*4.+n.y*5.+T*1.2);' +
    'float g=(exp(-e/(5.+9.*q))*.42+exp(-e/(22.+46.*q))*.22)*smoothstep(.1,-1.1,s)*F;' +
    'c+=hue(n.x*.45-n.y*.4+T*.12)*g;k=max(k,g);gl_FragColor=vec4(min(c,1.),clamp(k,0.,1.)*.86);}';
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); }, smooth = function (t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

  var ready = null;   // la luz ya preparada (compilarla al pulsar Send retrasaba el principio)
  function light() {
    var l = ready; ready = null;
    if (l && l.w === innerWidth && l.h === innerHeight) return l;
    if (l) l.end();
    return make();
  }
  function make() {
    var c = document.createElement('canvas'), S = Math.min(1, 900 / Math.max(innerWidth, innerHeight));
    c.width = Math.round(innerWidth * S); c.height = Math.round(innerHeight * S);
    c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:40;pointer-events:none';
    c.setAttribute('aria-hidden', 'true');
    var gl = c.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
    if (!gl) return null;
    var sh = function (t, s) { var x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); return x; }, pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}')); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return null;
    gl.useProgram(pr); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var l = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0); gl.viewport(0, 0, c.width, c.height);
    var u = function (n) { return gl.getUniformLocation(pr, n); }, U = { R: u('R'), O: u('O'), D: u('D'), W: u('W'), T: u('T'), B: u('B'), F: u('F'), S: u('S') };
    return {
      w: innerWidth, h: innerHeight, show: function () { document.body.appendChild(c); },
      draw: function (o) { gl.uniform2f(U.R, innerWidth, innerHeight); gl.uniform2f(U.O, o.x, o.y); gl.uniform1f(U.D, o.D); gl.uniform1f(U.W, o.W); gl.uniform1f(U.T, o.T); gl.uniform1f(U.B, o.B); gl.uniform1f(U.F, o.F); gl.uniform1f(U.S, S); gl.drawArrays(gl.TRIANGLES, 0, 3); },
      end: function () { c.remove(); var x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); }
    };
  }
  function mask(el, v) { el.style.webkitMaskImage = v; el.style.maskImage = v; }
  /* cada caja, con su distancia al botón: la ola la empuja hacia fuera al pasar */
  function parts(list, x, y) {
    return list.map(function (el) {
      var r = el.getBoundingClientRect(), dx = r.left + r.width / 2 - x, dy = r.top + r.height / 2 - y, d = Math.hypot(dx, dy) || 1;
      return { el: el, d: d, ux: dx / d, uy: dy / d };
    });
  }
  function push(p, k, fade) {   // (sin desenfocar cada caja: era lo que más frenaba la animación)
    if (k < .004) { if (p.on) { p.el.style.transform = p.el.style.opacity = ''; p.on = false; } return; }
    p.on = true;
    p.el.style.transform = 'translate(' + (p.ux * 34 * k).toFixed(1) + 'px,' + (p.uy * 34 * k).toFixed(1) + 'px) scale(' + (1 + .035 * k).toFixed(4) + ')';
    if (fade) p.el.style.opacity = (1 - k).toFixed(3);
  }

  window.HZWave = {
    warm: function () { if (!ready && !matchMedia('(prefers-reduced-motion: reduce)').matches) { ready = make(); if (ready) ready.draw({ x: 0, y: 0, D: -9999, W: 200, T: 0, B: 0, F: 0 }); } },
    run: function (btn, swap) {
      var main = document.querySelector('main'), root = document.getElementById('root');
      if (!main || !root || !btn || !main.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) { swap(); window.scrollTo({ top: 0, behavior: 'smooth' }); return { cancel: function (back) { back(); } }; }
      var b = btn.getBoundingClientRect(), x = b.left + b.width / 2, gfx = light(), t0 = 0, stop = 0, GO = 900, END = 2100;
      // de dónde sale el arco: muy por debajo de la pantalla, echado hacia el lado del botón
      var ox = x * .4 + innerWidth * .3, side = Math.max(ox, innerWidth - ox), K = clamp(side * 1.05, 190, 1100), oy = innerHeight + K;
      var W = clamp(innerHeight * .27, 170, 260), far = Math.hypot(side, oy) + W * 1.7, D = K - W * .5, from = D, gone = [], come = [], old = null, box;
      function swapIn(swap) {
        var m = main.getBoundingClientRect(), cs = getComputedStyle(main), down = scrollY > 20, z = parseFloat(main.style.zoom) || 1, pad = cs.padding;
        // lo de antes pasa a una capa fija, en el mismo sitio; debajo se pone lo nuevo
        old = document.createElement('div'); box = document.createElement('div'); var om = main.cloneNode(false), or = root.cloneNode(false);
        old.className = 'hz-old'; old.style.cssText = 'position:fixed;inset:0;z-index:3;pointer-events:none;overflow:hidden';
        box.style.cssText = 'position:absolute;left:' + m.left + 'px;top:' + m.top + 'px;width:' + m.width + 'px;height:' + m.height + 'px';
        om.style.cssText = 'display:block!important;margin:0!important;padding:' + pad + '!important;width:' + m.width / z + 'px!important;max-width:none!important;zoom:' + z;
        old.inert = true; old.setAttribute('aria-hidden', 'true');
        var ref = root.querySelector('h1') || root.firstElementChild, was = ref.getBoundingClientRect();
        // (una copia, no el formulario de verdad: al moverlo, el navegador volvía a pintar de blanco los campos autocompletados)
        var now = root.querySelectorAll('input, textarea, select');
        [].forEach.call(root.childNodes, function (n) { or.appendChild(n.cloneNode(true)); });
        [].forEach.call(or.querySelectorAll('input, textarea, select'), function (f, i) { f.value = now[i].value; if ('checked' in f) f.checked = now[i].checked; f.removeAttribute('id'); f.removeAttribute('name'); });
        om.appendChild(or); box.appendChild(om); old.appendChild(box); document.body.appendChild(old);
        swap();
        // ni un píxel de salto al cambiar de capa
        var at = (or.querySelector('h1') || or.firstElementChild).getBoundingClientRect(); box.style.left = m.left + was.left - at.left + 'px'; box.style.top = m.top + was.top - at.top + 'px';
        // (con la página bajada, el logo de arriba aparece al pasar la ola, no encima del formulario)
        var head = document.querySelector('header.top'), card = root.querySelector('.done');
        if (head && down) head.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 350, delay: 560, fill: 'backwards' });
        window.scrollTo({ top: 0, behavior: 'instant' });
        gone = parts([].slice.call(or.querySelectorAll('h1, .dz-kick, .x-mode, .q, .foot')), ox, oy);
        come = parts(card ? [card].concat([].slice.call(card.children)) : [], ox, oy);
      }
      function frame(now) {
        if (!t0) t0 = now;
        var T = (now - t0) / 1000, B, F = 0, i, k, off = stop ? smooth((now - stop) / 250) : 0;
        if (off >= 1) { if (gfx) gfx.end(); return; }
        {
          var t = Math.max(0, now - t0), q = clamp(t / GO, 0, 1);
          D = from + (far - from) * (.5 * q + .5 * q * q * (3 - 2 * q));
          B = smooth(t / 120) * (1 - smooth((q - .88) / .12)); F = smooth(t / 500) * (1 - smooth((t - GO * .8) / (END - GO * .8)));
          if (old) {
            var r = main.getBoundingClientRect();
            mask(old, 'radial-gradient(circle at ' + ox + 'px ' + oy + 'px,transparent ' + Math.max(0, D - W * .42) + 'px,#000 ' + (D + W * .12) + 'px)');
            mask(main, 'radial-gradient(circle at ' + (ox - r.left) + 'px ' + (oy - r.top) + 'px,#000 ' + Math.max(0, D - W * .62) + 'px,transparent ' + Math.max(1, D - W * .12) + 'px)');
            for (i = 0; i < gone.length; i++) push(gone[i], smooth(1 - (gone[i].d - D) / (W * 1.1)), 0);
          }
          for (i = 0; i < come.length; i++) { k = (D - come[i].d) / (W * 2.6); push(come[i], k < 0 ? 1 : Math.pow(1 - clamp(k, 0, 1), 2), i); }
          if (q >= 1 && old) { old.remove(); old = null; mask(main, ''); come.forEach(function (p) { push(p, 0, 0); }); }
          if (t >= END) { if (gfx) gfx.end(); return; }
        }
        if (gfx) gfx.draw({ x: ox, y: oy, D: D, W: W, T: T, B: B * (1 - off), F: F * (1 - off) });
        requestAnimationFrame(frame);
      }
      swapIn(swap);
      if (gfx) gfx.show();
      requestAnimationFrame(frame);
      return {
        cancel: function (back) {
          stop = performance.now(); come.forEach(function (p) { push(p, 0, 0); }); come = []; mask(main, '');
          if (old) { old.remove(); old = null; }
          back(); main.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250 });
        }
      };
    }
  };
})();
