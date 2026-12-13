/* Ola al enviar una demo: al pulsar Send el formulario se encoge hacia el botón; cuando la demo ha llegado, del botón
   sale un arco de luz de colores que recorre la pantalla, empuja cada caja a su paso y deja detrás el «Thank you», con
   el color quedándose un momento en los bordes. Sin WebGL sale la ola sin color; con «reducir movimiento», nada.
   const w = HZWave.pull(boton);   w.cancel()  (no se pudo enviar)   ·   w.run(() => { …poner el «Thank you»… }) */
(function () {
  'use strict';
  var FS = 'precision highp float;uniform vec2 R,O;uniform float D,W,T,B,F,S;' +
    // colores nacarados: violeta → azul → cian → melocotón → rosa
    'vec3 hue(float t){t=fract(t)*5.;vec3 a=vec3(.50,.36,.95),b=vec3(.30,.55,1.),c=vec3(.50,.86,.96),d=vec3(1.,.72,.50),e=vec3(.96,.46,.78);' +
    'float f=smoothstep(0.,1.,fract(t));return t<1.?mix(a,b,f):t<2.?mix(b,c,f):t<3.?mix(c,d,f):t<4.?mix(d,e,f):mix(e,a,f);}' +
    'void main(){vec2 p=vec2(gl_FragCoord.x,R.y*S-gl_FragCoord.y)/S;vec2 v=p-O;float a=atan(v.x,-v.y);' +
    'float d=length(v)+D*.022*sin(a*2.+T*1.7)+D*.012*sin(a*3.-T*1.3);float s=(d-D)/W;' +
    // el frente: nítido por delante, con una cola suave por detrás
    'float band=s>0.?exp(-s*s*11.):exp(-s*s*2.4);float line=exp(-s*s*120.);float t=(v.x*.8-v.y*.35)/(R.x+R.y)*1.1+T*.06;' +
    'vec3 c=hue(s*.42+t+.1)*band*.62+mix(hue(s*.42+t+.1),vec3(1.),.72)*line*.5;c*=B;' +
    // los bordes de la pantalla se quedan con el color y se apagan
    'vec2 e2=min(p,R-p);float e=min(e2.x,e2.y);float g=exp(-e/10.)*.5+exp(-e/46.)*.24;' +
    'c+=hue((p.x*.7-p.y)/(R.x+R.y)*1.3+T*.1)*g*smoothstep(.2,-1.2,s)*F;' +
    'float k=clamp(max(c.r,max(c.g,c.b)),0.,1.);gl_FragColor=vec4(min(c,1.),k*.7);}';
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); }, smooth = function (t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

  function light() {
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
    document.body.appendChild(c);
    return {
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
  function push(p, k, blur) {
    if (k < .004) { if (p.on) { p.el.style.transform = p.el.style.filter = ''; p.on = false; } return; }
    p.on = true;
    p.el.style.transform = 'translate(' + (p.ux * 34 * k).toFixed(1) + 'px,' + (p.uy * 34 * k).toFixed(1) + 'px) scale(' + (1 + .035 * k).toFixed(4) + ')';
    p.el.style.filter = 'blur(' + (blur * k).toFixed(1) + 'px)';
  }

  window.HZWave = {
    pull: function (btn) {
      var main = document.querySelector('main'), root = document.getElementById('root');
      if (!main || !root || !btn || !main.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return { cancel: function () {}, run: function (swap) { swap(); } };
      var b = btn.getBoundingClientRect(), m = main.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2, t0 = performance.now();
      main.style.transformOrigin = (x - m.left) / m.width * 100 + '% ' + (y - m.top) / m.height * 100 + '%';
      var pulled = [{ transform: 'none' }, { transform: 'scale(.982, .965)' }];
      var an = main.animate(pulled, { duration: 520, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'forwards' });
      function clean() { an.cancel(); main.style.transformOrigin = ''; }
      return {
        cancel: function () { an.playbackRate = -1.6; an.play(); an.finished.then(clean, clean); },
        run: function (swap) {
          setTimeout(function () {
            an.cancel();
            // el botón puede haberse movido mientras se enviaba (el móvil esconde el teclado)
            b = btn.getBoundingClientRect(); m = main.getBoundingClientRect(); x = b.left + b.width / 2; y = clamp(b.top + b.height / 2, 0, innerHeight);
            var down = scrollY > 20, cs = getComputedStyle(main), z = parseFloat(main.style.zoom) || 1, pad = cs.padding;
            // lo de antes pasa a una capa fija, en el mismo sitio; debajo se pone lo nuevo
            var old = document.createElement('div'), om = main.cloneNode(false), or = root.cloneNode(false);
            old.style.cssText = 'position:fixed;z-index:3;pointer-events:none;left:' + m.left + 'px;top:' + m.top + 'px;width:' + m.width + 'px;height:' + m.height + 'px;transform-origin:' + main.style.transformOrigin;
            om.style.cssText = 'display:block!important;margin:0!important;padding:' + pad + '!important;width:' + m.width / z + 'px!important;max-width:none!important;zoom:' + z;
            old.inert = true; old.setAttribute('aria-hidden', 'true');
            while (root.firstChild) or.appendChild(root.firstChild);
            om.appendChild(or); old.appendChild(om); document.body.appendChild(old);
            main.style.transformOrigin = '';
            swap();
            // (con la página bajada, el logo de arriba aparece al pasar la ola, no encima del formulario)
            var head = document.querySelector('header.top');
            if (head && down) head.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: 1100, fill: 'backwards' });
            window.scrollTo({ top: 0, behavior: 'instant' });
            var gone = parts([].slice.call(or.querySelectorAll('h1, .dz-kick, .x-mode, .q, .foot')), x, y), card = root.querySelector('.done');
            var come = parts(card ? [card].concat([].slice.call(card.children)) : [], x, y);
            var W = clamp(Math.max(innerWidth, innerHeight) * .17, 110, 240), far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)) + W * 1.6;
            var gfx = light(), start = performance.now(), GO = 1750, END = 3600;
            (function frame(now) {
              var t = Math.max(0, now - start), q = clamp(t / GO, 0, 1), D = far * (q < 1 ? .35 * q + .65 * q * q * (3 - 2 * q) : 1), i, k;
              if (old) {
                var at = 'radial-gradient(circle at ' + (x - m.left) + 'px ' + (y - m.top) + 'px,', r = main.getBoundingClientRect();
                mask(old, at + 'transparent ' + Math.max(0, D - 46) + 'px,#000 ' + (D + 22) + 'px)');
                old.style.transform = 'scale(' + (.982 + .018 * smooth(t / 500)) + ',' + (.965 + .035 * smooth(t / 500)) + ')';
                mask(main, 'radial-gradient(circle at ' + (x - r.left) + 'px ' + (y - r.top) + 'px,#000 ' + Math.max(0, D - 60) + 'px,transparent ' + Math.max(1, D) + 'px)');
                for (i = 0; i < gone.length; i++) push(gone[i], smooth(1 - (gone[i].d - D) / (W * 1.1)), 5);
              }
              for (i = 0; i < come.length; i++) { k = (D - come[i].d) / (W * 2.6); push(come[i], k < 0 ? 1 : Math.pow(1 - clamp(k, 0, 1), 2), i ? 7 : 0); }
              if (gfx) gfx.draw({ x: x, y: y, D: D, W: W, T: t / 1000, B: smooth(t / 260) * (1 - smooth((q - .86) / .14)), F: smooth(t / 500) * (1 - smooth((t - GO * .8) / (END - GO * .8))) });
              if (q >= 1 && old) { old.remove(); old = null; mask(main, ''); come.forEach(function (p) { push(p, 0, 0); }); }
              if (t < END) requestAnimationFrame(frame); else if (gfx) gfx.end();
            })(start);
          }, Math.max(0, 360 - (performance.now() - t0)));
        }
      };
    }
  };
})();
